# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Grep and search-backend mixin for VikingFS."""

import asyncio
import re
import sys
import time
from typing import Any, Callable, Dict, List, Optional, Set

from openviking.core.namespace import is_session_uri
from openviking.observability.log_safety import safe_uri_for_log
from openviking.pyagfs import compile_grep_pattern
from openviking.pyagfs.exceptions import AGFSNotSupportedError
from openviking.server.identity import RequestContext
from openviking.storage.expr import FilterExpr, PathScope, RawDSL
from openviking.storage.scope_filter import build_scope_filter, merge_filters
from openviking.storage.viking_fs._base import logger
from openviking_cli.exceptions import InvalidArgumentError, PermissionDeniedError
from openviking_cli.utils.config.grep_config import GrepEngine
from openviking_cli.utils.uri import VikingURI

_GREP_LS_PAGE_SIZE = 1000
_FULLTEXT_UNSUPPORTED_CACHE_TTL = 60.0
_STATION_FULLTEXT_CACHE_MAX_SIZE = 1024


def _station_pattern_supported(pattern: str) -> bool:
    """Only recall literal words for which token-based search is conservative."""
    words = pattern.split("|")
    return 1 <= len(words) <= 20 and all(
        re.fullmatch(r"[A-Za-z0-9\u3400-\u9fff\U00020000-\U0002fa1f]+", word)
        and (len(word) >= 2 or not word.isascii())
        for word in words
    )


def _station_candidate_in_scope(
    candidate: Any, uri: str, depth: Optional[int], excluded: Optional[str]
) -> bool:
    """Treat untrusted recall URIs as hints, never as authority to expand scope."""
    if not isinstance(candidate, str) or not candidate.startswith("viking://"):
        return False
    if any(char in candidate for char in ("%", "\\", "?", "#")) or any(
        ord(char) < 32 for char in candidate
    ):
        return False
    try:
        parsed = VikingURI(candidate)
    except ValueError:
        return False
    if not parsed.full_path or any(part in ("", ".", "..") for part in parsed.full_path.split("/")):
        return False
    root = uri.rstrip("/") if uri != "viking://" else uri
    prefix = root if root == "viking://" else root + "/"
    if candidate != root and not candidate.startswith(prefix):
        return False
    relative = candidate[len(prefix) :] if candidate != root else ""
    if depth is not None and depth >= 0 and relative and len(relative.split("/")) > depth:
        return False
    return not excluded or (candidate != excluded and not candidate.startswith(excluded + "/"))


def _pkg():
    return sys.modules[__package__]


async def _compile_grep_pattern(pattern: str, case_insensitive: bool):
    try:
        return await asyncio.to_thread(compile_grep_pattern, pattern, case_insensitive)
    except ValueError as exc:
        raise InvalidArgumentError(f"Invalid grep pattern: {exc}") from exc


def _build_grep_scope_filter(
    uri: str,
    level_limit: Optional[int],
    *,
    exclude_uri: Optional[str] = None,
    tag_filter: Optional[Dict[str, Any]] = None,
) -> Optional[FilterExpr]:
    """Build grep's bounded path scope without changing its filter shape."""
    scope = build_scope_filter(
        target_directories=[uri],
        target_depth=level_limit,
    )
    if exclude_uri:
        scope = merge_filters(
            scope,
            RawDSL(
                {
                    "op": "must_not",
                    "field": "uri",
                    "conds": [exclude_uri],
                    "para": "-d=-1",
                }
            ),
        )
    if tag_filter is not None:
        scope = merge_filters(scope, RawDSL(tag_filter))
    return scope


class _GrepMixin:
    """Grep and search-backend methods."""

    async def _validate_grep_scope(self, uri: str, ctx: Optional[RequestContext]) -> RequestContext:
        ctx = self.authorize_read(self._ctx_or_default(ctx), [uri])
        await self._ensure_traversable(uri, ctx)
        await self.stat(uri, ctx=ctx, skip_count=True)
        return ctx

    async def grep(
        self,
        uri: str,
        pattern: str,
        exclude_uri: Optional[str] = None,
        case_insensitive: bool = False,
        node_limit: Optional[int] = None,
        level_limit: int = 10,
        ctx: Optional[RequestContext] = None,
        content_transform: Optional[Callable[[str, str], str]] = None,
        allowed_uris: Optional[Set[str]] = None,
        tag_filter: Optional[Dict[str, Any]] = None,
        include_tags: bool = False,
        before_context: int = 0,
        after_context: int = 0,
        force_fs: bool = False,
    ) -> Dict:
        """Content search by pattern or keywords.

        Optimized implementation that uses agfs native grep when possible.
        The ragfs layer greps transparently over encrypted and plaintext files
        (it decrypts via account_id when an encryption layer is configured).
        Falls back to VikingFS layer implementation if native grep is unavailable.
        When engine="auto" and vikingdb is available with sufficient data,
        uses vikingdb bm25 recall + local fs precise matching.

        Args:
            uri: Viking URI
            pattern: Regular expression pattern to search for
            exclude_uri: Optional URI prefix to exclude from search
            case_insensitive: Whether to perform case-insensitive matching
            node_limit: Maximum number of results to return
            level_limit: Maximum depth level to traverse (default: 10)
            ctx: Request context
            content_transform: Optional projection applied before regex matching.
            before_context: Number of lines to include before each match.
            after_context: Number of lines to include after each match.
            Internal bm25 recall limit is auto-adapted from node_limit as
            min(node_limit * 5, 100000); when node_limit is unset, use 100000.

        Returns:
            Dict with matches, count, match_count, files_scanned.
            files_scanned counts distinct file URIs in the returned matches,
            after permission filtering and result limits.
        """
        ctx = await self._validate_grep_scope(uri, ctx)

        # Read engine and threshold from grep_config (ov.conf)
        engine = self.grep_config.engine if self.grep_config else "auto"
        switch_to_remote_threshold = (
            self.grep_config.switch_to_remote_threshold if self.grep_config else 10000
        )

        # A projection must run before matching. The remote BM25 index contains
        # persisted raw content, so it cannot safely recall projected results.
        resolved_engine = (
            "fs"
            if force_fs
            or ctx.data_access is not None
            or content_transform is not None
            or is_session_uri(uri)
            else await self._resolve_grep_engine(engine, uri, ctx, switch_to_remote_threshold)
        )
        if resolved_engine == "bytedviking_then_fs" and not _station_pattern_supported(pattern):
            resolved_engine = "fs"
        tags_by_uri: Dict[str, List[str]] = {}
        if tag_filter is not None and resolved_engine in {"fs", "opengauss_fs"}:
            vector_store = self._get_vector_store()
            if vector_store is None:
                return {"matches": [], "count": 0, "match_count": 0, "files_scanned": 0}
            records = await self._grep_tag_records(
                vector_store,
                _build_grep_scope_filter(
                    uri,
                    level_limit,
                    tag_filter=tag_filter,
                ),
                ctx,
                ordered=resolved_engine == "opengauss_fs",
            )
            allowed_uris = {str(record["uri"]) for record in records if record.get("uri")}
            if not allowed_uris:
                return {"matches": [], "count": 0, "match_count": 0, "files_scanned": 0}
            tags_by_uri = {
                str(record["uri"]): list(record.get("search_tags") or [])
                for record in records
                if record.get("uri")
            }

        if resolved_engine in {"fs", "opengauss_fs"}:
            result = await self._grep_fs(
                uri=uri,
                pattern=pattern,
                exclude_uri=exclude_uri,
                case_insensitive=case_insensitive,
                node_limit=node_limit,
                level_limit=level_limit,
                ctx=ctx,
                content_transform=content_transform,
                allowed_uris=allowed_uris,
                before_context=before_context,
                after_context=after_context,
            )
        else:  # BM25 candidates followed by precise filesystem matching.
            route_kwargs = (
                {"engine": resolved_engine}
                if resolved_engine in {"opengauss_then_fs", "bytedviking_then_fs"}
                else {}
            )
            result = await self._grep_vikingdb_then_fs(
                uri=uri,
                pattern=pattern,
                exclude_uri=exclude_uri,
                case_insensitive=case_insensitive,
                node_limit=node_limit,
                level_limit=level_limit,
                ctx=ctx,
                allowed_uris=allowed_uris,
                tag_filter=tag_filter,
                include_tags=include_tags,
                before_context=before_context,
                after_context=after_context,
                **route_kwargs,
            )
        result = self._attach_grep_tags(result, tags_by_uri)
        matched_uris = {match["uri"] for match in result.get("matches", []) if match.get("uri")}
        return {**result, "files_scanned": len(matched_uris)}

    async def _resolve_grep_engine(
        self, engine: GrepEngine, uri: str, ctx, switch_to_remote_threshold: int = 10000
    ) -> str:
        """Resolve the actual grep engine to use."""
        if engine == "fs":
            return "fs"

        # auto mode: check vikingdb availability
        vector_store = self._get_vector_store()
        if not vector_store:
            return "fs"

        account_id = getattr(ctx, "account_id", None) if ctx is not None else None
        if account_id and hasattr(vector_store, "get_account_backend"):
            backend_type = (await vector_store.get_account_backend(account_id))._mode
        else:
            backend_type = getattr(vector_store, "_backend_type", "unknown")
        # Keep this set consistent with ``CollectionAdapter.USE_CONTENT_FIELD``:
        # only these backends store the ``content`` field required for full-text grep.
        if backend_type not in ("volcengine", "vikingdb", "opengauss", "bytedviking"):
            return "fs"

        fallback_engine = "opengauss_fs" if backend_type == "opengauss" else "fs"
        remote_engine = {
            "opengauss": "opengauss_then_fs",
            "bytedviking": "bytedviking_then_fs",
        }.get(backend_type, "vikingdb_then_fs")
        # Check collection has content field and FullText config
        if not await self._collection_has_fulltext(vector_store, ctx):
            return fallback_engine

        # switch_to_remote_threshold=0 means always use vikingdb
        if switch_to_remote_threshold == 0:
            return remote_engine

        # Check data volume threshold
        try:
            count = await self._get_cached_count(uri, ctx)
            if count < switch_to_remote_threshold:
                return fallback_engine
        except Exception as _log_error:
            logger.info(
                "grep engine=auto: count() check failed, falling back to fs error_type=%s",
                type(_log_error).__name__,
            )
            return fallback_engine

        return remote_engine

    async def _collection_has_fulltext(
        self, vector_store, ctx, supported_modes=None, raise_on_error: bool = False
    ) -> bool:
        """Check if collection has content field and FullText config.

        The cache is scoped by Account and collection identity because one
        VikingFS instance can serve dedicated Account VectorDB collections.
        """
        account_id = getattr(ctx, "account_id", "") if ctx is not None else ""
        backend = None
        if account_id and hasattr(vector_store, "get_account_backend"):
            backend = await vector_store.get_account_backend(account_id)
        elif not account_id:
            backend = vector_store
        cache_key = (
            account_id,
            str(getattr(backend, "_mode", "")),
            str(getattr(backend, "collection_name", getattr(backend, "_collection_name", ""))),
            str(getattr(backend, "index_name", getattr(backend, "_index_name", ""))),
        )
        if supported_modes is not None and getattr(backend, "_mode", None) not in supported_modes:
            return False
        if getattr(backend, "_mode", None) == "bytedviking":
            # Expected metadata cannot establish a station index's actual readiness.
            # Check the live switch before a positive cache entry so rollback is immediate.
            adapter = getattr(backend, "_adapter", None)
            cache_key = (*cache_key, id(adapter))
            config = getattr(adapter, "config", {})
            if not isinstance(config, dict) or not config.get("enable_fulltext_read", False):
                self._fulltext_available.pop(cache_key, None)
                return False
            cached = self._fulltext_available.get(cache_key)
            if cached is not None and time.monotonic() < cached[1]:
                return cached[0]
            try:
                probe = getattr(backend, "fulltext_available", None)
                result = bool(await probe()) if callable(probe) else False
            except Exception:
                if raise_on_error:
                    raise
                result = False
            if len(self._fulltext_available) >= _STATION_FULLTEXT_CACHE_MAX_SIZE:
                self._fulltext_available.pop(next(iter(self._fulltext_available)))
            self._fulltext_available[cache_key] = (
                result,
                time.monotonic() + _FULLTEXT_UNSUPPORTED_CACHE_TTL,
            )
            return result
        cached = self._fulltext_available.get(cache_key)
        if cached is not None:
            supported, expires_at = cached
            if expires_at is None or time.monotonic() < expires_at:
                return supported
            del self._fulltext_available[cache_key]
        try:
            meta = None
            if hasattr(vector_store, "get_collection_meta"):
                meta = await vector_store.get_collection_meta(
                    ctx=ctx,
                    raise_on_error=raise_on_error,
                )
            if not isinstance(meta, dict) or not isinstance(meta.get("Fields"), list):
                raise RuntimeError("Vector backend returned invalid collection metadata")
            fields = meta.get("Fields", [])
            has_content = any(
                f.get("FieldName") == "content" and f.get("FieldType") == "text" for f in fields
            )
            fulltext = meta.get("FullText") or []
            has_content_fulltext = any(ft.get("Field") == "content" for ft in fulltext)
            result = has_content and has_content_fulltext
            expires_at = None if result else time.monotonic() + _FULLTEXT_UNSUPPORTED_CACHE_TTL
            self._fulltext_available[cache_key] = (result, expires_at)
            return result
        except Exception as _log_error:
            if raise_on_error:
                logger.debug(
                    "Full-text configuration check failed error_type=%s", type(_log_error).__name__
                )
                raise
            logger.debug(
                "Full-text configuration check failed; treating full-text as unavailable error_type=%s",
                type(_log_error).__name__,
            )
            return False

    async def _get_cached_count(self, uri: str, ctx) -> int:
        """Get cached count of records for a URI (TTL=1h)."""
        _COUNT_CACHE_TTL = 3600
        vector_store = self._get_vector_store()

        # Include account_id in cache key for multi-tenant safety
        account_id = getattr(ctx, "account_id", None) if ctx else None
        cache_key = f"{account_id}:{uri}" if account_id else uri

        now = time.time()
        cached = self._count_cache.get(cache_key)
        if cached and (now - cached[1]) < _COUNT_CACHE_TTL:
            return cached[0]

        count = await vector_store.count(filter=PathScope("uri", uri, depth=-1), ctx=ctx)
        # Evict oldest entries if cache exceeds max size
        if len(self._count_cache) >= self._count_cache_max_size:
            oldest_keys = sorted(self._count_cache, key=lambda k: self._count_cache[k][1])
            for k in oldest_keys[: len(oldest_keys) // 2]:
                del self._count_cache[k]
        self._count_cache[cache_key] = (count, now)
        return count

    async def _grep_fs(
        self,
        uri,
        pattern,
        exclude_uri,
        case_insensitive,
        node_limit,
        level_limit,
        ctx,
        content_transform=None,
        allowed_uris=None,
        before_context=0,
        after_context=0,
    ):
        """Filesystem grep path: prefer native agfs grep and fall back if unavailable."""
        native_safe = (
            content_transform is None
            and allowed_uris is None
            and self._ctx_or_default(ctx).data_access is None
        )
        if native_safe:
            try:
                # Session grep historically used the Python fallback, where
                # level_limit counts directory expansions and therefore
                # includes files one path segment deeper than native grep.
                # Preserve that public behavior when selecting the fast path.
                native_level_limit = (
                    level_limit + 1
                    if is_session_uri(uri) and level_limit is not None
                    else level_limit
                )
                return await self._grep_with_agfs(
                    uri=uri,
                    pattern=pattern,
                    exclude_uri=exclude_uri,
                    case_insensitive=case_insensitive,
                    node_limit=node_limit,
                    level_limit=native_level_limit,
                    ctx=ctx,
                    before_context=before_context,
                    after_context=after_context,
                )
            except (AttributeError, AGFSNotSupportedError, NotImplementedError) as e:
                logger.info(
                    "agfs grep unavailable, falling back to VikingFS implementation: %s",
                    type(e).__name__,
                )

        return await self._grep_encrypted(
            uri=uri,
            pattern=pattern,
            exclude_uri=exclude_uri,
            case_insensitive=case_insensitive,
            node_limit=node_limit,
            level_limit=level_limit,
            ctx=ctx,
            content_transform=content_transform,
            allowed_uris=allowed_uris,
            before_context=before_context,
            after_context=after_context,
        )

    async def _grep_vikingdb_then_fs(
        self,
        uri,
        pattern,
        exclude_uri,
        case_insensitive,
        node_limit,
        level_limit,
        ctx,
        allowed_uris=None,
        tag_filter=None,
        include_tags=False,
        before_context=0,
        after_context=0,
        engine="vikingdb_then_fs",
    ):
        """VikingDB bm25 recall + local fs precise matching."""
        vector_store = self._get_vector_store()
        tags_by_uri: Dict[str, List[str]] = {}
        output_fields = (
            ["uri", "search_tags"] if tag_filter is not None or include_tags else ["uri"]
        )

        # Split regex alternation (e.g. "error|warning|fail") and join as a
        # single query string for bm25 search. VikingDB's standard tokenizer
        # will handle the tokenization of the query string.
        query = " ".join(kw.strip() for kw in pattern.split("|") if kw.strip())
        excluded_prefix = None
        if exclude_uri:
            excluded_prefix = exclude_uri.rstrip("/")
            if self._ctx_or_default(ctx).data_access is None:
                await self._ensure_access(excluded_prefix, ctx)
        filter_expr = _build_grep_scope_filter(
            uri,
            level_limit,
            exclude_uri=excluded_prefix,
            tag_filter=tag_filter,
        )

        # Auto-adapt bm25 recall limit: recall up to 5x requested matches
        # while capping at VikingDB's max limit. If node_limit is unset,
        # use the maximum limit to avoid truncation.
        station = engine == "bytedviking_then_fs"
        remote_return_limit = (
            (min(max(node_limit * 5, 1000), 10000) if node_limit else 10000)
            if station
            else (min(node_limit * 5, 100000) if node_limit else 100000)
        )

        async def filesystem_fallback():
            nonlocal allowed_uris, tags_by_uri
            if tag_filter is not None and allowed_uris is None:
                try:
                    records = await self._grep_tag_records(
                        vector_store,
                        _build_grep_scope_filter(uri, level_limit, tag_filter=tag_filter),
                        ctx,
                        ordered=engine in {"opengauss_then_fs", "opengauss_fs"},
                    )
                except Exception as filter_error:
                    logger.info(
                        "grep tag-filter fallback failed; returning no results: %s",
                        type(filter_error).__name__,
                    )
                    return {"matches": [], "count": 0, "match_count": 0, "files_scanned": 0}
                allowed_uris = {str(record["uri"]) for record in records if record.get("uri")}
                if not allowed_uris:
                    return {"matches": [], "count": 0, "match_count": 0, "files_scanned": 0}
                tags_by_uri = {
                    str(record["uri"]): list(record.get("search_tags") or [])
                    for record in records
                    if record.get("uri")
                }
            fallback_kwargs = {
                "uri": uri,
                "pattern": pattern,
                "exclude_uri": exclude_uri,
                "case_insensitive": case_insensitive,
                "node_limit": node_limit,
                "level_limit": level_limit,
                "ctx": ctx,
                "before_context": before_context,
                "after_context": after_context,
            }
            if allowed_uris is not None:
                fallback_kwargs["allowed_uris"] = allowed_uris
            fallback_result = self._attach_grep_tags(
                await self._grep_fs(**fallback_kwargs), tags_by_uri
            )
            if station:
                fallback_result = {**fallback_result, "candidate_limit": remote_return_limit}
            return fallback_result

        if station and not _station_pattern_supported(pattern):
            return await filesystem_fallback()

        # Step 1: vikingdb recall candidate files
        try:
            logger.debug(
                "Vector keyword search prepared query_length=%d limit=%d has_filter=%s",
                len(query),
                remote_return_limit,
                bool(filter_expr),
            )
            result = await vector_store.search_by_keywords(
                query=query,
                mode="bm25",
                fields=["content"],
                limit=remote_return_limit,
                filter=filter_expr,
                output_fields=output_fields,
                ctx=ctx,
            )
            if station:
                if not isinstance(result, list) or any(
                    not isinstance(record, dict)
                    or not _station_candidate_in_scope(
                        record.get("uri"), uri, level_limit, excluded_prefix
                    )
                    for record in result
                ):
                    raise ValueError("Station full-text recall returned invalid candidate scope")
        except Exception as e:
            logger.info("grep vikingdb step failed, falling back to fs: %s", type(e).__name__)
            return await filesystem_fallback()

        # The backend returns a page of candidates, so a full page may be incomplete.
        candidate_limit_reached = len(result) >= remote_return_limit
        if station and (not result or candidate_limit_reached):
            fallback_result = await filesystem_fallback()
            if candidate_limit_reached:
                fallback_result["candidate_limit_reached"] = True
            return fallback_result
        candidate_uris = [r["uri"] for r in result if r.get("uri")]
        if allowed_uris is not None:
            candidate_uris = [
                candidate_uri for candidate_uri in candidate_uris if candidate_uri in allowed_uris
            ]
        if excluded_prefix:
            candidate_uris = [
                u
                for u in candidate_uris
                if u != excluded_prefix and not u.startswith(excluded_prefix + "/")
            ]
        if station:
            candidate_uris = list(dict.fromkeys(candidate_uris))
        # Step 2: local fs precise matching on candidate files
        if candidate_uris:
            grep_result = await self._grep_in_files(
                candidate_uris,
                pattern,
                case_insensitive,
                node_limit,
                ctx,
                before_context,
                after_context,
                **({"fs_semantics": True} if station else {}),
            )
        else:
            grep_result = {"matches": [], "count": 0, "match_count": 0, "files_scanned": 0}

        if station:
            if not grep_result.get("matches"):
                return await filesystem_fallback()
            grep_result["candidate_limit"] = remote_return_limit
        if candidate_limit_reached:
            grep_result["candidate_limit_reached"] = True
        if not candidate_uris or (tag_filter is None and not include_tags):
            return grep_result
        return self._attach_grep_tags(
            grep_result,
            {
                str(record["uri"]): list(record.get("search_tags") or [])
                for record in result
                if record.get("uri")
            },
        )

    async def _grep_tag_records(self, vector_store, filter, ctx, ordered=False):
        if not ordered:
            return await vector_store.filter(
                filter=filter,
                limit=100000,
                output_fields=["uri", "search_tags"],
                ctx=ctx,
            )

        # Unordered OG filters dispatch to random ANN sampling, not a full tag listing.
        records = []
        offset = 0
        while True:
            page = await vector_store.filter(
                filter=filter,
                limit=100000,
                offset=offset,
                order_by="id",
                order_desc=False,
                output_fields=["uri", "search_tags"],
                ctx=ctx,
            )
            records.extend(page)
            if len(page) < 100000:
                return records
            offset += len(page)

    @staticmethod
    def _attach_grep_tags(result: Dict, tags_by_uri: Dict[str, List[str]]) -> Dict:
        if not tags_by_uri:
            return result
        result = dict(result)
        result["matches"] = [
            {**match, "tags": tags_by_uri.get(str(match.get("uri") or ""), [])}
            for match in result.get("matches", [])
        ]
        return result

    async def _grep_in_files(
        self,
        file_uris: List[str],
        pattern: str,
        case_insensitive: bool,
        node_limit: Optional[int],
        ctx: Optional[RequestContext],
        before_context: int = 0,
        after_context: int = 0,
        *,
        fs_semantics: bool = False,
    ) -> Dict:
        """Execute regex matching in specified file list (vikingdb_then_fs Step 2)."""
        compiled_pattern = await _compile_grep_pattern(pattern, case_insensitive)

        results = []
        files_scanned = 0

        if fs_semantics:
            # Station candidates must use the same newline/context handling as FS.
            for file_uri in file_uris:
                remaining_limit = node_limit - len(results) if node_limit else None
                matches, scanned_count = await self._grep_single_file(
                    file_uri,
                    compiled_pattern,
                    ctx,
                    node_limit=remaining_limit,
                    before_context=before_context,
                    after_context=after_context,
                )
                results.extend(matches)
                files_scanned += scanned_count
                if node_limit and len(results) >= node_limit:
                    break
            return {
                "matches": results,
                "count": len(results),
                "match_count": len(results),
                "files_scanned": files_scanned,
                "limit_reached": bool(node_limit and len(results) >= node_limit),
            }

        for file_uri in file_uris:
            files_scanned += 1
            try:
                content_bytes = await self.read(file_uri, ctx=ctx)
                content = content_bytes.decode("utf-8", errors="replace")
            except Exception:
                continue

            remaining_limit = node_limit - len(results) if node_limit else None
            results.extend(
                await self._grep_matching_lines(
                    file_uri,
                    content.splitlines(),
                    compiled_pattern,
                    remaining_limit,
                    before_context,
                    after_context,
                )
            )
            if results and node_limit and len(results) >= node_limit:
                break

        return {
            "matches": results,
            "count": len(results),
            "match_count": len(results),
            "files_scanned": files_scanned,
        }

    async def _grep_with_agfs(
        self,
        uri: str,
        pattern: str,
        exclude_uri: Optional[str] = None,
        case_insensitive: bool = False,
        node_limit: Optional[int] = None,
        level_limit: int = 10,
        ctx: Optional[RequestContext] = None,
        before_context: int = 0,
        after_context: int = 0,
    ) -> Dict:
        """Grep using agfs native implementation.

        This is the optimized path for non-encrypted files.
        Uses agfs.grep() which performs matching on the server side.

        Prefer pushing filters down to agfs backend:
        - exclude_uri -> exclude_path
        - level_limit -> level_limit

        Args:
            uri: Viking URI
            pattern: Regular expression pattern to search for
            exclude_uri: Optional URI prefix to exclude from search
            case_insensitive: Whether to perform case-insensitive matching
            node_limit: Maximum number of results to return
            level_limit: Maximum depth level to traverse
            ctx: Request context
            before_context: Number of lines to include before each match
            after_context: Number of lines to include after each match

        Returns:
            Dict with matches, count, match_count, files_scanned, limit_reached.
            limit_reached indicates possible truncation before ACL filtering,
            not a confirmed count of omitted or visible matches.
        """
        path = self._uri_to_path(uri, ctx=ctx)

        excluded_path = None
        if exclude_uri:
            normalized_excluded_uri = exclude_uri.rstrip("/")
            if self._ctx_or_default(ctx).data_access is None:
                await self._ensure_access(normalized_excluded_uri, ctx)
            excluded_path = self._uri_to_path(normalized_excluded_uri, ctx=ctx)

        try:
            result = await self._async_agfs.grep(
                path=path,
                pattern=pattern,
                recursive=True,
                case_insensitive=case_insensitive,
                stream=False,
                node_limit=node_limit,
                exclude_path=excluded_path,
                level_limit=level_limit,
                before_context=before_context,
                after_context=after_context,
            )
        except (AttributeError, AGFSNotSupportedError, NotImplementedError) as _log_error:
            # Capability missing: let the outer caller fall back to the VikingFS implementation.
            logger.debug(
                "agfs grep unavailable, falling back to VikingFS implementation error_type=%s",
                type(_log_error).__name__,
            )
            raise

        matches = result.get("matches", [])
        # The backend applies node_limit before ACL filtering. Preserve only the
        # cap signal, never the denied matches or their count.
        limit_reached = bool(node_limit and len(matches) >= node_limit)
        results = []
        files_scanned_set = set()
        real_ctx = self._ctx_or_default(ctx)

        # Resolve every matched file to a Viking URI first, then run one
        # ACL-aware batch authorization. ``_is_accessible`` is ACL-blind for
        # ``viking://resources`` and would leak content protected by restricted
        # inheritance, so matched URIs must go through ``_can_access_many`` the
        # same way filesystem reads and vector retrieval do.
        match_uris: List[str] = []
        for match in matches:
            match_file = match.get("file", "")
            if not match_file:
                continue
            agfs_file_path = self._resolve_grep_match_agfs_path(path, match_file)
            match_uris.append(self._path_to_uri(agfs_file_path, ctx=ctx))

        access = await self._can_access_many(match_uris, real_ctx)

        for match in matches:
            match_file = match.get("file", "")
            if not match_file:
                continue

            agfs_file_path = self._resolve_grep_match_agfs_path(path, match_file)

            file_uri = self._path_to_uri(agfs_file_path, ctx=ctx)
            if not access.get(file_uri, False):
                continue

            files_scanned_set.add(file_uri)

            mapped_match = {
                "line": match.get("line", match.get("line_number", 0)),
                "uri": file_uri,
                "content": match.get("content", ""),
            }
            if before_context > 0:
                mapped_match["before_context"] = match.get("before_context", [])
            if after_context > 0:
                mapped_match["after_context"] = match.get("after_context", [])
            results.append(mapped_match)

            if node_limit and len(results) >= node_limit:
                break

        # Prefer backend-provided scanned file count if available; otherwise fall back to
        # counting files that produced at least one match (best-effort).
        backend_files_scanned = result.get("files_scanned")
        if isinstance(backend_files_scanned, int) and backend_files_scanned >= 0:
            files_scanned = (
                len(files_scanned_set) if real_ctx.actor_peer_id else backend_files_scanned
            )
        else:
            files_scanned = len(files_scanned_set)

        return {
            "matches": results,
            "count": len(results),
            "match_count": len(results),
            "files_scanned": files_scanned,
            "limit_reached": limit_reached,
        }

    async def _grep_encrypted(
        self,
        uri: str,
        pattern: str,
        exclude_uri: Optional[str] = None,
        case_insensitive: bool = False,
        node_limit: Optional[int] = None,
        level_limit: int = 10,
        ctx: Optional[RequestContext] = None,
        content_transform: Optional[Callable[[str, str], str]] = None,
        allowed_uris: Optional[Set[str]] = None,
        before_context: int = 0,
        after_context: int = 0,
    ) -> Dict:
        """Grep implementation for encrypted files.

        This implementation decrypts files at VikingFS layer before matching.
        Used when encryption is enabled or when agfs.grep is not available.

        Args:
            uri: Viking URI
            pattern: Regular expression pattern to search for
            exclude_uri: Optional URI prefix to exclude from search
            case_insensitive: Whether to perform case-insensitive matching
            node_limit: Maximum number of results to return
            level_limit: Maximum depth level to traverse (default: 10)
            ctx: Request context

        Returns:
            Dict with matches, count, match_count, files_scanned
        """
        compiled_pattern = await _compile_grep_pattern(pattern, case_insensitive)
        excluded_prefix = None
        if exclude_uri:
            excluded_prefix = exclude_uri.rstrip("/")
            if self._ctx_or_default(ctx).data_access is None:
                await self._ensure_access(excluded_prefix, ctx)
        file_uris = await self._collect_grep_files(
            uri,
            excluded_prefix=excluded_prefix,
            level_limit=level_limit,
            ctx=ctx,
            allowed_uris=allowed_uris,
        )
        results, files_scanned = await self._grep_files_parallel(
            file_uris,
            compiled_pattern=compiled_pattern,
            node_limit=node_limit,
            ctx=ctx,
            content_transform=content_transform,
            before_context=before_context,
            after_context=after_context,
        )

        return {
            "matches": results,
            "count": len(results),
            "match_count": len(results),
            "files_scanned": files_scanned,
        }

    async def _collect_grep_files(
        self,
        uri: str,
        excluded_prefix: Optional[str],
        level_limit: int,
        ctx: Optional[RequestContext] = None,
        allowed_uris: Optional[Set[str]] = None,
    ) -> List[str]:
        file_uris: List[str] = []

        async def search_recursive(current_uri: str, current_depth: int) -> None:
            if current_depth > level_limit:
                return

            normalized_current_uri = current_uri
            if excluded_prefix and (
                normalized_current_uri == excluded_prefix
                or normalized_current_uri.startswith(excluded_prefix + "/")
            ):
                logger.debug(
                    "Skipping excluded uri during grep: %s",
                    safe_uri_for_log(str(normalized_current_uri)),
                )
                return

            offset = 0
            while True:
                try:
                    entries = await self.ls(
                        normalized_current_uri,
                        node_limit=_GREP_LS_PAGE_SIZE,
                        offset=offset,
                        ctx=ctx,
                    )
                except PermissionDeniedError as _log_error:
                    # A denial on the first page means this child subtree is
                    # no longer visible and can be skipped. Once traversal has
                    # consumed a page, swallowing the error would misreport a
                    # partial result as complete.
                    if current_depth == 0 or offset > 0:
                        raise
                    logger.debug(
                        "Skipping inaccessible directory during grep: %s error_type=%s",
                        safe_uri_for_log(str(normalized_current_uri)),
                        type(_log_error).__name__,
                    )
                    return

                for entry in entries:
                    entry_uri = VikingURI(normalized_current_uri).join(entry["name"]).uri
                    if excluded_prefix and (
                        entry_uri == excluded_prefix or entry_uri.startswith(excluded_prefix + "/")
                    ):
                        logger.debug(
                            "Skipping excluded uri during grep: %s",
                            safe_uri_for_log(str(entry_uri)),
                        )
                        continue
                    if entry.get("access") == "denied":
                        logger.debug(
                            "Skipping inaccessible uri during grep: %s",
                            safe_uri_for_log(str(entry_uri)),
                        )
                        continue

                    if entry.get("isDir"):
                        await search_recursive(entry_uri, current_depth + 1)
                    elif allowed_uris is None or entry_uri in allowed_uris:
                        file_uris.append(entry_uri)

                if len(entries) < _GREP_LS_PAGE_SIZE:
                    break
                offset += len(entries)

        normalized_uri = uri
        if excluded_prefix and (
            normalized_uri == excluded_prefix or normalized_uri.startswith(excluded_prefix + "/")
        ):
            logger.debug(
                "Skipping excluded uri during grep: %s", safe_uri_for_log(str(normalized_uri))
            )
            return file_uris
        root_stat = await self.stat(normalized_uri, ctx=ctx, skip_count=True)
        if not root_stat.get("isDir", False):
            if allowed_uris is None or normalized_uri in allowed_uris:
                file_uris.append(normalized_uri)
            return file_uris

        await search_recursive(uri, 0)
        return file_uris

    async def _grep_files_parallel(
        self,
        file_uris: List[str],
        compiled_pattern,
        node_limit: Optional[int],
        ctx: Optional[RequestContext] = None,
        content_transform: Optional[Callable[[str, str], str]] = None,
        before_context: int = 0,
        after_context: int = 0,
    ) -> tuple[List[Dict[str, Any]], int]:
        results: List[Dict[str, Any]] = []
        files_scanned = 0
        concurrency = _pkg()._DEFAULT_GREP_FILE_CONCURRENCY
        for start in range(0, len(file_uris), concurrency):
            batch_uris = file_uris[start : start + concurrency]
            remaining_limit = node_limit - len(results) if node_limit else None
            batch_jobs = [
                self._grep_single_file(
                    entry_uri,
                    compiled_pattern,
                    ctx,
                    node_limit=remaining_limit,
                    content_transform=content_transform,
                    before_context=before_context,
                    after_context=after_context,
                )
                for entry_uri in batch_uris
            ]
            batch_results = await asyncio.gather(*batch_jobs)
            for matches, scanned_count in batch_results:
                files_scanned += scanned_count
                for match in matches:
                    results.append(match)
                    if node_limit and len(results) >= node_limit:
                        return results, files_scanned

        return results, files_scanned

    async def _grep_single_file(
        self,
        entry_uri: str,
        compiled_pattern,
        ctx: Optional[RequestContext] = None,
        node_limit: Optional[int] = None,
        content_transform: Optional[Callable[[str, str], str]] = None,
        before_context: int = 0,
        after_context: int = 0,
    ) -> tuple[List[Dict[str, Any]], int]:
        try:
            content = await self.read(entry_uri, ctx=ctx)
            if isinstance(content, bytes):
                content = content.decode("utf-8", errors="replace")
            if content_transform is not None:
                content = content_transform(content, entry_uri)

            matches = await self._grep_matching_lines(
                entry_uri,
                content.split("\n"),
                compiled_pattern,
                node_limit,
                before_context,
                after_context,
            )
            return matches, 1
        except Exception as e:
            logger.debug(
                "Failed to grep %s: %s", safe_uri_for_log(str(entry_uri)), type(e).__name__
            )
            return [], 1

    async def _grep_matching_lines(
        self,
        uri: str,
        lines: List[str],
        compiled_pattern,
        node_limit: Optional[int],
        before_context: int,
        after_context: int,
    ) -> List[Dict[str, Any]]:
        limit = min(len(lines), max(1, node_limit)) if node_limit else len(lines)
        indices = await asyncio.to_thread(compiled_pattern.matching_lines, lines, limit)
        return [
            self._build_grep_match(uri, lines, index, before_context, after_context)
            for index in indices
        ]

    @staticmethod
    def _build_grep_match(
        uri: str,
        lines: List[str],
        line_index: int,
        before_context: int,
        after_context: int,
    ) -> Dict[str, Any]:
        match = {
            "line": line_index + 1,
            "uri": uri,
            "content": lines[line_index],
        }
        if before_context > 0:
            start = max(0, line_index - before_context)
            match["before_context"] = [
                {"line": index + 1, "content": lines[index]} for index in range(start, line_index)
            ]
        if after_context > 0:
            end = min(len(lines), line_index + after_context + 1)
            match["after_context"] = [
                {"line": index + 1, "content": lines[index]} for index in range(line_index + 1, end)
            ]
        return match

    def _resolve_grep_match_agfs_path(self, base_path: str, match_file: str) -> str:
        """Resolve a grep match path (relative to query root) into a full AGFS path."""
        if match_file == ".":
            return base_path
        return f"{base_path.rstrip('/')}/{match_file.lstrip('/')}"
