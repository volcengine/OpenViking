# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Grep and search-backend mixin for VikingFS."""

import asyncio
import sys
import time
from contextlib import nullcontext, suppress
from contextvars import ContextVar
from typing import Any, Callable, Dict, List, Optional, Sequence, Set

import openviking_cli.exceptions as errors
from openviking.core.namespace import is_session_uri
from openviking.observability.log_safety import safe_uri_for_log
from openviking.pyagfs import compile_grep_pattern
from openviking.pyagfs.exceptions import AGFSInvalidOperationError, AGFSNotSupportedError
from openviking.server.identity import RequestContext
from openviking.storage.expr import FilterExpr, PathScope, RawDSL
from openviking.storage.scope_filter import build_scope_filter, merge_filters
from openviking.storage.viking_fs._base import logger
from openviking_cli.exceptions import InvalidArgumentError, PermissionDeniedError
from openviking_cli.utils.config.grep_config import GrepEngine
from openviking_cli.utils.uri import VikingURI

_GREP_LS_PAGE_SIZE = 1000
_FULLTEXT_UNSUPPORTED_CACHE_TTL = 60.0


class ScanBudget:
    def __init__(self, files=2000, max_bytes=64 * 1024 * 1024, timeout=8.0):
        self.files, self.bytes, self.deadline = files, max_bytes, time.monotonic() + timeout
        self.reason, self.completed, self.sizes = None, [], {}
        self.scanned, self.search_mode, self.cut, self.lock = 0, "filesystem", False, asyncio.Lock()

    def expired(self) -> bool:
        self.reason = self.reason or ("timeout" if time.monotonic() >= self.deadline else None)
        return bool(self.reason)

    def reserve(self, size: int, count: int = 1) -> bool:
        if self.expired() or count > self.files or size > self.bytes:
            self.reason = self.reason or ("max_files" if count > self.files else "max_bytes")
            return False
        self.files, self.bytes = self.files - count, self.bytes - size
        return True


_scan: ContextVar[Optional[ScanBudget]] = ContextVar("grep_scan_budget", default=None)


async def _run_budget(vfs, coro, limit, scopes=False):
    c = vfs.grep_config
    b = ScanBudget(*((c.max_scan_files, c.max_scan_bytes, c.scan_timeout_seconds) if c else ()))
    tok, t = _scan.set(b), asyncio.create_task(coro)
    try:
        done, _ = await asyncio.wait([t], timeout=max(0.0, b.deadline - time.monotonic()))
    finally:
        _scan.reset(tok)
        t.cancel() if not t.done() else None
        await asyncio.gather(t, return_exceptions=True)
    b.reason = b.reason if done else (b.reason or "timeout")
    h = b.completed[:limit] if limit and limit > 0 else list(b.completed)
    fb = {"matches": h, "count": len(h), "match_count": len(h), "files_scanned": b.scanned}
    fb["search_mode"] = b.search_mode
    out = t.result() if done else (([fb], h, False) if scopes else fb)
    res = out[0][0] if scopes and out[0] else (out if not scopes else {})
    if b.reason and not res.get("limit_reached"):
        res.update(truncated=True, truncate_reason=b.reason)
    return out


def _bounded_scan(g):
    def w(s, *a, **k):
        c, n = g(s, *a, **k), k.get("node_limit", a[4] if len(a) > 4 else None)
        return c if _scan.get() else _run_budget(s, c, n)

    return w


def _pkg():
    return sys.modules[__package__]


async def _compile_grep_pattern(pattern: str, case_insensitive: bool):
    try:
        return await asyncio.to_thread(compile_grep_pattern, pattern, case_insensitive)
    except ValueError as exc:
        raise InvalidArgumentError(f"Invalid grep pattern: {exc}") from exc


def _build_grep_scope_filter(
    uri: str | Sequence[str],
    level_limit: Optional[int],
    *,
    exclude_uri: Optional[str] = None,
    tag_filter: Optional[Dict[str, Any]] = None,
) -> Optional[FilterExpr]:
    """Build grep's bounded path scope without changing its filter shape."""
    target_dirs = [uri] if isinstance(uri, str) else list(uri)
    scope = build_scope_filter(
        target_directories=target_dirs,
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

    async def _validate_grep_scope(
        self, target: str | Sequence[str], ctx: Optional[RequestContext]
    ) -> tuple[RequestContext, Dict[str, bool]]:
        uris = [target] if isinstance(target, str) else list(dict.fromkeys(target))
        ctx = self.authorize_read(self._ctx_or_default(ctx), uris)
        await self._ensure_traversable(uris, ctx)
        stats = await asyncio.gather(*(self.stat_raw(u, ctx=ctx) for u in uris))
        if b := _scan.get():
            b.sizes.update((u, s) for u, s in zip(uris, stats, strict=True) if isinstance(s, dict))
        return ctx, {
            u: bool(isinstance(s, dict) and s.get("isDir"))
            for u, s in zip(uris, stats, strict=True)
        }

    def _with_scan_scopes(self, coro, node_limit):
        return coro if _scan.get() else _run_budget(self, coro, node_limit, True)

    async def _scan_read(self, uri, ctx, authorized=True):
        if not (b := _scan.get()):
            return await (self._read_bytes(uri, ctx) if authorized else self.read(uri, ctx=ctx))
        st = None if b.expired() else b.sizes.get(uri)
        if not b.reason and b.files > 0 and not isinstance((st or {}).get("size"), int):
            with suppress(Exception):
                st = b.sizes[uri] = await self.stat_raw(uri, ctx=ctx)
        kn = st.get("size") if isinstance(st, dict) and isinstance(st.get("size"), int) else None
        async with b.lock if kn is None and b.bytes < 65536 else nullcontext():
            if not b.reserve(sz := kn or 0):
                return None
            ok, fs = False, st if kn is not None else {}
            try:
                rd = self._read_bytes(uri, ctx, max_bytes=b.bytes, file_stat=fs)
                raw = await (rd if authorized else self.read(uri, ctx=ctx))
                n = len(raw if isinstance(raw, bytes) else str(raw).encode())
                ok = n <= sz or b.reserve(n - sz, 0)
            except errors.ResourceExhaustedError:
                b.reason = "max_bytes"
            b.scanned += ok
            b.files, b.bytes = b.files + (not ok), b.bytes + (0 if ok else sz)
            return raw if ok else None

    @_bounded_scan
    async def grep(
        self,
        uri: str | Sequence[str],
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
        # Keep legacy positional arguments stable; new output options follow.
        files_with_matches: bool = False,
    ) -> Dict:
        """Content search by pattern or keywords.

        Optimized implementation that uses agfs native grep when possible.
        The ragfs layer greps transparently over encrypted and plaintext files
        (it decrypts via account_id when an encryption layer is configured).
        Falls back to VikingFS layer implementation if native grep is unavailable.
        When engine="auto" and vikingdb is available with sufficient data,
        uses vikingdb bm25 recall + local fs precise matching.

        Args:
            uri: Viking URI or sequence of Viking URIs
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
            Dict with matches, count, match_count, files_scanned
        """
        uris = [uri] if isinstance(uri, str) else list(dict.fromkeys(uri))
        target_arg: str | List[str] = uris[0] if len(uris) == 1 else uris
        ctx, is_dir_by_uri = await self._validate_grep_scope(uris, ctx)
        if files_with_matches:
            before_context = after_context = 0
            if node_limit == 0:
                return {
                    "matches": [],
                    "count": 0,
                    "match_count": 0,
                    "files_scanned": 0,
                    "limit_reached": True,
                }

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
            or any(is_session_uri(u) for u in uris)
            else await self._resolve_grep_engine(
                engine, target_arg, ctx, switch_to_remote_threshold
            )
        )
        tags_by_uri: Dict[str, List[str]] = {}
        if tag_filter is not None and resolved_engine in {"fs", "opengauss_fs"}:
            vector_store = self._get_vector_store()
            if vector_store is None:
                return {
                    "matches": [],
                    "count": 0,
                    "match_count": 0,
                    "files_scanned": 0,
                    "search_mode": "filesystem",
                }
            account_id = getattr(ctx, "account_id", None)
            backend = (
                await vector_store.get_account_backend(account_id)
                if account_id and hasattr(vector_store, "get_account_backend")
                else vector_store
            )
            backend_type = getattr(backend, "_mode", getattr(backend, "_backend_type", "unknown"))
            records = await self._grep_tag_records(
                vector_store,
                _build_grep_scope_filter(
                    target_arg,
                    level_limit,
                    tag_filter=tag_filter,
                ),
                ctx,
                # force_fs bypasses engine resolution, but OG tag enumeration
                # must still avoid the unordered filter's ANN sampling path.
                ordered=resolved_engine == "opengauss_fs" or backend_type == "opengauss",
            )
            allowed_uris = {
                str(record["uri"])
                for record in records
                if record.get("uri") and record.get("level") not in (0, 1)
            }
            if not allowed_uris:
                return {
                    "matches": [],
                    "count": 0,
                    "match_count": 0,
                    "files_scanned": 0,
                    "search_mode": "filesystem",
                }
            tags_by_uri = {
                str(record["uri"]): list(record.get("search_tags") or [])
                for record in records
                if record.get("uri") and record.get("level") not in (0, 1)
            }

        if resolved_engine in {"fs", "opengauss_fs"}:
            result = await self._grep_fs(
                uri=target_arg,
                pattern=pattern,
                exclude_uri=exclude_uri,
                case_insensitive=case_insensitive,
                node_limit=node_limit,
                level_limit=level_limit,
                ctx=ctx,
                content_transform=content_transform,
                allowed_uris=allowed_uris,
                **({"files_with_matches": True} if files_with_matches else {}),
                before_context=before_context,
                after_context=after_context,
                is_dir_by_uri=is_dir_by_uri,
            )
        else:  # BM25 candidates followed by precise filesystem matching.
            route_kwargs = (
                {"engine": resolved_engine} if resolved_engine == "opengauss_then_fs" else {}
            )
            result = await self._grep_vikingdb_then_fs(
                uri=target_arg,
                pattern=pattern,
                exclude_uri=exclude_uri,
                case_insensitive=case_insensitive,
                node_limit=node_limit,
                level_limit=level_limit,
                ctx=ctx,
                allowed_uris=allowed_uris,
                tag_filter=tag_filter,
                **({"files_with_matches": True} if files_with_matches else {}),
                before_context=before_context,
                after_context=after_context,
                include_tags=include_tags,
                is_dir_by_uri=is_dir_by_uri,
                **route_kwargs,
            )
        return self._attach_grep_tags(result, tags_by_uri)

    async def _resolve_grep_engine(
        self,
        engine: GrepEngine,
        uri: str | Sequence[str],
        ctx,
        switch_to_remote_threshold: int = 10000,
    ) -> str:
        """Resolve the actual grep engine to use."""
        if engine == "fs":
            return "fs"

        # Check backend availability before selecting full-text recall.
        vector_store = self._get_vector_store()
        if not vector_store:
            return "fs"

        account_id = getattr(ctx, "account_id", None) if ctx is not None else None
        if account_id and hasattr(vector_store, "get_account_backend"):
            backend = await vector_store.get_account_backend(account_id)
        else:
            backend = vector_store
        backend_type = getattr(backend, "_mode", getattr(backend, "_backend_type", "unknown"))
        fallback_engine = "opengauss_fs" if backend_type == "opengauss" else "fs"
        supported = getattr(backend, "supports_fulltext_grep", None)
        if supported is None:
            # Compatibility for older duck-typed stores without adapter capabilities.
            supported = backend_type in ("volcengine", "vikingdb", "opengauss")
        if not supported:
            return fallback_engine
        # Check collection has content field and FullText config
        if not await self._collection_has_fulltext(vector_store, ctx):
            return fallback_engine

        # Explicit fulltext mode and auto with threshold=0 skip the count check.
        if engine == "fulltext" or switch_to_remote_threshold == 0:
            return "opengauss_then_fs" if backend_type == "opengauss" else "vikingdb_then_fs"

        # Check data volume threshold
        uris = [uri] if isinstance(uri, str) else list(uri)
        try:
            counts = await asyncio.gather(*(self._get_cached_count(u, ctx) for u in uris))
            if sum(counts) < switch_to_remote_threshold:
                return fallback_engine
        except Exception as _log_error:
            logger.info(
                "grep engine=auto: count() check failed, falling back to fs error_type=%s",
                type(_log_error).__name__,
            )
            return fallback_engine

        return "opengauss_then_fs" if backend_type == "opengauss" else "vikingdb_then_fs"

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
        probe_backend = backend if backend is not None else vector_store
        probe = getattr(probe_backend, "fulltext_available", None)
        if callable(probe):
            # Readiness hooks own their serving probe/cache for any adapter.
            try:
                available = await probe()
                if available is not None:
                    return bool(available)
            except Exception:
                if raise_on_error:
                    raise
                return False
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
        files_with_matches: bool = False,
        before_context=0,
        after_context=0,
        is_dir_by_uri: Optional[Dict[str, bool]] = None,
    ):
        """Filesystem grep path: prefer native agfs grep and fall back if unavailable."""
        data_access = self._ctx_or_default(ctx).data_access
        native_safe = content_transform is None and allowed_uris is None and data_access is None
        if not native_safe:
            # Record which correctness gate sent this grep to the Python
            # fallback, so a missing "grep max_threads estimate" log is
            # explainable without reproducing the request.
            logger.info(
                "native grep skipped; using VikingFS fallback "
                "content_transform=%s allowed_uris=%s data_access=%s",
                content_transform is not None,
                len(allowed_uris) if allowed_uris is not None else None,
                data_access is not None,
            )
        if native_safe:
            try:
                # Session grep historically used the Python fallback, where
                # level_limit counts directory expansions and therefore
                # includes files one path segment deeper than native grep.
                # Preserve that public behavior when selecting the fast path.
                native_level_limit = (
                    level_limit + 1
                    if isinstance(uri, str) and is_session_uri(uri) and level_limit is not None
                    else level_limit
                )
                result = await self._grep_with_agfs(
                    uri=uri,
                    pattern=pattern,
                    exclude_uri=exclude_uri,
                    case_insensitive=case_insensitive,
                    node_limit=node_limit,
                    level_limit=native_level_limit,
                    ctx=ctx,
                    **({"files_with_matches": True} if files_with_matches else {}),
                    before_context=before_context,
                    after_context=after_context,
                )
                return dict(result, search_mode="filesystem")
            except (AttributeError, AGFSNotSupportedError, NotImplementedError) as e:
                logger.info(
                    "agfs grep unavailable, falling back to VikingFS implementation: %s",
                    type(e).__name__,
                )

        result = await self._grep_encrypted(
            uri=uri,
            pattern=pattern,
            exclude_uri=exclude_uri,
            case_insensitive=case_insensitive,
            node_limit=node_limit,
            level_limit=level_limit,
            ctx=ctx,
            content_transform=content_transform,
            allowed_uris=allowed_uris,
            **({"files_with_matches": True} if files_with_matches else {}),
            before_context=before_context,
            after_context=after_context,
            is_dir_by_uri=is_dir_by_uri,
        )
        return dict(result, search_mode="filesystem")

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
        files_with_matches: bool = False,
        before_context=0,
        after_context=0,
        include_tags=False,
        engine="vikingdb_then_fs",
        is_dir_by_uri: Optional[Dict[str, bool]] = None,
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

        # Recall up to 5x requested matches, bounded by the account adapter's
        # candidate limit. An unset node_limit uses the default maximum budget.
        remote_return_limit = min(node_limit * 5, 100000) if node_limit else 100000
        account_id = getattr(ctx, "account_id", None)
        backend = (
            await vector_store.get_account_backend(account_id)
            if account_id and hasattr(vector_store, "get_account_backend")
            else vector_store
        )
        remote_return_limit = min(
            remote_return_limit, getattr(backend, "fulltext_candidate_limit", 100000)
        )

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
        except Exception as e:
            logger.info("grep vikingdb step failed, falling back to fs: %s", type(e).__name__)
            if tag_filter is not None and allowed_uris is None:
                try:
                    records = await self._grep_tag_records(
                        vector_store,
                        _build_grep_scope_filter(
                            uri,
                            level_limit,
                            tag_filter=tag_filter,
                        ),
                        ctx,
                        ordered=engine in {"opengauss_then_fs", "opengauss_fs"},
                    )
                except Exception as filter_error:
                    logger.info(
                        "grep tag-filter fallback failed; returning no results: %s",
                        type(filter_error).__name__,
                    )
                    return {
                        "matches": [],
                        "count": 0,
                        "match_count": 0,
                        "files_scanned": 0,
                        "search_mode": "filesystem",
                    }
                allowed_uris = {
                    str(record["uri"])
                    for record in records
                    if record.get("uri") and record.get("level") not in (0, 1)
                }
                if not allowed_uris:
                    return {
                        "matches": [],
                        "count": 0,
                        "match_count": 0,
                        "files_scanned": 0,
                        "search_mode": "filesystem",
                    }
                tags_by_uri = {
                    str(record["uri"]): list(record.get("search_tags") or [])
                    for record in records
                    if record.get("uri") and record.get("level") not in (0, 1)
                }
            fallback_kwargs = {
                "uri": uri,
                "pattern": pattern,
                "exclude_uri": exclude_uri,
                "case_insensitive": case_insensitive,
                "node_limit": node_limit,
                "level_limit": level_limit,
                "ctx": ctx,
                **({"files_with_matches": True} if files_with_matches else {}),
                "before_context": before_context,
                "after_context": after_context,
            }
            if is_dir_by_uri is not None:
                fallback_kwargs["is_dir_by_uri"] = is_dir_by_uri
            if allowed_uris is not None:
                fallback_kwargs["allowed_uris"] = allowed_uris
            return self._attach_grep_tags(await self._grep_fs(**fallback_kwargs), tags_by_uri)

        # The backend returns a page of candidates, so a full page may be incomplete.
        candidate_limit_reached = len(result) >= remote_return_limit
        real_ctx = self._ctx_or_default(ctx)
        candidate_uris = list(dict.fromkeys(r["uri"] for r in result if r.get("uri")))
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
        # search_by_keywords already applied _tenant_filter (including acl_filter);
        # keep in-memory namespace/peer guards without repeating ACL vector scrolls.
        candidate_uris = [u for u in candidate_uris if self._is_accessible(u, real_ctx)]
        # Step 2: local fs precise matching on candidate files
        if candidate_uris:
            grep_result = await self._grep_in_files(
                candidate_uris,
                pattern,
                case_insensitive=case_insensitive,
                node_limit=node_limit,
                ctx=ctx,
                **({"files_with_matches": True} if files_with_matches else {}),
                before_context=before_context,
                after_context=after_context,
            )
        else:
            grep_result = {"matches": [], "count": 0, "match_count": 0, "files_scanned": 0}

        grep_result["search_mode"] = "indexed"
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
                output_fields=["uri", "search_tags", "level"],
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
                output_fields=["uri", "search_tags", "level"],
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
        files_with_matches: bool = False,
        before_context: int = 0,
        after_context: int = 0,
    ) -> Dict:
        """Execute regex matching in specified file list (vikingdb_then_fs Step 2)."""
        real_ctx = self._ctx_or_default(ctx)

        paths = [self._uri_to_path(uri, ctx=real_ctx) for uri in file_uris]
        try:
            if b := _scan.get():
                b.search_mode = "indexed"
                raise AGFSNotSupportedError
            native = await self._async_agfs.grep_files(
                paths,
                pattern=pattern,
                case_insensitive=case_insensitive,
                node_limit=None if node_limit == 0 and not files_with_matches else node_limit,
                files_with_matches=files_with_matches,
                before_context=before_context,
                after_context=after_context,
            )
        except (AttributeError, AGFSNotSupportedError, NotImplementedError):
            # Older bindings retain the existing per-file implementation.
            compiled_pattern = await _compile_grep_pattern(pattern, case_insensitive)
        except AGFSInvalidOperationError as exc:
            if str(exc).startswith("invalid operation: Invalid regex pattern:"):
                raise InvalidArgumentError(f"Invalid grep pattern: {exc}") from exc
            raise
        else:
            uris_by_path = dict(zip(paths, file_uris, strict=True))
            matches = [
                {
                    "uri": uris_by_path[match["file"]],
                    **{k: v for k, v in match.items() if k != "file"},
                }
                for match in native.get("matches", [])
                if match.get("file") in uris_by_path
            ]
            return {
                "matches": matches,
                "count": len(matches),
                "match_count": len(matches),
                "files_scanned": native.get("files_scanned", 0),
            }

        results = []
        files_scanned = 0

        for file_uri in file_uris:
            files_scanned += 1
            try:
                content_bytes = await self._scan_read(file_uri, real_ctx)
                if content_bytes is None:
                    files_scanned -= 1
                    break
                content = content_bytes.decode("utf-8", errors="replace")
            except Exception:
                continue

            remaining_limit = node_limit - len(results) if node_limit else None
            matches = await self._grep_matching_lines(
                file_uri,
                content.splitlines(),
                compiled_pattern,
                1 if files_with_matches else remaining_limit,
                0 if files_with_matches else before_context,
                0 if files_with_matches else after_context,
            )
            for match in matches:
                match["size"] = len(content_bytes)
            results.extend(matches)
            b.completed.extend(matches) if b else None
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
        uri: str | Sequence[str],
        pattern: str,
        exclude_uri: Optional[str] = None,
        case_insensitive: bool = False,
        node_limit: Optional[int] = None,
        level_limit: int = 10,
        ctx: Optional[RequestContext] = None,
        files_with_matches: bool = False,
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
            uri: Viking URI or sequence of Viking URIs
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
        single_scope = isinstance(uri, str)
        uris = [uri] if single_scope else list(dict.fromkeys(uri))
        paths = [self._uri_to_path(u, ctx=ctx) for u in uris]

        excluded_path = None
        if exclude_uri:
            normalized_excluded_uri = exclude_uri.rstrip("/")
            if self._ctx_or_default(ctx).data_access is None:
                await self._ensure_access(normalized_excluded_uri, ctx)
            excluded_path = self._uri_to_path(normalized_excluded_uri, ctx=ctx)

        max_threads_by_scope = (
            await self._grep_max_threads_by_scope(uris, self._ctx_or_default(ctx)) or {}
        )

        async def _run_agfs(path: str, scope_uri: str) -> Dict[str, Any]:
            scope_level_limit = (
                level_limit + 1
                if not single_scope and is_session_uri(scope_uri) and level_limit is not None
                else level_limit
            )
            try:
                return await self._async_agfs.grep(
                    path=path,
                    pattern=pattern,
                    recursive=True,
                    case_insensitive=case_insensitive,
                    stream=False,
                    node_limit=node_limit,
                    exclude_path=excluded_path,
                    level_limit=scope_level_limit,
                    before_context=before_context,
                    after_context=after_context,
                    max_threads=max_threads_by_scope.get(scope_uri),
                    **({"files_with_matches": True} if files_with_matches else {}),
                )
            except TypeError as exc:
                if (
                    files_with_matches
                    and "files_with_matches" in str(exc)
                    and "unexpected keyword" in str(exc)
                ):
                    raise NotImplementedError(
                        "AGFS binding does not support matching-file mode"
                    ) from exc
                raise

        b, fn, bn, tr = _scan.get(), 0, 0, hasattr(self.agfs, "tree_directory_async")
        try:
            for p, u in zip(paths, uris, strict=True) if b and tr else ():
                st, d = b.sizes.get(u) or {}, level_limit
                d = d + 1 if not single_scope and is_session_uri(u) and d is not None else d
                lim, is_f = b.files - fn + 1, not st.get("isDir", True)
                es = [st] if is_f else await self._async_agfs.tree_directory(p, True, lim, d)
                fs_e = [e.get("info", e) for e in es if isinstance(e, dict)]
                szs = [i.get("size") for i in fs_e if not i.get("isDir")]
                fn, bn = fn + len(szs), bn + sum(s for s in szs if isinstance(s, int))
                if b.expired() or None in szs or max(len(es), fn) > b.files or bn > b.bytes:
                    raise AGFSNotSupportedError
            raw_results = await asyncio.gather(
                *(_run_agfs(path, scope_uri) for path, scope_uri in zip(paths, uris, strict=True))
            )
        except (AttributeError, AGFSNotSupportedError, NotImplementedError) as _log_error:
            # Capability missing: let the outer caller fall back to the VikingFS implementation.
            logger.debug(
                "agfs grep unavailable, falling back to VikingFS implementation error_type=%s",
                type(_log_error).__name__,
            )
            raise

        # The backend applies node_limit before ACL filtering. Preserve only the
        # cap signal, never the denied matches or their count.
        limit_reached = any(
            bool(node_limit and len(res.get("matches", [])) >= node_limit) for res in raw_results
        )
        results = []
        files_scanned_set = set()
        real_ctx = self._ctx_or_default(ctx)

        # Resolve every matched file to a Viking URI first, then run one
        # ACL-aware batch authorization. ``_is_accessible`` is ACL-blind for
        # ``viking://resources`` and would leak content protected by restricted
        # inheritance, so matched URIs must go through ``_can_access_many`` the
        # same way filesystem reads and vector retrieval do.
        resolved_matches: List[tuple[str, Dict[str, Any]]] = []
        for path, res in zip(paths, raw_results, strict=True):
            for match in res.get("matches", []):
                match_file = match.get("file", "")
                if not match_file:
                    continue
                agfs_file_path = self._resolve_grep_match_agfs_path(path, match_file)
                resolved_matches.append((self._path_to_uri(agfs_file_path, ctx=ctx), match))

        access = await self._can_access_many(
            [file_uri for file_uri, _ in resolved_matches], real_ctx
        )

        seen_keys: set[tuple[str, int]] = set()
        for file_uri, match in resolved_matches:
            if not access.get(file_uri, False):
                continue

            line_no = match.get("line", match.get("line_number", 0))
            if not single_scope or files_with_matches:
                match_key = (file_uri, 0 if files_with_matches else line_no)
                if match_key in seen_keys:
                    continue
                seen_keys.add(match_key)

            if node_limit and len(results) >= node_limit:
                limit_reached = True
                break

            files_scanned_set.add(file_uri)

            mapped_match = {
                "line": line_no,
                "uri": file_uri,
                "content": match.get("content", ""),
                "size": match.get("size"),
            }
            if before_context > 0:
                mapped_match["before_context"] = match.get("before_context", [])
            if after_context > 0:
                mapped_match["after_context"] = match.get("after_context", [])
            results.append(mapped_match)

        # Prefer backend-provided scanned file count if available; otherwise fall back to
        # counting files that produced at least one match (best-effort).
        backend_counts = [res.get("files_scanned") for res in raw_results]
        if all(isinstance(c, int) and c >= 0 for c in backend_counts):
            files_scanned = (
                len(files_scanned_set) if real_ctx.actor_peer_id else sum(backend_counts)
            )
        else:
            files_scanned = len(files_scanned_set)

        if b:
            u_n = fn or min(b.files, files_scanned)
            b.files, b.bytes, b.scanned = b.files - u_n, b.bytes - bn, b.scanned + u_n
            b.completed += results
        return {
            "matches": results,
            "count": len(results),
            "match_count": len(results),
            "files_scanned": files_scanned,
            "limit_reached": limit_reached,
        }

    async def _grep_max_threads_by_scope(
        self, uris: List[str], ctx: Optional[RequestContext]
    ) -> Optional[Dict[str, int]]:
        """Estimate the parallel directory walk thread bound for each scope.

        Reuses the cached record count under each scope, so small directories
        do not pay for the full thread window and a small scope next to a large
        one is not over-allocated. Returns None when no estimate is available;
        the backend then keeps its default concurrency.
        """
        if self._get_vector_store() is None:
            return None
        try:
            counts = await asyncio.gather(*(self._get_cached_count(u, ctx) for u in uris))
        except Exception as _log_error:
            logger.info(
                "grep max_threads estimate unavailable error_type=%s",
                type(_log_error).__name__,
            )
            return None
        for scope_uri, count in zip(uris, counts, strict=True):
            # Log the estimate on every backend so the count query is observable
            # even where max_threads is not yet applied.
            logger.info(
                "grep max_threads estimate scope=%s max_threads=%d",
                safe_uri_for_log(str(scope_uri)),
                count,
            )
        return dict(zip(uris, counts, strict=True))

    async def _grep_encrypted(
        self,
        uri: str | Sequence[str],
        pattern: str,
        exclude_uri: Optional[str] = None,
        case_insensitive: bool = False,
        node_limit: Optional[int] = None,
        level_limit: int = 10,
        ctx: Optional[RequestContext] = None,
        content_transform: Optional[Callable[[str, str], str]] = None,
        allowed_uris: Optional[Set[str]] = None,
        files_with_matches: bool = False,
        before_context: int = 0,
        after_context: int = 0,
        is_dir_by_uri: Optional[Dict[str, bool]] = None,
    ) -> Dict:
        """Grep implementation for encrypted files.

        This implementation decrypts files at VikingFS layer before matching.
        Used when encryption is enabled or when agfs.grep is not available.

        Args:
            uri: Viking URI or sequence of Viking URIs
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
            is_dir_by_uri=is_dir_by_uri,
        )
        results, files_scanned = await self._grep_files_parallel(
            file_uris,
            compiled_pattern=compiled_pattern,
            node_limit=node_limit,
            ctx=ctx,
            content_transform=content_transform,
            **({"files_with_matches": True} if files_with_matches else {}),
            before_context=before_context,
            after_context=after_context,
            authorized=True,
        )

        return {
            "matches": results,
            "count": len(results),
            "match_count": len(results),
            "files_scanned": files_scanned,
        }

    async def _collect_grep_files(
        self,
        uri: str | Sequence[str],
        excluded_prefix: Optional[str],
        level_limit: int,
        ctx: Optional[RequestContext] = None,
        allowed_uris: Optional[Set[str]] = None,
        is_dir_by_uri: Optional[Dict[str, bool]] = None,
    ) -> List[str]:
        uris = [uri] if isinstance(uri, str) else list(dict.fromkeys(uri))
        file_uris: List[str] = []
        seen, b = set(), _scan.get()

        def _add_file(u: str, meta: Any = None) -> bool:
            b.sizes.__setitem__(u, meta) if b and isinstance(meta, dict) else None
            cut = bool(b and (b.cut or (u not in seen and len(file_uris) > b.files)))
            b.__setattr__("cut", True) if cut else None
            return not cut and (u in seen or not (seen.add(u) or file_uris.append(u)))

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
                    if b and (b.expired() or b.cut):
                        return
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
                    elif not _add_file(entry_uri, entry):
                        return

                if len(entries) < _GREP_LS_PAGE_SIZE:
                    break
                offset += len(entries)

        active_scopes: List[tuple[str, bool]] = []
        for scope_uri in uris:
            if excluded_prefix and (
                scope_uri == excluded_prefix or scope_uri.startswith(excluded_prefix + "/")
            ):
                logger.debug(
                    "Skipping excluded uri during grep: %s", safe_uri_for_log(str(scope_uri))
                )
                continue
            if is_dir_by_uri is not None and scope_uri in is_dir_by_uri:
                scope_is_dir = is_dir_by_uri[scope_uri]
            else:
                root_stat = await self.stat(scope_uri, ctx=ctx)
                scope_is_dir = bool(root_stat.get("isDir", False))
            active_scopes.append((scope_uri, scope_is_dir))

        if not active_scopes:
            return []

        if allowed_uris is not None:
            normalized_scopes = [
                (u if u == "viking://" else u.rstrip("/"), is_dir) for u, is_dir in active_scopes
            ]
            candidates: List[str] = []
            for candidate in sorted(allowed_uris):
                if excluded_prefix and (
                    candidate == excluded_prefix or candidate.startswith(excluded_prefix + "/")
                ):
                    continue
                for base_uri, scope_is_dir in normalized_scopes:
                    if not scope_is_dir:
                        if candidate == base_uri:
                            candidates.append(candidate)
                            break
                        continue
                    prefix = "viking://" if base_uri == "viking://" else f"{base_uri}/"
                    if not candidate.startswith(prefix) or candidate == prefix:
                        continue
                    rel_parts = [p for p in candidate[len(prefix) :].split("/") if p]
                    if (
                        rel_parts
                        and not rel_parts[-1].startswith(".")
                        and (level_limit is None or len(rel_parts) - 1 <= level_limit)
                    ):
                        candidates.append(candidate)
                        break
            if not candidates:
                return []
            access = await self._can_access_many(candidates, ctx)
            out = [u for u in candidates if access.get(u, False)]
            if b:
                b.cut = b.cut or len(out) > b.files
            return out[: b.files + 1] if b else out

        for scope_uri, scope_is_dir in active_scopes:
            if not scope_is_dir:
                _add_file(scope_uri)
            else:
                await search_recursive(scope_uri, 0)
        return list(dict.fromkeys(file_uris)) if len(active_scopes) > 1 else file_uris

    async def _grep_files_parallel(
        self,
        file_uris: List[str],
        compiled_pattern,
        node_limit: Optional[int],
        ctx: Optional[RequestContext] = None,
        content_transform: Optional[Callable[[str, str], str]] = None,
        files_with_matches: bool = False,
        before_context: int = 0,
        after_context: int = 0,
        *,
        authorized: bool = False,
    ) -> tuple[List[Dict[str, Any]], int]:
        results: List[Dict[str, Any]] = []
        files_scanned = 0
        concurrency = _pkg()._DEFAULT_GREP_FILE_CONCURRENCY
        for start in range(0, len(file_uris), concurrency):
            if (b := _scan.get()) and b.expired():
                break
            batch_uris = file_uris[start : start + concurrency]
            remaining_limit = node_limit - len(results) if node_limit else None
            batch_jobs = [
                self._grep_single_file(
                    entry_uri,
                    compiled_pattern,
                    ctx,
                    node_limit=1 if files_with_matches else remaining_limit,
                    content_transform=content_transform,
                    before_context=0 if files_with_matches else before_context,
                    after_context=0 if files_with_matches else after_context,
                    authorized=authorized,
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
        if (b := _scan.get()) and b.cut and not b.reason:
            b.reason = "max_files"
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
        *,
        authorized: bool = False,
    ) -> tuple[List[Dict[str, Any]], int]:
        try:
            content = await self._scan_read(entry_uri, self._ctx_or_default(ctx), authorized)
            if content is None:
                return [], 0
            size = len(content)
            if isinstance(content, bytes):
                content = content.decode("utf-8", errors="replace")
            if content_transform is not None:
                content = content_transform(content, entry_uri)

            matches = await self._grep_matching_lines(
                entry_uri,
                content.splitlines(),
                compiled_pattern,
                node_limit,
                before_context,
                after_context,
            )
            for match in matches:
                match["size"] = size
            b.completed.extend(matches) if (b := _scan.get()) else None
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
