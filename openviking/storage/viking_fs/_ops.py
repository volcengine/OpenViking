# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Core filesystem operations mixin for VikingFS."""

import asyncio
import fnmatch
import math
import shlex
import time
import uuid
from dataclasses import dataclass, replace
from datetime import datetime, timezone
from functools import lru_cache
from typing import Any, Dict, List, Literal, Optional, Sequence, Union

from openviking.concurrency import FILE_TASK_CONCURRENCY, bounded_map
from openviking.core.buckets import parse_bucket_uri
from openviking.core.context import ContextLevel
from openviking.core.index_metadata import extract_entry_metadata
from openviking.core.item_search import (
    bucket_uris_for_root,
    item_bucket_manifest_for_root,
    item_bucket_root,
    primary_item_id_from_root,
)
from openviking.core.namespace import (
    is_hidden_by_actor_peer_view,
    is_protected_container_root,
    may_include_hidden_actor_peers,
    uri_leaf_name,
    uri_parts,
)
from openviking.core.namespace_policy import (
    NamespaceProcessingMode,
    is_system_context_quotas_uri,
    namespace_policy_for_uri,
)
from openviking.observability.log_safety import safe_path_for_log, safe_uri_for_log, short_hash
from openviking.observability.reporting.facts import (
    emit_file_change,
    file_exists_before,
    observe_copy_targets,
    record_existing_copy_target,
    report_copied_files,
    report_indexed_descendant_moves,
)
from openviking.pyagfs.exceptions import (
    AGFSClientError,
    AGFSDirectoryNotEmptyError,
    AGFSHTTPError,
    AGFSIsADirectoryError,
)
from openviking.resource.watch_storage import is_watch_task_control_uri
from openviking.server.error_mapping import is_not_found_error, map_exception
from openviking.server.identity import AccessDecision, RequestContext, Role
from openviking.storage.abstract_overview import (
    ABSTRACT_OVERVIEW_FILENAMES,
    AbstractOverviewFormatError,
    body_for_preview,
    render_abstract_overview,
    rewrite_abstract_overview_for_transfer,
)
from openviking.storage.acl import AclAction, AclLevel, is_acl_uri
from openviking.storage.expr import And, Eq, In, PathScope, RawDSL
from openviking.storage.internal_names import is_storage_internal_name
from openviking.storage.read_result import ReadMeta, ReadResult
from openviking.storage.vector_ids import is_vector_record_id, vector_record_id
from openviking.storage.viking_fs._base import (
    LS_ALL_NODES,
    _ensure_non_empty_search_query,
    _is_directory_not_empty_error,
    logger,
)
from openviking.utils.tags import normalize_search_tags
from openviking.utils.time_utils import format_iso8601, parse_iso_datetime
from openviking_cli.exceptions import (
    ConflictError,
    InvalidArgumentError,
    NotFoundError,
    NotInitializedError,
    OpenVikingError,
    PermissionDeniedError,
    ResourceExhaustedError,
    UnimplementedError,
)
from openviking_cli.utils.uri import VikingURI


def _slice_read_text(text: str, offset: int, limit: int) -> str:
    """Slice cached full text by lines without changing the legacy semantics."""
    if offset == 0 and limit == -1:
        return text
    lines = text.splitlines(keepends=True)
    sliced = lines[offset:] if limit == -1 else lines[offset : offset + limit]
    return "".join(sliced)


def _read_cache_path(self: Any, uri: str, ctx: Optional[RequestContext]) -> str:
    """Return the canonical AGFS path used as the content-cache key."""
    return self._uri_to_path(uri, ctx=ctx)


def _invalidate_read_cache(self: Any, uri: str, ctx: Optional[RequestContext]) -> int:
    cache = getattr(self, "_read_cache", None)
    if cache is None or not cache.enabled:
        return 0
    return cache.invalidate(_read_cache_path(self, uri, ctx))


def _invalidate_read_cache_prefix(self: Any, uri: str, ctx: Optional[RequestContext]) -> int:
    cache = getattr(self, "_read_cache", None)
    if cache is None or not cache.enabled:
        return 0
    return cache.invalidate_prefix(_read_cache_path(self, uri, ctx))


def _glob_match_uri(entry_uri: str, is_dir: Optional[bool]) -> str:
    """Mark directory matches with a trailing slash.

    `glob` returns a flat list of uri strings, so the trailing slash is the only
    way a caller can tell a directory match from a file match. Matches the
    convention `normalize_dir_uri` and the tree renderer already use.
    """
    if not is_dir or entry_uri.endswith("/"):
        return entry_uri
    return f"{entry_uri}/"


_REMOTE_GLOB_OUTPUT_FIELDS = ["uri", "level", "name"]
_REMOTE_GLOB_ENTRY_FIELDS = ["size", "mode", "modTime"]
_REMOTE_GLOB_DEFAULT_LIMIT = 100000
_REMOTE_GLOB_MAX_LIMIT = 100000
_REMOTE_GLOB_POST_PROCESS_INPUT_LIMIT = 1000000
_REMOTE_GLOB_LOCAL_STAT_FIELDS = {
    "size",
    "mode",
    "modTime",
    "mtime",
    "is_dir",
}
_REMOTE_GLOB_LOCAL_COMPUTED_FIELDS = {
    "id",
    "count",
    "isLocked",
    "locked",
    "tags",
    "metadata",
}
_GLOB_SPECIAL_CHARS = set("*?[{")


def _normalize_uri_for_glob(uri: str) -> str:
    return "viking://" if uri == "viking://" else uri.rstrip("/")


def _normalize_glob_path(pattern: str) -> str:
    return "/".join(segment for segment in pattern.split("/") if segment and segment != ".")


def _uri_to_remote_path_pattern(uri: str, pattern: str) -> str:
    base_path = "/" + _normalize_uri_for_glob(uri)[len("viking://") :].strip("/")
    if base_path == "/":
        base_path = ""
    normalized_pattern = _normalize_glob_path(pattern)
    if not normalized_pattern:
        return base_path or "/"
    return f"{base_path}/{normalized_pattern}" if base_path else f"/{normalized_pattern}"


def _literal_glob_prefix(pattern: str) -> str:
    parts = []
    for segment in _normalize_glob_path(pattern).split("/"):
        if not segment or any(ch in segment for ch in _GLOB_SPECIAL_CHARS):
            break
        parts.append(segment)
    return "/".join(parts)


def _join_uri_path(uri: str, suffix: str) -> str:
    normalized_uri = _normalize_uri_for_glob(uri)
    suffix = suffix.strip("/")
    if not suffix:
        return normalized_uri
    if normalized_uri == "viking://":
        return f"viking://{suffix}"
    return f"{normalized_uri}/{suffix}"


def _rel_path_sort_key(uri: str, root_uri: str) -> List[str]:
    normalized_root = _normalize_uri_for_glob(root_uri)
    normalized_uri = uri.rstrip("/")
    if normalized_uri == normalized_root:
        rel_path = ""
    elif normalized_root == "viking://":
        rel_path = normalized_uri[len("viking://") :]
    elif normalized_uri.startswith(normalized_root + "/"):
        rel_path = normalized_uri[len(normalized_root) + 1 :]
    else:
        rel_path = normalized_uri
    return [part for part in rel_path.split("/") if part and part != "."]


def _extract_required_tags(tag_filter: Optional[Dict[str, Any]]) -> List[str]:
    if not isinstance(tag_filter, dict):
        return []
    op = tag_filter.get("op")
    if op == "must" and tag_filter.get("field") == "search_tags":
        return [str(v) for v in tag_filter.get("conds") or [] if isinstance(v, str)]
    if op == "and":
        return [t for cond in tag_filter.get("conds") or [] for t in _extract_required_tags(cond)]
    return []


def _glob_segments_match(path_parts: Sequence[str], pat_parts: Sequence[str]) -> bool:
    @lru_cache(maxsize=None)
    def _match(pi: int, qi: int) -> bool:
        if qi == len(pat_parts):
            return pi == len(path_parts)
        if pat_parts[qi] == "**":
            return _match(pi, qi + 1) or (pi < len(path_parts) and _match(pi + 1, qi))
        if pi == len(path_parts):
            return False
        return fnmatch.fnmatchcase(path_parts[pi], pat_parts[qi]) and _match(pi + 1, qi + 1)

    return _match(0, 0)


def extract_entry_tags(
    records: Sequence[Dict[str, Any]], *, is_dir: bool
) -> tuple[List[str], Optional[str]]:
    """Merge normalized search_tags for a node and capture its L2 abstract if projected."""
    levels = {0, 1} if is_dir else {2}
    found_tags: List[str] = []
    file_abstract: Optional[str] = None
    for record in sorted(records, key=lambda item: item.get("level", 99)):
        if record.get("level") not in levels:
            continue
        for tag in normalize_search_tags(record.get("search_tags"), discard_invalid=True):
            if tag not in found_tags:
                found_tags.append(tag)
        if not is_dir and file_abstract is None and "abstract" in record:
            file_abstract = str(record.get("abstract") or "").strip()
    return found_tags, file_abstract


@dataclass(frozen=True)
class _TransferEntry:
    source_uri: str
    target_uri: str
    source_path: str
    target_path: str
    is_dir: bool
    target_exists: bool = False


class _OpsMixin:
    """Core filesystem operations (read/write/mkdir/rm/mv/stat/glob/tree/ls/temp)."""

    # ========== AGFS Basic Commands ==========

    async def read(
        self,
        uri: str,
        offset: int = 0,
        size: int = -1,
        ctx: Optional[RequestContext] = None,
    ) -> bytes:
        """Read file. Accepts a Viking URI or a 32-char hex vector record id."""
        real_ctx = self._ctx_or_default(ctx)
        uri = await self.resolve_uri(uri, real_ctx)
        ctx = self.authorize_read(real_ctx, [uri])
        await self._ensure_access(uri, ctx)
        path = self._uri_to_path(uri, ctx=ctx)

        # Decryption + offset/size slicing now happen inside the ragfs encryption layer
        # (when configured); the plaintext stack reads bytes directly. Either way, pass the
        # offset/size through and let the Rust layer return the requested slice.
        try:
            result = await self._async_agfs.read(path, offset, size)
        except Exception as exc:
            if is_not_found_error(exc):
                raise NotFoundError(uri, "file") from exc
            raise
        if isinstance(result, bytes):
            raw = result
        elif result is not None and hasattr(result, "content"):
            raw = result.content
        else:
            raw = b""

        return raw

    async def write(
        self,
        uri: str,
        data: Union[bytes, str],
        ctx: Optional[RequestContext] = None,
    ) -> str:
        """Write file"""
        await self._ensure_access(uri, ctx, action=AclAction.WRITE)
        path = self._uri_to_path(uri, ctx=ctx)
        if isinstance(data, str):
            data = data.encode("utf-8")

        # Encryption (when configured) happens inside the ragfs layer keyed by account_id.
        existed = await file_exists_before(self, path)
        try:
            result = await self._async_agfs.write(path, data)
        finally:
            # The backend may fail after changing part of the file. An attempted
            # write invalidates the previously cached body either way.
            _invalidate_read_cache(self, uri, ctx)
        emit_file_change(uri, ctx, "modified" if existed else "added" if existed is False else None)
        await self._notify_post_write(uri, ctx)
        return result

    def _invalidate_strategy_caches(self, uri: str, ctx: Optional[RequestContext]) -> None:
        if is_system_context_quotas_uri(uri):
            from openviking.retrieve.context_assembler.quota_config import (
                invalidate_retrieval_quota_config,
            )

            real_ctx = self._ctx_or_default(ctx)
            invalidate_retrieval_quota_config(self, real_ctx.account_id)

    async def _notify_post_write(
        self,
        uri: str,
        ctx: Optional[RequestContext],
    ) -> None:
        """Invalidate caches whose keys depend on a committed write."""
        self._invalidate_strategy_caches(uri, ctx)

    async def mkdir(
        self,
        uri: str,
        mode: str = "755",
        exist_ok: bool = False,
        ctx: Optional[RequestContext] = None,
        lease_ref: Dict[str, Any] | None = None,
    ) -> None:
        """Create directory."""
        await self._ensure_access(uri, ctx, action=AclAction.WRITE)
        path = self._uri_to_path(uri, ctx=ctx)
        # Always ensure parent directories exist before creating this directory
        await self._ensure_parent_dirs(path, ctx=ctx, lease_ref=lease_ref)
        try:
            await self._async_agfs.mkdir(path, fs_ctx=self._pathlock_fs_ctx(ctx, lease_ref))
        except Exception as exc:
            message = str(exc).lower()
            already_exists = "exist" in message or "already" in message
            if exist_ok and already_exists:
                return
            raise

    async def rm(
        self,
        uri: str,
        recursive: bool = False,
        ctx: Optional[RequestContext] = None,
        lease_ref: Dict[str, Any] | None = None,
        auto_pathlock: bool = True,
        *,
        no_vector: bool = False,
    ) -> Dict[str, Any]:
        """Delete file/directory + recursively update vector index.

        This method is idempotent: deleting a non-existent file succeeds
        after cleaning up any orphan index records.

        Acquires a path lock, deletes VectorDB records, then FS files.
        Raises ResourceBusyError when the target is locked by an ongoing
        operation (e.g. semantic processing).

        Set ``no_vector`` only when the caller guarantees the target subtree
        has no vector/context records. This skips vector cleanup. Descendant
        ACL checks use the context index, without listing filesystem entries.
        Namespace permission checks and path locking still apply.

        When ``auto_pathlock`` is False and no outer ``lease_ref`` is supplied,
        the VikingFS-level tree/exact lease is skipped and the underlying AGFS
        delete runs with automatic pathlock disabled. Callers must guarantee the
        target is not concurrently mutated (e.g. best-effort shared upload
        cleanup that only deletes already-expired directories).

        Returns:
            Dict with 'estimated_deleted_count' indicating the number of vector
            records submitted for deletion, without waiting for index visibility.
        """
        from openviking.storage.errors import LockAcquisitionError, ResourceBusyError

        ctx = self._ctx_or_default(ctx)
        guard_ctx = replace(ctx, bypass_acl=True)
        await self._ensure_access(uri, guard_ctx, action=AclAction.MANAGE)
        await self._ensure_access(uri, ctx, action=AclAction.WRITE)
        path = self._uri_to_path(uri, ctx=ctx)
        target_uri = self._path_to_uri(path, ctx=ctx)
        await self._ensure_file_changes_allowed([target_uri], ctx, recursive=recursive)

        async def _delete_vectors() -> int:
            """Delete the target scope without enumerating filesystem entries."""
            vector_store = self._get_vector_store()
            if no_vector or vector_store is None:
                return 0
            return await vector_store.delete_uris(
                self._ctx_or_default(ctx), [target_uri], recursive=recursive
            )

        async def _finish_missing_delete() -> Dict[str, Any]:
            """Clean orphan index records for an idempotent delete."""
            _invalidate_read_cache_prefix(self, uri, ctx)
            if not no_vector:
                store = self._get_vector_store()
                if store is not None:
                    await self._remove_registered_item_bucket_files(
                        store, ctx, target_uri, recursive=recursive
                    )
            estimated_count = await _delete_vectors()
            logger.info("rm target not found, cleaned orphan index: %s", safe_uri_for_log(str(uri)))
            return {"estimated_deleted_count": estimated_count}

        # Check existence and determine lock strategy
        try:
            stat = await self._async_agfs.stat(path)
            is_dir = stat.get("isDir", False) if isinstance(stat, dict) else False
        except Exception as exc:
            if not is_not_found_error(exc):
                mapped = map_exception(exc, resource=uri)
                if mapped is not None:
                    raise mapped from exc
                raise
            if recursive:
                await self._ensure_access(target_uri, ctx, action=AclAction.MANAGE)
            return await _finish_missing_delete()

        if is_dir:
            await self._ensure_access(target_uri, ctx, action=AclAction.MANAGE)
            if not recursive:
                raise InvalidArgumentError(
                    f"Cannot remove directory without --recursive: {uri}",
                    details={"resource": uri, "expected_flag": "recursive"},
                )
            lock_method = self._async_agfs.pathlock_acquire_tree
        else:
            recursive = False
            lock_method = self._async_agfs.pathlock_acquire_exact

        # When an outer lease is supplied we always honor it. Otherwise callers
        # can opt out of the VikingFS-level lease via auto_pathlock=False, in
        # which case the AGFS delete also runs with automatic pathlock disabled.
        skip_lock = lease_ref is None and not auto_pathlock
        lease = lease_ref
        if lease is None and not skip_lock:
            try:
                lease = await lock_method(path)
            except LockAcquisitionError:
                raise ResourceBusyError(f"Resource is being processed: {uri}", uri=uri)

        try:
            if lease_ref is None and lease is not None:
                try:
                    await self._async_agfs.stat(path)
                except Exception as exc:
                    if is_not_found_error(exc):
                        return await _finish_missing_delete()
                    mapped = map_exception(exc, resource=uri)
                    if mapped is not None:
                        raise mapped from exc
                    raise

            if is_dir:
                await self._ensure_access(target_uri, ctx, action=AclAction.MANAGE)
                await self._ensure_descendant_access(target_uri, ctx, action=AclAction.MANAGE)
                store = None if no_vector else self._get_vector_store()
                if store is not None:
                    # Delete only exact registered files before revoking the
                    # root records, so a failure keeps the manifest for retry.
                    await self._remove_registered_item_bucket_files(
                        store, ctx, target_uri, recursive=recursive
                    )
            estimated_count = await _delete_vectors()
            try:
                result = await self._async_agfs.rm(
                    path,
                    recursive=recursive,
                    fs_ctx=self._pathlock_fs_ctx(ctx, lease),
                    auto_pathlock=auto_pathlock,
                )
            except AGFSDirectoryNotEmptyError:
                raise InvalidArgumentError(
                    f"Directory not empty: {uri}. Use recursive=True to delete non-empty directories."
                )
            except RuntimeError as e:
                # Fallback for older versions without typed exceptions
                if _is_directory_not_empty_error(str(e)):
                    raise InvalidArgumentError(
                        f"Directory not empty: {uri}. Use recursive=True to delete non-empty directories."
                    )
                raise
            # Add estimated_deleted_count to the result
            self._invalidate_strategy_caches(target_uri, ctx)
            emit_file_change(target_uri, ctx, "deleted", is_dir=is_dir)
            if isinstance(result, dict):
                result["estimated_deleted_count"] = estimated_count
            else:
                result = {"estimated_deleted_count": estimated_count}
            return result
        finally:
            # A failed recursive delete can still have removed part of the tree.
            if is_dir:
                _invalidate_read_cache_prefix(self, uri, ctx)
            else:
                _invalidate_read_cache(self, uri, ctx)
            if lease_ref is None and lease is not None:
                await self._async_agfs.pathlock_release(lease)

    async def remove_files(
        self,
        uri: str,
        recursive: bool = False,
        ctx: Optional[RequestContext] = None,
        lease_ref: Dict[str, Any] | None = None,
        auto_pathlock: bool = True,
    ) -> Dict[str, Any]:
        """Delete a file/directory from AGFS storage only, skipping vector-index cleanup.

        Unlike :meth:`rm`, this never touches the vector store. Use it for URIs
        that carry no vector-index records — e.g. raw temporary uploads under
        ``viking://buckets/temp`` — so cleanup avoids pointless ``delete_by_filter``
        round-trips. Despite the plural name it deletes a single URI (a file or,
        with ``recursive=True``, a directory subtree). URI safety and account
        isolation are still enforced by ``_uri_to_path``; this method performs no
        ACL checks, so callers must scope the URI themselves.

        ``auto_pathlock`` / ``lease_ref`` are forwarded to AGFS exactly like the
        underlying delete in :meth:`rm`. Callers that pass ``auto_pathlock=False``
        must guarantee the target is not concurrently mutated (best-effort
        cleanup of already-expired, uniquely-named upload directories).
        """
        path = self._uri_to_path(uri, ctx=ctx)
        try:
            return await self._async_agfs.rm(
                path,
                recursive=recursive,
                fs_ctx=self._pathlock_fs_ctx(ctx, lease_ref),
                auto_pathlock=auto_pathlock,
            )
        finally:
            if recursive:
                _invalidate_read_cache_prefix(self, uri, ctx)
            else:
                _invalidate_read_cache(self, uri, ctx)

    async def _remove_registered_item_bucket_files(
        self,
        store: Any,
        ctx: RequestContext,
        uri: str,
        *,
        recursive: bool,
    ) -> None:
        iter_fn = getattr(store, "iter_registered_bucket_uris", None)
        if iter_fn is None:
            return
        bucket_uris = list(
            dict.fromkeys(
                [bucket_uri async for bucket_uri in iter_fn(ctx, uri, recursive=recursive)]
            )
        )
        if not bucket_uris:
            return
        await bounded_map(
            bucket_uris,
            lambda bucket_uri: self.remove_item_bucket_file(bucket_uri, ctx=ctx),
            concurrency=FILE_TASK_CONCURRENCY,
        )

    async def item_bucket_file_is_registered(
        self,
        root_uri: str,
        bucket_uri: str,
        ctx: Optional[RequestContext] = None,
    ) -> bool:
        """Return whether the current Item root record still references ``bucket_uri``."""
        store = self._get_vector_store()
        get_roots = getattr(store, "get_item_roots", None) if store is not None else None
        if get_roots is None:
            return False
        real_ctx = self._ctx_or_default(ctx)
        try:
            roots = await get_roots(real_ctx, [root_uri])
        except Exception:
            return False
        root = roots.get(root_uri.rstrip("/")) or roots.get(root_uri)
        if not isinstance(root, dict):
            return False
        return bucket_uri in bucket_uris_for_root(root)

    async def write_item_bucket_file(
        self,
        uri: str,
        content: bytes,
        ctx: Optional[RequestContext] = None,
        lease_ref: Dict[str, Any] | None = None,
        auto_pathlock: bool = True,
    ) -> None:
        """Internal trusted write for a validated Item bucket file.

        Bucket files are not writable through the public filesystem API; callers
        must have already authorized the Item root and validated the exact URI.
        """
        ref = parse_bucket_uri(uri)
        if ref is None or ref.kind != "items":
            raise InvalidArgumentError(f"Not an Item bucket file URI: {uri}")
        real_ctx = self._ctx_or_default(ctx)
        path = self._uri_to_path(uri, ctx=real_ctx)
        await self._ensure_parent_dirs(path, ctx=real_ctx, lease_ref=lease_ref)
        try:
            await self._async_agfs.write(
                path,
                content,
                fs_ctx=self._pathlock_fs_ctx(real_ctx, lease_ref),
                auto_pathlock=auto_pathlock,
            )
        finally:
            _invalidate_read_cache(self, uri, real_ctx)
        await self._notify_post_write(uri, real_ctx)

    async def remove_item_bucket_file(
        self,
        uri: str,
        ctx: Optional[RequestContext] = None,
        lease_ref: Dict[str, Any] | None = None,
        *,
        ignore_missing: bool = True,
    ) -> None:
        """Internal trusted delete for one exact Item bucket file."""
        ref = parse_bucket_uri(uri)
        if ref is None or ref.kind != "items":
            raise InvalidArgumentError(f"Not an Item bucket file URI: {uri}")
        try:
            await self.remove_files(uri, recursive=False, ctx=ctx, lease_ref=lease_ref)
        except Exception as exc:
            if not (ignore_missing and is_not_found_error(exc)):
                raise

    async def cp(
        self,
        old_uri: str,
        new_uri: str,
        recursive: bool = False,
        ctx: Optional[RequestContext] = None,
        lease_ref: Dict[str, Any] | None = None,
        *,
        maintain_vectors: bool = True,
        copy_semantic_sidecars: bool = True,
    ) -> Dict[str, Any]:
        """Copy a file or directory, optionally including semantic state."""
        old_uri = self._normalize_transfer_uri(old_uri)
        new_uri = self._normalize_transfer_uri(new_uri)
        allow_shared_resources_root = self._check_shared_resources_root_copy(old_uri, new_uri, ctx)
        await self._ensure_copy_source_access(
            old_uri,
            recursive=recursive,
            ctx=ctx,
            allow_shared_resources_root=allow_shared_resources_root,
        )
        await self._ensure_destination_access(new_uri, ctx)
        copy_ctx = replace(self._ctx_or_default(ctx), bypass_acl=True)
        await self._ensure_access(new_uri, copy_ctx, action=AclAction.WRITE)
        old_scope = old_uri.rstrip("/")
        new_scope = new_uri.rstrip("/")
        if old_scope == new_scope:
            raise InvalidArgumentError("cp source and target must be different")
        if new_scope.startswith(old_scope + "/") or old_scope.startswith(new_scope + "/"):
            raise InvalidArgumentError("cp source and target subtrees must not overlap")

        old_path = self._uri_to_path(old_uri, ctx=ctx)
        new_path = self._uri_to_path(new_uri, ctx=ctx)
        self._validate_transfer_paths(old_path, new_path)
        try:
            stat = await self._async_agfs.stat(old_path)
        except Exception as exc:
            if is_not_found_error(exc):
                raise FileNotFoundError(f"cp source not found: {old_uri}") from exc
            mapped = map_exception(exc, resource=old_uri)
            if mapped is not None:
                raise mapped from exc
            raise
        is_dir = stat.get("isDir", False) if isinstance(stat, dict) else False
        if is_dir and not recursive:
            raise InvalidArgumentError(
                f"Cannot copy directory without --recursive: {old_uri}",
                details={"resource": old_uri, "expected_flag": "recursive"},
            )
        if not is_dir and new_uri.rstrip("/") != new_uri:
            raise InvalidArgumentError(
                f"cp destination for a file must include the target file name: {new_uri}"
            )

        await self._ensure_file_changes_allowed([new_uri], ctx, recursive=is_dir)
        if lease_ref is None:
            await self._ensure_transfer_parent_directory(new_path, new_uri, operation="cp")
            await self._ensure_transfer_target_type(new_path, new_uri, is_dir=is_dir)
        lock_requests = (
            self._directory_transfer_lock_requests(old_path, new_path)
            if is_dir
            else [
                {"path": old_path, "kind": "exact"},
                {"path": new_path, "kind": "exact"},
            ]
        )
        lease = await self._async_agfs.pathlock_acquire_batch(
            lock_requests,
            owner_lease_ref=lease_ref,
        )
        operation_id = uuid.uuid4().hex
        try:
            if is_dir:
                await self._ensure_descendant_access(old_uri, ctx, action=AclAction.READ)
            with observe_copy_targets() as observed_targets:
                manifest = await self._prepare_transfer_entries(
                    old_uri,
                    new_uri,
                    is_dir=is_dir,
                    move=False,
                    ctx=ctx,
                    allow_shared_resources_root=allow_shared_resources_root,
                )
            prepared_vectors = None
            if maintain_vectors:
                prepared_vectors = await self._prepare_vector_store_uris(
                    old_uri,
                    new_uri,
                    recursive=is_dir,
                    ctx=copy_ctx,
                    **self._dir_vector_transfer_kwargs(
                        manifest,
                        is_dir,
                        preserve_merged_summaries=True,
                    ),
                )
            files_created = await self._copy_agfs_entry(
                old_path,
                new_path,
                old_uri=old_uri,
                new_uri=new_uri,
                is_dir=is_dir,
                ctx=copy_ctx,
                lease_ref=lease,
                copy_semantic_sidecars=copy_semantic_sidecars,
                preserve_merged_summaries=True,
                manifest=manifest,
            )
            vector_result = None
            if prepared_vectors is not None:
                try:
                    vector_result = await self._copy_vector_store_uris(
                        prepared_vectors,
                        ctx=copy_ctx,
                    )
                except Exception as exc:
                    logger.info(
                        "Copy vector update failed; leaving target as-is %s error_type=%s",
                        safe_uri_for_log(str(new_uri)),
                        type(exc).__name__,
                    )
                    raise
            result: Dict[str, Any] = {
                "operation_id": operation_id,
                "operation": "copy",
                "from": old_uri,
                "to": new_uri,
                "recursive": is_dir,
                "phase": "completed",
                "files_created": files_created,
            }
            if manifest and manifest[0].is_dir and manifest[0].target_exists:
                result["_merged_target_uri"] = manifest[0].target_uri.rstrip("/")
            if vector_result is not None:
                result["vectors"] = {
                    "scanned": vector_result.scanned,
                    "written": vector_result.written,
                    "deleted": vector_result.deleted,
                    "restored": vector_result.restored,
                    "batches": vector_result.batches,
                }
            self._invalidate_strategy_caches(new_uri, ctx)
            report_copied_files(
                manifest, observed_targets, ctx, copy_semantic_sidecars=copy_semantic_sidecars
            )
            logger.debug(
                "Filesystem transfer completed: operation_id=%s operation=copy object_type=%s recursive=%s result=success",
                short_hash(str(operation_id)),
                type("directory" if is_dir else "file").__name__,
                safe_path_for_log(str(is_dir)),
            )
            return result
        finally:
            # Copy may fail after creating/overwriting part of the target.
            if is_dir:
                _invalidate_read_cache_prefix(self, new_uri, ctx)
            else:
                _invalidate_read_cache(self, new_uri, ctx)
            await self._async_agfs.pathlock_release(lease)

    async def _ensure_transfer_target_type(self, path: str, uri: str, *, is_dir: bool) -> bool:
        """Allow overwrite/merge, but never replace a file with a directory or vice versa.

        Returns True when the target path already exists, False when absent.
        """
        try:
            stat = await self._async_agfs.stat(path)
        except Exception as exc:
            if is_not_found_error(exc):
                return False
            mapped = map_exception(exc, resource=uri)
            if mapped is not None:
                raise mapped from exc
            raise
        if bool(stat.get("isDir", False)) != is_dir:
            raise InvalidArgumentError(f"transfer source and target types differ: {uri}")
        record_existing_copy_target(uri)
        return True

    @staticmethod
    def _dir_vector_transfer_kwargs(
        manifest: tuple[_TransferEntry, ...],
        is_dir: bool,
        *,
        preserve_merged_summaries: bool = False,
    ) -> Dict[str, Any]:
        if not is_dir:
            return {}
        vector_entries = [
            e
            for e in manifest
            if e.is_dir or e.source_path.rsplit("/", 1)[-1] not in ABSTRACT_OVERVIEW_FILENAMES
        ]
        kwargs: Dict[str, Any] = {
            "source_uris": [e.source_uri for e in vector_entries],
            "source_expected_levels": {
                e.source_uri: {0, 1} if e.is_dir else {2} for e in vector_entries
            },
            "target_exists": manifest[0].target_exists if manifest else True,
        }
        merged_target_uris = (
            [e.target_uri.rstrip("/") for e in manifest if e.is_dir and e.target_exists]
            if preserve_merged_summaries
            else []
        )
        if merged_target_uris:
            kwargs["preserve_target_summary_uris"] = merged_target_uris
        return kwargs

    async def _prepare_transfer_entries(
        self,
        old_uri: str,
        new_uri: str,
        *,
        is_dir: bool,
        move: bool,
        ctx: Optional[RequestContext],
        allow_shared_resources_root: bool = False,
    ) -> tuple[_TransferEntry, ...]:
        """Validate all affected entries under the lease before the first content write."""
        entries: List[_TransferEntry] = []
        real_ctx = self._ctx_or_default(ctx)
        # Keep per-path namespace checks inline (no I/O) and batch any move ACL lookups once.
        namespace_ctx = replace(real_ctx, bypass_acl=True)
        acl_uris: Dict[AclAction, List[str]] = (
            {AclAction.MANAGE: [], AclAction.READ: [], AclAction.WRITE: []}
            if move and not real_ctx.bypass_acl
            else {}
        )

        async def visit(
            source: str,
            target: str,
            directory: bool,
            *,
            is_root: bool,
            target_known_type: Optional[bool],
        ) -> None:
            source_path = self._uri_to_path(source, ctx=ctx)
            if is_root:
                stat = await self._async_agfs.stat(source_path)
                if bool(stat.get("isDir", False)) != directory:
                    raise InvalidArgumentError(f"transfer source type changed: {source}")
            if move and (directory or source != old_uri):
                await self._ensure_access(source, namespace_ctx, action=AclAction.MANAGE)
                if acl_uris:
                    acl_uris[AclAction.MANAGE].append(source)
            if not move or source != old_uri:
                await self._ensure_copy_source_access(
                    source,
                    recursive=directory,
                    ctx=namespace_ctx,
                    allow_shared_resources_root=allow_shared_resources_root,
                )
                if acl_uris:
                    acl_uris[AclAction.READ].append(source)
            await self._ensure_access(target, namespace_ctx, action=AclAction.WRITE)
            if acl_uris:
                acl_uris[AclAction.WRITE].append(target)
            target_path = self._uri_to_path(target, ctx=ctx)
            if is_root:
                target_exists = await self._ensure_transfer_target_type(
                    target_path, target, is_dir=directory
                )
            elif target_known_type is None:
                target_exists = False
            else:
                if target_known_type != directory:
                    raise InvalidArgumentError(f"transfer source and target types differ: {target}")
                record_existing_copy_target(target)
                target_exists = True
            entries.append(
                _TransferEntry(source, target, source_path, target_path, directory, target_exists)
            )
            if directory:
                existing_target_children: Dict[str, bool] = {}
                if target_exists:
                    try:
                        existing_target_children = {
                            name: bool(c.get("isDir", False))
                            for c in await self._async_agfs.ls(target_path)
                            if (name := c.get("name", "")) and name not in (".", "..")
                        }
                    except Exception as exc:
                        if not is_not_found_error(exc):
                            raise
                # Match the copy traversal exactly; user content can use names
                # that the namespace listing API hides, such as tasks/_system.
                for entry in await self._async_agfs.ls(source_path):
                    name = entry.get("name", "")
                    if not name or name in (".", ".."):
                        continue
                    child_source = f"{source.rstrip('/')}/{name}"
                    # Watch control state is shared-root internal state; storage
                    # metadata must never be copied. Direct copies remain guarded.
                    if not move and (
                        is_watch_task_control_uri(child_source) or is_storage_internal_name(name)
                    ):
                        continue
                    await visit(
                        child_source,
                        f"{target.rstrip('/')}/{name}",
                        bool(entry.get("isDir", False)),
                        is_root=False,
                        target_known_type=existing_target_children.get(name),
                    )

        await visit(old_uri, new_uri, is_dir, is_root=True, target_known_type=None)
        for action, uris in acl_uris.items():
            if uris:
                await self._ensure_access_many(uris, real_ctx, action=action)
        return tuple(entries)

    def _check_shared_resources_root_copy(
        self,
        old_uri: str,
        new_uri: str,
        ctx: Optional[RequestContext],
    ) -> bool:
        """Allow non-ROOT cp of the shared resources root into own user resources."""
        real_ctx = self._ctx_or_default(ctx)
        if real_ctx.role == Role.ROOT or uri_parts(old_uri) != ["resources"]:
            return False
        if self._safe_uri_parts(new_uri)[:3] == ["user", real_ctx.user.user_id, "resources"]:
            return True
        allowed_target = f"viking://user/{real_ctx.user.user_id}/resources/"
        raise PermissionDeniedError(
            "Copying the viking://resources/ container root requires target under "
            f"{allowed_target}",
            resource=old_uri,
        )

    async def _ensure_copy_source_access(
        self,
        uri: str,
        *,
        recursive: bool,
        ctx: Optional[RequestContext],
        allow_shared_resources_root: bool = False,
    ) -> None:
        """Require a copy source to stay inside the caller's visible data view."""
        await self._ensure_access(uri, ctx)
        real_ctx = self._ctx_or_default(ctx)
        canonical_uri = uri
        canonical_parts = uri_parts(canonical_uri)
        if is_watch_task_control_uri(canonical_uri):
            raise PermissionDeniedError(
                "Copying watch-task control state is not allowed",
                resource=canonical_uri,
            )
        if recursive and (
            is_hidden_by_actor_peer_view(canonical_uri, real_ctx)
            or may_include_hidden_actor_peers(canonical_uri, real_ctx)
        ):
            raise PermissionDeniedError(
                "Copy source may include hidden peer data",
                resource=canonical_uri,
            )
        if (
            real_ctx.role != Role.ROOT
            and is_protected_container_root(canonical_parts)
            and not (allow_shared_resources_root and canonical_parts == ["resources"])
        ):
            raise PermissionDeniedError(
                "Copying a namespace container root requires root access",
                resource=canonical_uri,
            )

    async def _ensure_transfer_parent_directory(
        self, path: str, uri: str, *, operation: str
    ) -> None:
        parent_path = self._transfer_parent_path(path)
        try:
            parent_stat = await self._async_agfs.stat(parent_path)
        except Exception as exc:
            if is_not_found_error(exc):
                parent_uri = VikingURI(uri).parent
                raise NotFoundError(
                    parent_uri.uri if parent_uri is not None else "",
                    "directory",
                ) from exc
            mapped = map_exception(exc, resource=uri)
            if mapped is not None:
                raise mapped from exc
            raise
        if not isinstance(parent_stat, dict) or not parent_stat.get("isDir", False):
            raise InvalidArgumentError(f"{operation} target parent is not a directory: {uri}")

    @classmethod
    def _normalize_transfer_uri(cls, uri: str) -> str:
        """Use the same path segments for permissions, filesystem I/O and vector URIs."""
        # VikingFS supplies this validator through _AccessMixin.
        parts = cls._safe_uri_parts(uri)  # type: ignore[attr-defined]
        normalized = "viking://" + "/".join(parts)
        return normalized + "/" if parts and uri.endswith("/") else normalized

    @staticmethod
    def _validate_transfer_paths(old_path: str, new_path: str) -> None:
        """Reject aliases for the same or overlapping physical transfer scope."""
        source, target = old_path.rstrip("/"), new_path.rstrip("/")
        if source == target or target.startswith(source + "/") or source.startswith(target + "/"):
            raise InvalidArgumentError("transfer source and target paths must not overlap")

    @staticmethod
    def _transfer_parent_path(path: str) -> str:
        return path.rstrip("/").rsplit("/", 1)[0] or "/"

    @classmethod
    def _directory_transfer_lock_requests(
        cls, old_path: str, new_path: str
    ) -> List[Dict[str, str]]:
        """Cover both transfer subtrees without blocking unrelated siblings."""
        return [
            {"path": old_path, "kind": "tree"},
            {"path": new_path, "kind": "tree"},
        ]

    async def _copy_agfs_entry(
        self,
        old_path: str,
        new_path: str,
        *,
        old_uri: str,
        new_uri: str,
        is_dir: bool,
        ctx: Optional[RequestContext],
        lease_ref: Dict[str, Any],
        copy_semantic_sidecars: bool = True,
        preserve_merged_summaries: bool = False,
        manifest: tuple[_TransferEntry, ...],
    ) -> int:
        if is_dir:
            return await self._copy_directory_under_tree_locks(
                old_path,
                new_path,
                old_uri=old_uri,
                new_uri=new_uri,
                ctx=ctx,
                lease_ref=lease_ref,
                copy_semantic_sidecars=copy_semantic_sidecars,
                preserve_merged_summaries=preserve_merged_summaries,
                manifest=manifest,
            )

        await self._async_agfs.cp(
            old_path,
            new_path,
            recursive=False,
            fs_ctx=self._pathlock_fs_ctx(ctx, lease_ref),
        )
        return 1

    async def _cleanup_transfer_target(
        self,
        path: str,
        *,
        is_dir: bool,
        ctx: Optional[RequestContext],
        lease_ref: Dict[str, Any],
    ) -> None:
        await self._async_agfs.rm(
            path,
            recursive=is_dir,
            fs_ctx=self._pathlock_fs_ctx(ctx, lease_ref),
        )

    async def _cleanup_new_transfer_targets(
        self,
        *,
        new_path: str,
        manifest: tuple[_TransferEntry, ...],
        ctx: Optional[RequestContext],
        lease_ref: Dict[str, Any] | None,
        operation: str,
    ) -> None:
        """Remove only entries created by this transfer, preserving existing targets."""
        existing_dirs = {e.target_path for e in manifest if e.is_dir and e.target_exists}
        for entry in manifest:
            if entry.target_exists:
                continue
            if (
                entry.target_path != new_path
                and self._transfer_parent_path(entry.target_path) not in existing_dirs
            ):
                continue
            try:
                await self._cleanup_transfer_target(
                    entry.target_path, is_dir=entry.is_dir, ctx=ctx, lease_ref=lease_ref
                )
            except Exception as cleanup_error:
                logger.info(
                    "Failed to clean %s target %s error_type=%s",
                    operation,
                    safe_uri_for_log(str(entry.target_uri)),
                    type(cleanup_error).__name__,
                )

    async def _validate_item_bucket_move(self, prepared: Any, ctx: RequestContext) -> None:
        """Reject Item moves that would break bucket scope or overwrite a registered Item."""
        from openviking.storage.vector_migration import rewrite_transfer_uri

        source_records = getattr(prepared, "source_records", None)
        source_uri = getattr(prepared, "source_uri", None)
        target_uri = getattr(prepared, "target_uri", None)
        if not source_records or not isinstance(source_uri, str) or not isinstance(target_uri, str):
            return
        affected = set(getattr(prepared, "affected_target_ids", ()) or ())
        target_items: Dict[str, tuple[str, list[str]]] = {}
        for row in source_records:
            if row.get("level") != 0:
                continue
            root = row.get("uri")
            if not isinstance(root, str):
                continue
            manifest = item_bucket_manifest_for_root(row)
            item_uuid = (
                manifest[0] if manifest is not None else primary_item_id_from_root(row)
            )
            bucket_uris = manifest[2] if manifest is not None else []
            original_uri = manifest[3] if manifest is not None else None
            target = rewrite_transfer_uri(root, source_uri, target_uri)
            target_id = vector_record_id(ctx.account_id, target, 0)
            if bucket_uris or original_uri is not None or target_id in affected:
                target_items[target] = (item_uuid or "", bucket_uris)
            if not bucket_uris and original_uri is None:
                continue
            expected_root = item_bucket_root(target, item_uuid) if item_uuid else None
            if expected_root is None:
                raise InvalidArgumentError(
                    "An Item with a registered original must move to a resource directory"
                )
            for uri in bucket_uris:
                ref = parse_bucket_uri(uri)
                if (
                    ref is None
                    or ref.kind != "items"
                    or ref.bucket_id != item_uuid
                    or ref.bucket_root != expected_root
                ):
                    raise InvalidArgumentError(
                        "Cannot move an Item with a registered original across shared/private "
                        "or owner scopes"
                    )
            if original_uri is not None:
                ref = parse_bucket_uri(original_uri) if isinstance(original_uri, str) else None
                if (
                    ref is None
                    or ref.kind != "items"
                    or ref.bucket_id != item_uuid
                    or ref.bucket_root != expected_root
                    or original_uri not in bucket_uris
                ):
                    raise InvalidArgumentError(
                        "Cannot move an Item with an invalid original bucket reference"
                    )
        if not target_items:
            return
        storage = self._get_vector_store()
        if storage is None:
            return
        try:
            targets = await storage.get_item_roots(ctx, list(target_items))
        except UnimplementedError:
            return
        for target, (_, source_bucket_uris) in target_items.items():
            row = targets.get(target) or {}
            ids = row.get("item_uuids") or []
            if not ids:
                continue
            if vector_record_id(ctx.account_id, target, 0) not in affected:
                continue
            target_bucket_uris = bucket_uris_for_root(row)
            if source_bucket_uris or target_bucket_uris:
                raise ConflictError(
                    f"Cannot overwrite destination Item {target}. To replace it, first run "
                    f"`ov rm -r {shlex.quote(target)} --wait`, then retry the move."
                )

    async def _reject_non_transfer_item_bucket_move(self, uri: str, ctx: RequestContext) -> None:
        """Reject non-transfer moves of Items that carry registered bucket files."""
        storage = self._get_vector_store()
        iter_fn = getattr(storage, "iter_registered_bucket_uris", None) if storage else None
        if iter_fn is None:
            return
        try:
            async for _ in iter_fn(ctx, uri, recursive=True):
                raise InvalidArgumentError(
                    "An Item with a registered original requires a transfer move "
                    "between indexed namespaces"
                )
        except UnimplementedError:
            return

    async def mv(
        self,
        old_uri: str,
        new_uri: str,
        ctx: Optional[RequestContext] = None,
        lease_ref: Dict[str, Any] | None = None,
        *,
        vector_mode: Literal["transfer", "delete_source", "none"] = "transfer",
        copy_semantic_sidecars: bool = True,
        restore_acl: Dict[str, Dict[str, Any]] | None = None,
    ) -> Dict[str, Any]:
        """Move file/directory while extending an optional outer pathlock lease.

        Implemented as cp + rm to avoid lock files being carried by FS mv.
        On VectorDB update failure, keep the source and remove only newly created targets.
        """

        old_uri = self._normalize_transfer_uri(old_uri)
        new_uri = self._normalize_transfer_uri(new_uri)
        ctx = self._ctx_or_default(ctx)
        guard_ctx = replace(ctx, bypass_acl=True)
        await self._ensure_access(old_uri, guard_ctx, action=AclAction.MANAGE)
        await self._ensure_access(old_uri, ctx, action=AclAction.WRITE)
        await self._ensure_access(new_uri, ctx, action=AclAction.WRITE)
        old_scope = old_uri.rstrip("/")
        new_scope = new_uri.rstrip("/")
        if old_scope == new_scope:
            raise InvalidArgumentError("mv source and target must be different")
        if new_scope.startswith(old_scope + "/") or old_scope.startswith(new_scope + "/"):
            raise InvalidArgumentError("mv source and target subtrees must not overlap")
        old_path = self._uri_to_path(old_uri, ctx=ctx)
        new_path = self._uri_to_path(new_uri, ctx=ctx)
        self._validate_transfer_paths(old_path, new_path)

        # Verify source exists and determine type before locking.
        try:
            stat = await self._async_agfs.stat(old_path)
            is_dir = stat.get("isDir", False) if isinstance(stat, dict) else False
        except Exception as exc:
            if not is_not_found_error(exc):
                mapped = map_exception(exc, resource=old_uri)
                if mapped is not None:
                    raise mapped from exc
                raise
            raise FileNotFoundError(f"mv source not found: {old_uri}") from exc

        if is_dir:
            await self._ensure_access(old_uri, ctx, action=AclAction.MANAGE)
        await self._ensure_file_changes_allowed([old_uri, new_uri], ctx, recursive=is_dir)
        if not is_dir and new_uri.rstrip("/") != new_uri:
            raise InvalidArgumentError(
                f"mv destination for a file must include the target file name: {new_uri}",
                details={"from_uri": old_uri, "to_uri": new_uri},
            )
        if lease_ref is None:
            await self._ensure_transfer_parent_directory(new_path, new_uri, operation="mv")
            await self._ensure_transfer_target_type(new_path, new_uri, is_dir=is_dir)

        if is_dir:
            lease = await self._async_agfs.pathlock_acquire_batch(
                self._directory_transfer_lock_requests(old_path, new_path),
                owner_lease_ref=lease_ref,
            )
        else:
            lease = await self._async_agfs.pathlock_acquire_batch(
                [
                    {"path": old_path, "kind": "exact"},
                    {"path": new_path, "kind": "exact"},
                ],
                owner_lease_ref=lease_ref,
            )

        operation_id = uuid.uuid4().hex
        try:
            manifest = await self._prepare_transfer_entries(
                old_uri, new_uri, is_dir=is_dir, move=True, ctx=ctx
            )
            uris_to_move = [entry.source_uri for entry in manifest]
            prepared_vectors = None
            if vector_mode == "transfer":
                prepared_vectors = await self._prepare_vector_store_uris(
                    old_uri,
                    new_uri,
                    recursive=is_dir,
                    ctx=ctx,
                    **self._dir_vector_transfer_kwargs(manifest, is_dir),
                )
                if is_dir and prepared_vectors is not None:
                    await self._validate_item_bucket_move(prepared_vectors, ctx)
            elif is_dir:
                await self._reject_non_transfer_item_bucket_move(old_uri, ctx)

            # Check if it's temp directory (files already encrypted)
            is_temp = old_uri.startswith("viking://temp/")

            # Copy source to destination. Source must stay intact until vector updates succeed.
            try:
                files_created = (
                    await self._copy_for_mv(
                        old_uri=old_uri,
                        new_uri=new_uri,
                        old_path=old_path,
                        new_path=new_path,
                        is_dir=is_dir,
                        is_temp=is_temp,
                        ctx=ctx,
                        lease_ref=lease,
                        copy_semantic_sidecars=copy_semantic_sidecars,
                        manifest=manifest,
                    )
                    or 0
                )
            except Exception as transfer_error:
                if is_not_found_error(transfer_error):
                    try:
                        await self._delete_from_vector_store(uris_to_move, ctx=ctx)
                    except Exception as _log_error:
                        logger.info(
                            "Failed to clean orphan move vectors for %s error_type=%s",
                            safe_uri_for_log(str(old_uri)),
                            type(_log_error).__name__,
                        )
                    else:
                        logger.info(
                            "mv source not found, cleaned orphan index: %s",
                            safe_uri_for_log(str(old_uri)),
                        )
                raise

            # Update or remove source VectorDB records before deleting the source.
            try:
                vector_result = None
                if vector_mode == "transfer":
                    if prepared_vectors is not None:
                        vector_result = await self._update_vector_store_uris(
                            prepared_vectors,
                            ctx=ctx,
                            **({"restore_acl": restore_acl} if restore_acl is not None else {}),
                        )
                elif vector_mode == "delete_source":
                    await self._delete_from_vector_store(
                        [old_uri] if is_dir else uris_to_move,
                        ctx=ctx,
                        recursive=is_dir,
                    )
                elif vector_mode != "none":
                    raise ValueError(f"unsupported move vector mode: {vector_mode}")
            except Exception:
                await self._cleanup_new_transfer_targets(
                    new_path=new_path,
                    manifest=manifest,
                    ctx=ctx,
                    lease_ref=lease,
                    operation="move",
                )
                raise

            # Old mv semantics: source deletion is the last step, with no copy-back on failure.
            await self._async_agfs.rm(
                old_path, recursive=is_dir, fs_ctx=self._pathlock_fs_ctx(ctx, lease)
            )
            result: Dict[str, Any] = {
                "operation_id": operation_id,
                "operation": "move",
                "from": old_uri,
                "to": new_uri,
                "recursive": is_dir,
                "phase": "completed",
                "files_created": files_created,
                "files_deleted": files_created,
            }
            if vector_result is not None:
                result["source_acl"] = vector_result.source_acl
                result["vectors"] = {
                    "scanned": vector_result.scanned,
                    "written": vector_result.written,
                    "deleted": vector_result.deleted,
                    "restored": vector_result.restored,
                    "batches": vector_result.batches,
                }
            logger.debug(
                "Filesystem transfer completed: operation_id=%s operation=move object_type=%s recursive=%s result=success",
                short_hash(str(operation_id)),
                type("directory" if is_dir else "file").__name__,
                safe_path_for_log(str(is_dir)),
            )
            self._invalidate_strategy_caches(old_uri, ctx)
            self._invalidate_strategy_caches(new_uri, ctx)
            emit_file_change(
                new_uri, ctx, "modified", old_uri=old_uri, is_dir=is_dir, operation="move"
            )
            if is_dir and vector_result is not None:
                report_indexed_descendant_moves(manifest, old_uri, ctx)
            return result
        finally:
            # Move may fail after changing either side; invalidate both scopes.
            if is_dir:
                _invalidate_read_cache_prefix(self, old_uri, ctx)
                _invalidate_read_cache_prefix(self, new_uri, ctx)
            else:
                _invalidate_read_cache(self, old_uri, ctx)
                _invalidate_read_cache(self, new_uri, ctx)
            await self._async_agfs.pathlock_release(lease)

    async def _copy_for_mv(
        self,
        old_uri: str,
        new_uri: str,
        old_path: str,
        new_path: str,
        is_dir: bool,
        is_temp: bool,
        ctx: Optional[RequestContext] = None,
        lease_ref: Dict[str, Any] | None = None,
        copy_semantic_sidecars: bool = True,
        *,
        manifest: tuple[_TransferEntry, ...],
    ) -> int:
        """Copy source to destination for mv without deleting source."""
        del is_temp
        if lease_ref is None:
            raise ValueError("mv copy requires a pathlock lease")
        return await self._copy_agfs_entry(
            old_path,
            new_path,
            old_uri=old_uri,
            new_uri=new_uri,
            is_dir=is_dir,
            ctx=ctx,
            lease_ref=lease_ref,
            copy_semantic_sidecars=copy_semantic_sidecars,
            manifest=manifest,
        )

    async def _copy_directory_under_tree_locks(
        self,
        old_path: str,
        new_path: str,
        old_uri: str,
        new_uri: str,
        ctx: Optional[RequestContext],
        lease_ref: Dict[str, Any] | None,
        transfer_source_uri: str | None = None,
        transfer_target_uri: str | None = None,
        copy_semantic_sidecars: bool = True,
        preserve_merged_summaries: bool = False,
        *,
        manifest: tuple[_TransferEntry, ...],
    ) -> int:
        """Copy a directory under the operation's source and target Tree leases.

        Args:
            old_path: Source backend directory path.
            new_path: Destination backend directory path.
            ctx: Request context used for filesystem operations.
            lease_ref: Batch lease covering the source and destination subtrees.

        Returns:
            Number of created directories and files.
        """
        if lease_ref is None:
            raise ValueError("directory copy requires a pathlock lease")
        transfer_source_uri = transfer_source_uri or old_uri
        transfer_target_uri = transfer_target_uri or new_uri
        fs_ctx = self._pathlock_fs_ctx(ctx, lease_ref)
        file_jobs: List[_TransferEntry] = []
        copied_directories = 0

        for entry in manifest:
            name = entry.source_path.rsplit("/", 1)[-1]
            if not entry.is_dir:
                if (
                    preserve_merged_summaries
                    and name in ABSTRACT_OVERVIEW_FILENAMES
                    and entry.target_exists
                ):
                    continue
                if copy_semantic_sidecars or name not in ABSTRACT_OVERVIEW_FILENAMES:
                    file_jobs.append(entry)
                continue
            if not entry.target_exists:
                try:
                    await self._async_agfs.mkdir(entry.target_path, fs_ctx=fs_ctx)
                except Exception as exc:
                    message = str(exc).lower()
                    if "exist" not in message and "already" not in message:
                        raise
            copied_directories += 1

        async def copy_file(entry: _TransferEntry) -> int:
            name = entry.source_path.rsplit("/", 1)[-1]
            worker_fs_ctx = self._pathlock_fs_ctx(ctx, lease_ref)
            if name in ABSTRACT_OVERVIEW_FILENAMES:
                raw = await self._async_agfs.cat(entry.source_path, fs_ctx=worker_fs_ctx)
                level = ContextLevel.ABSTRACT if name == ".abstract.md" else ContextLevel.OVERVIEW
                rewritten = rewrite_abstract_overview_for_transfer(
                    raw,
                    level=level,
                    source_dir_uri=entry.source_uri.rsplit("/", 1)[0],
                    target_dir_uri=entry.target_uri.rsplit("/", 1)[0],
                    source_scope_uri=transfer_source_uri,
                    target_scope_uri=transfer_target_uri,
                )
                await self._async_agfs.write(
                    entry.target_path,
                    rewritten.encode("utf-8"),
                    fs_ctx=worker_fs_ctx,
                )
            else:
                await self._async_agfs._copy_file(
                    entry.source_path,
                    entry.target_path,
                    fs_ctx=worker_fs_ctx,
                )
            return 1

        copied_files = await bounded_map(
            file_jobs,
            copy_file,
            concurrency=FILE_TASK_CONCURRENCY,
        )
        return copied_directories + sum(copied_files)

    async def _copy_dir_through_vikingfs(
        self,
        old_uri: str,
        new_uri: str,
        ctx: Optional[RequestContext] = None,
        lease_ref: Dict[str, Any] | None = None,
    ) -> None:
        """Recursively copy a directory through VikingFS read/write hooks."""
        await self.mkdir(new_uri, exist_ok=True, ctx=ctx, lease_ref=lease_ref)

        entries = await self.ls(old_uri, show_all_hidden=True, node_limit=LS_ALL_NODES, ctx=ctx)
        for entry in entries:
            name = entry.get("name", "")
            if not name or name in (".", ".."):
                continue
            old_child_uri = f"{old_uri.rstrip('/')}/{name}"
            new_child_uri = f"{new_uri.rstrip('/')}/{name}"
            if entry.get("isDir"):
                await self._copy_dir_through_vikingfs(
                    old_child_uri,
                    new_child_uri,
                    ctx=ctx,
                    lease_ref=lease_ref,
                )
            else:
                await self._copy_file_through_vikingfs(
                    old_child_uri,
                    new_child_uri,
                    ctx=ctx,
                    lease_ref=lease_ref,
                )

    async def _copy_file_through_vikingfs(
        self,
        from_uri: str,
        to_uri: str,
        ctx: Optional[RequestContext] = None,
        lease_ref: Dict[str, Any] | None = None,
    ) -> None:
        """Copy one file through VikingFS read/write hooks without deleting source."""
        content_bytes = await self.read_file_bytes(from_uri, ctx=ctx)
        if lease_ref is None:
            await self.write_file_bytes(to_uri, content_bytes, ctx=ctx)
            return

        child_path = self._uri_to_path(to_uri, ctx=ctx)
        child_lease = await self._async_agfs.pathlock_acquire_exact(
            child_path,
            owner_lease_ref=lease_ref,
        )
        try:
            await self.write_file_bytes(to_uri, content_bytes, ctx=ctx, lease_ref=child_lease)
        finally:
            await self._async_agfs.pathlock_release(child_lease)

    async def resolve_uri(self, uri_or_id: str, ctx: RequestContext) -> str:
        """If ``uri_or_id`` is a 32-char hex vector record id, look it up in the
        vector store and return the corresponding URI. Otherwise return it as-is.
        Account scoping is enforced by the vector store's get() post-filter.
        """
        if not is_vector_record_id(uri_or_id):
            return uri_or_id
        missing_reason = "The data may not have been indexed yet or may have been deleted"
        vector_store = self._get_vector_store()
        if vector_store is None:
            raise NotFoundError(uri_or_id, "file", reason=missing_reason)
        records = await vector_store.get([uri_or_id], ctx=ctx)
        if not records:
            raise NotFoundError(uri_or_id, "file", reason=missing_reason)
        resolved = records[0].get("uri")
        if not resolved or not isinstance(resolved, str):
            raise NotFoundError(uri_or_id, "file", reason=missing_reason)
        return resolved

    async def stat_raw(
        self,
        uri: str,
        ctx: Optional[RequestContext] = None,
        *,
        refresh: bool = False,
    ) -> Dict[str, Any]:
        """Read physical AGFS metadata without resource ACL, vector count, or lock lookups.

        Mirrors :meth:`exists`: enforces URI path safety and namespace isolation
        (user, actor-peer, upload, internal, and delegated GLOBAL scope), then
        reads AGFS metadata directly. Does not resolve 32-char vector record IDs
        or query the vector store or pathlock backend.
        ``refresh`` bypasses metadata caches and requests fresh backend metadata.
        """
        real_ctx = self._ctx_or_default(ctx)
        if real_ctx.role == Role.GLOBAL:
            real_ctx = self.authorize_read(real_ctx, [uri])
        self._safe_uri_parts(uri)
        if (
            not self._is_accessible(uri, real_ctx)
            and self._access_decision(uri, real_ctx) is not AccessDecision.CONTAINER
        ):
            raise PermissionDeniedError(
                "GLOBAL_ACCESS_DENIED"
                if real_ctx.data_access is not None and self._safe_uri_parts(uri)[:1] == ["user"]
                else f"Access denied for {uri}: read permission required",
                resource=uri,
            )
        path = self._uri_to_path(uri, ctx=real_ctx)
        try:
            result = await self._async_agfs.stat(path, refresh=refresh)
        except Exception as exc:
            if is_not_found_error(exc):
                raise NotFoundError(uri, "file") from exc
            raise
        if (
            real_ctx.data_access is not None
            and self._access_decision(uri, real_ctx) is AccessDecision.CONTAINER
            and not result.get("isDir", False)
        ):
            raise PermissionDeniedError(
                "GLOBAL_ACCESS_DENIED: only directories are traversable", resource=uri
            )
        if isinstance(result, dict):
            result["uri"] = uri
        return result

    async def stat(
        self,
        uri: str,
        ctx: Optional[RequestContext] = None,
        *,
        extra_fields: Optional[Sequence[str]] = None,
        refresh: bool = False,
    ) -> Dict[str, Any]:
        """File/directory status with authorization and optional extra fields.

        Args:
            uri: Viking URI, or a 32-char hex vector record id (resolves to URI via vector store).
            ctx: Request context.
            extra_fields: Optional extra fields to include: ``"id"``, ``"count"``, ``"locked"``.
                Vector-backed fields (``"id"``, ``"count"``) are omitted for FILE_ONLY namespaces.
        """
        real_ctx = self._ctx_or_default(ctx)
        uri = await self.resolve_uri(uri, real_ctx)
        ctx = self.authorize_read(real_ctx, [uri])
        real_ctx = ctx
        permission = await self._ensure_traversable(uri, ctx)
        path = self._uri_to_path(uri, ctx=ctx)
        try:
            result = await self._async_agfs.stat(path, refresh=refresh)
        except Exception as exc:
            if is_not_found_error(exc):
                raise NotFoundError(uri, "file") from exc
            raise
        if (
            ctx.data_access is not None
            and self._access_decision(uri, ctx) is AccessDecision.CONTAINER
            and not result.get("isDir", False)
        ):
            raise PermissionDeniedError(
                "GLOBAL_ACCESS_DENIED: only directories are traversable", resource=uri
            )
        if isinstance(result, dict):
            result["uri"] = uri
            result["access"] = permission.value if permission is not None else "container"
            if extra_fields:
                fields = set(extra_fields)
                is_file_only = (
                    namespace_policy_for_uri(uri).processing_mode
                    is NamespaceProcessingMode.FILE_ONLY
                )
                if "locked" in fields:
                    result["isLocked"] = await self._is_path_locked_async(path)
                if "id" in fields and not is_file_only and not result.get("isDir", False):
                    result["id"] = vector_record_id(real_ctx.account_id, uri, level=2)
                if "count" in fields and not is_file_only and result.get("isDir", False):
                    try:
                        vector_store = self._get_vector_store()
                        if vector_store and not may_include_hidden_actor_peers(uri, real_ctx):
                            result["count"] = await vector_store.count(
                                filter=And(
                                    [
                                        PathScope("uri", uri, depth=-1),
                                        Eq("level", 2),
                                    ]
                                ),
                                ctx=real_ctx,
                            )
                    except Exception as e:
                        logger.info(
                            "Failed to count nodes for directory stat: %s", type(e).__name__
                        )
        return result

    async def exists(
        self, uri: str, ctx: Optional[RequestContext] = None, *, bypass_cache: bool = False
    ) -> bool:
        """Check whether a URI is physically present in the caller's namespace.

        Resource ACLs control access to content, not namespace occupancy.  In
        particular, auto-naming must not treat an occupied but unreadable URI
        as available.  Namespace isolation still applies to private user,
        actor-peer, upload, and internal paths.

        ``bypass_cache`` reads backend metadata directly. Stat caches are
        process-local, so a cached miss can hide a path another instance wrote.
        """
        real_ctx = self._ctx_or_default(ctx)
        if real_ctx.role == Role.GLOBAL:
            try:
                real_ctx = self.authorize_read(real_ctx, [uri])
            except PermissionDeniedError:
                return False
        self._safe_uri_parts(uri)
        if not self._is_accessible(uri, real_ctx):
            return False
        return await self._agfs_path_exists(
            self._uri_to_path(uri, ctx=ctx), bypass_cache=bypass_cache
        )

    async def _validate_glob_scope(
        self, target: str | Sequence[str], ctx: Optional[RequestContext]
    ) -> tuple[RequestContext, Any]:
        single = isinstance(target, str)
        uris = [target] if single else list(dict.fromkeys(target))
        ctx = self.authorize_read(self._ctx_or_default(ctx), uris)
        await self._ensure_traversable(uris, ctx)
        paths = [self._uri_to_path(u, ctx=ctx) for u in uris]
        exists_list = await asyncio.gather(*(self._agfs_path_exists(p) for p in paths))
        for u, exists in zip(uris, exists_list, strict=True):
            if not exists:
                raise NotFoundError(u, "directory")
        return (ctx, paths[0]) if single else (ctx, dict(zip(uris, paths, strict=True)))

    async def _list_tagged_entries(
        self,
        uri: str,
        normalized_tags: List[str],
        *,
        ctx: RequestContext,
        include_tags: bool = True,
        include_metadata: bool = False,
        recursive: bool = False,
        directories_only: bool = False,
        show_all_hidden: bool = False,
        level_limit: Optional[int] = None,
        offset: int = 0,
        node_limit: Optional[int] = 1000,
        sort_by: Optional[str] = None,
        sort_order: str = "asc",
        pattern: Optional[str] = None,
        collect_file_abstracts: Optional[Dict[str, str]] = None,
        vector_store: Any = None,
    ) -> tuple[List[Dict[str, Any]], bool]:
        """Resolve tag-filtered ls/tree/glob entries by querying the vector index first."""
        if offset < 0:
            raise ValueError("offset must be non-negative")
        if sort_by not in {None, "name", "mtime"}:
            raise ValueError("sort_by must be 'name' or 'mtime'")
        if sort_order not in {"asc", "desc"}:
            raise ValueError("sort_order must be 'asc' or 'desc'")

        auth_ctx = self.authorize_read(self._ctx_or_default(ctx), [uri])
        await self._ensure_traversable(uri, auth_ctx)
        try:
            root_stat = await self._async_agfs.stat(self._uri_to_path(uri, ctx=auth_ctx))
        except Exception as exc:
            if is_not_found_error(exc):
                raise NotFoundError(uri, "directory") from exc
            raise
        root_is_dir = bool(root_stat.get("isDir", False)) if isinstance(root_stat, dict) else False
        if (
            not root_is_dir
            and auth_ctx.data_access is not None
            and self._access_decision(uri, auth_ctx) is AccessDecision.CONTAINER
        ):
            raise PermissionDeniedError(
                "GLOBAL_ACCESS_DENIED: only directories are traversable", resource=uri
            )
        store = vector_store if vector_store is not None else self._get_vector_store()
        if store is None or (not root_is_dir and (offset > 0 or directories_only or pattern)):
            return [], False

        normalized_root = _normalize_uri_for_glob(uri)
        root_prefix = "viking://" if normalized_root == "viking://" else f"{normalized_root}/"
        scope: Any = (
            self._remote_glob_filter(uri, pattern)
            if pattern is not None
            else PathScope("uri", normalized_root, depth=-1 if recursive else 1)
            if root_is_dir
            else Eq("uri", normalized_root)
        )
        output_fields = ["uri", "level", "search_tags"]
        if include_metadata:
            output_fields.extend(["metadata", "description"])
        if collect_file_abstracts is not None:
            output_fields.append("abstract")
        records_by_uri: Dict[str, List[Dict[str, Any]]] = {}
        abstract_projected = collect_file_abstracts is not None
        cursor: Optional[str] = None
        while True:
            page, cursor = await store.scroll(
                filter=And(
                    [
                        scope,
                        In("search_tags", normalized_tags),
                        In("level", [0, 1] if directories_only else [0, 1, 2]),
                    ]
                ),
                limit=500,
                cursor=cursor,
                output_fields=output_fields,
                ctx=auth_ctx,
            )
            for record in page:
                if record.get("level") == 2 and "abstract" not in record:
                    abstract_projected = False
                if isinstance(record_uri := record.get("uri"), str) and record_uri:
                    records_by_uri.setdefault(record_uri.rstrip("/") or "viking://", []).append(
                        record
                    )
            if cursor is None:
                break

        required_tags = set(normalized_tags)
        pat_parts = _normalize_glob_path(pattern).split("/") if pattern is not None else None
        candidates: List[
            tuple[str, str, List[str], List[str], Optional[str], Dict[str, Any], Dict[str, Any]]
        ] = []
        for candidate_uri, uri_records in records_by_uri.items():
            if root_is_dir:
                if candidate_uri == normalized_root or not candidate_uri.startswith(root_prefix):
                    continue
                rel_path = candidate_uri[len(root_prefix) :]
                segments = rel_path.split("/")
                if (
                    not rel_path
                    or (not recursive and len(segments) != 1)
                    or (recursive and level_limit is not None and len(segments) > level_limit)
                    or any(is_storage_internal_name(part) for part in segments)
                    or (pat_parts is not None and not _glob_segments_match(segments, pat_parts))
                    or (
                        pattern is not None
                        and not show_all_hidden
                        and any(part.startswith(".") for part in segments)
                    )
                ):
                    continue
                name = segments[-1]
            else:
                if candidate_uri != normalized_root or any(
                    is_storage_internal_name(part) for part in uri_parts(candidate_uri)
                ):
                    continue
                name = rel_path = uri_leaf_name(candidate_uri)
            if not self._is_accessible(candidate_uri, auth_ctx):
                continue
            dir_tags, _ = extract_entry_tags(uri_records, is_dir=True)
            file_tags, file_abs = (
                ([], None) if directories_only else extract_entry_tags(uri_records, is_dir=False)
            )
            dir_match = required_tags.issubset(dir_tags)
            file_match = (not directories_only) and required_tags.issubset(file_tags)
            if (not dir_match and not file_match) or (
                not dir_match and not show_all_hidden and name.startswith(".")
            ):
                continue
            dir_meta = extract_entry_metadata(uri_records, is_dir=True) if include_metadata else {}
            file_meta = (
                extract_entry_metadata(uri_records, is_dir=False)
                if include_metadata and not directories_only
                else {}
            )
            candidates.append(
                (candidate_uri, rel_path, dir_tags, file_tags, file_abs, dir_meta, file_meta)
            )

        if not candidates:
            return [], False
        permissions = await self._permissions_many([c[0] for c in candidates], auth_ctx)
        permitted = [c for c in candidates if permissions.get(c[0]) is not None]
        if not permitted:
            return [], False

        async def _hydrate(
            item: tuple[
                str, str, List[str], List[str], Optional[str], Dict[str, Any], Dict[str, Any]
            ],
        ) -> Optional[Dict[str, Any]]:
            candidate_uri, rel_path, dir_tags, file_tags, file_abs, dir_meta, file_meta = item
            if not root_is_dir and candidate_uri == normalized_root:
                raw_stat = root_stat
            else:
                try:
                    raw_stat = await self._async_agfs.stat(
                        self._uri_to_path(candidate_uri, ctx=auth_ctx)
                    )
                except Exception as exc:
                    if is_not_found_error(exc):
                        return None
                    raise
            stat_data = dict(raw_stat) if isinstance(raw_stat, dict) else {}
            is_dir = bool(stat_data.get("isDir", False))
            name = str(stat_data.get("name") or uri_leaf_name(candidate_uri))
            entry_tags = dir_tags if is_dir else file_tags
            if (
                (directories_only and not is_dir)
                or (not is_dir and name.startswith(".") and not show_all_hidden)
                or not required_tags.issubset(entry_tags)
            ):
                return None
            entry = self._normalize_ls_entry(stat_data)
            permission = permissions[candidate_uri]
            entry.update(
                name=name,
                uri=candidate_uri,
                access=permission.value if permission is not None else "read",
            )
            if recursive and pattern is None:
                entry["rel_path"] = rel_path
            if include_tags:
                entry["tags"] = entry_tags
            if include_metadata:
                entry["metadata"] = dir_meta if is_dir else file_meta
            if abstract_projected and not is_dir and collect_file_abstracts is not None:
                collect_file_abstracts[candidate_uri] = file_abs or ""
            return entry

        early_stop = pattern is not None and node_limit is not None and node_limit > 0
        if pattern is not None:
            permitted.sort(key=lambda item: _rel_path_sort_key(item[0], uri))
        batch_size = max(node_limit, FILE_TASK_CONCURRENCY) if early_stop else len(permitted)
        entries: List[Dict[str, Any]] = []
        for start in range(0, len(permitted), batch_size):
            hydrated = await bounded_map(
                permitted[start : start + batch_size], _hydrate, concurrency=FILE_TASK_CONCURRENCY
            )
            entries.extend(e for e in hydrated if e is not None)
            if early_stop and len(entries) >= offset + node_limit + 1:
                break
        if pattern is None:
            field = "rel_path" if recursive else "name"
            desc = sort_order == "desc"

            def _name_key(e: Dict[str, Any]) -> tuple[str, str]:
                v = str(e.get(field) or e.get("uri") or "")
                return (v.lower(), v)

            if sort_by in {"name", "mtime"}:
                ordered: List[Dict[str, Any]] = []
                for is_dir in (True, False):
                    grp = [e for e in entries if bool(e.get("isDir", False)) is is_dir]
                    if sort_by == "mtime":
                        grp.sort(key=lambda e: _name_key(e)[0])
                        grp.sort(
                            key=lambda e: str(e.get("modTime") or e.get("mtime") or ""),
                            reverse=desc,
                        )
                    else:
                        grp.sort(key=_name_key, reverse=desc)
                    ordered.extend(grp)
                entries = ordered
            else:
                entries.sort(
                    key=_name_key
                    if recursive
                    else lambda e: (not bool(e.get("isDir", False)), *_name_key(e))
                )
        if node_limit is None or node_limit <= 0:
            return entries[offset:], False
        return entries[offset : offset + node_limit], len(entries) > offset + node_limit

    async def glob(
        self,
        pattern: str,
        uri: str = "viking://",
        node_limit: Optional[int] = None,
        ctx: Optional[RequestContext] = None,
        extra_fields: Optional[List[str]] = None,
        tag_filter: Optional[Dict[str, Any]] = None,
        force_fs: bool = False,
        *,
        validated_path: Optional[str] = None,
        include_tags: bool = False,
        include_metadata: bool = False,
    ) -> Dict:
        """File pattern matching, supports **/*.md recursive.

        When extra_fields is None (default), returns URI strings.
        When extra_fields is a list (possibly empty), returns entry dicts; entries in the list
        request additional augmentation (locked, id, count). An empty list still returns dicts
        (with name/uri/size/mode/mtime/isDir populated from stat) for CLI table rendering.
        """
        _ensure_non_empty_search_query(pattern)
        if validated_path is not None:
            ctx = self._ctx_or_default(ctx)
            path = validated_path
        else:
            ctx, path = await self._validate_glob_scope(uri, ctx)
        return_entries = extra_fields is not None
        aug_fields = list(extra_fields) if extra_fields else []
        project_tags = include_tags or bool(tag_filter) or "tags" in aug_fields
        project_metadata = include_metadata or "metadata" in aug_fields

        if not force_fs:
            remote_result = await self._try_glob_vikingdb(
                pattern=pattern,
                uri=uri,
                node_limit=node_limit,
                return_entries=return_entries,
                extra_fields=aug_fields,
                tag_filter=tag_filter,
                include_tags=project_tags,
                include_metadata=project_metadata,
                ctx=ctx,
            )
            if remote_result is not None:
                return remote_result

            required_tags = _extract_required_tags(tag_filter)
            vector_store = self._get_vector_store()
            if (
                required_tags
                and "{" not in pattern
                and vector_store is not None
                and hasattr(vector_store, "scroll")
            ):
                try:
                    entries, _ = await self._list_tagged_entries(
                        uri,
                        required_tags,
                        ctx=ctx,
                        include_tags=project_tags,
                        include_metadata=project_metadata,
                        recursive=True,
                        node_limit=node_limit,
                        pattern=pattern,
                        vector_store=vector_store,
                    )
                except Exception as exc:
                    logger.info(
                        "glob tagged index lookup failed, falling back to fs: %s",
                        type(exc).__name__,
                    )
                else:
                    if return_entries:
                        await self._augment_entries_extra_fields(entries, aug_fields, ctx=ctx)
                        return {"matches": entries, "count": len(entries)}
                    return {
                        "matches": [_glob_match_uri(e["uri"], e.get("isDir")) for e in entries],
                        "count": len(entries),
                    }

        # Tag filtering happens in FSService on the local fallback path. Fetch
        # all matches so an early filesystem limit cannot discard later tagged
        # entries. The remote path applies the same filter before its limit.
        acl_enabled = await self._acl_enabled(ctx)
        fs_node_limit = None if tag_filter else node_limit
        page_size = self._glob_page_size(fs_node_limit)
        continuation_token: Optional[str] = None
        matches = []
        while True:
            page = await self._async_agfs.glob_directory(
                path,
                pattern,
                show_hidden=False,
                page_size=page_size,
                level_limit=None,
                continuation_token=continuation_token,
            )

            # ACL lookups and metadata reads keep the bare URI. Only flat string
            # results need a trailing slash to identify directory matches.
            page_matches: List[tuple[str, str, Dict[str, Any]]] = []
            for entry in page.get("entries", []):
                if not self._is_path_entry_visible(
                    entry["path"],
                    entry.get("name") or entry["path"].rsplit("/", 1)[-1],
                    path,
                    ctx,
                    acl_enabled=acl_enabled,
                ):
                    continue
                entry_uri = self._alias_uri_for_path(
                    request_uri=uri,
                    base_path=path,
                    entry_path=entry["path"],
                    ctx=ctx,
                )
                match_uri = _glob_match_uri(entry_uri, entry.get("is_dir"))
                page_matches.append((entry_uri, match_uri, entry))

            permissions = await self._permissions_many(
                [entry_uri for entry_uri, _, _ in page_matches], ctx
            )
            allowed_page = [
                (entry_uri, match_uri, entry, permissions[entry_uri])
                for entry_uri, match_uri, entry in page_matches
                if permissions.get(entry_uri) is not None
            ]
            if fs_node_limit is not None and fs_node_limit > 0:
                allowed_page = allowed_page[: max(0, fs_node_limit - len(matches))]
            if return_entries and allowed_page:

                async def _stat_allowed(
                    item: tuple[str, str, Dict[str, Any], AclLevel],
                ) -> Dict[str, Any]:
                    entry_uri, _, entry, permission = item
                    try:
                        entry_stat = await self.stat_raw(entry_uri, ctx=ctx)
                    except NotFoundError:
                        name = entry.get("name") or entry["path"].rsplit("/", 1)[-1]
                        entry_stat = {
                            "uri": entry_uri,
                            "name": name,
                            "isDir": bool(entry.get("is_dir", False)),
                        }
                    else:
                        entry_stat["access"] = permission.value
                    entry_stat.setdefault("uri", entry_uri)
                    return entry_stat

                matches.extend(
                    await bounded_map(
                        allowed_page, _stat_allowed, concurrency=FILE_TASK_CONCURRENCY
                    )
                )
            else:
                matches.extend(match_uri for _, match_uri, _, _ in allowed_page)
            if fs_node_limit is not None and fs_node_limit > 0 and len(matches) >= fs_node_limit:
                if return_entries:
                    await self._augment_entries_extra_fields(matches, aug_fields, ctx=ctx)
                return {"matches": matches, "count": len(matches)}
            continuation_token = page.get("next_token")
            if not continuation_token:
                break
        if return_entries:
            await self._augment_entries_extra_fields(matches, aug_fields, ctx=ctx)
        return {"matches": matches, "count": len(matches)}

    async def _try_glob_vikingdb(
        self,
        *,
        pattern: str,
        uri: str,
        node_limit: Optional[int],
        return_entries: bool,
        extra_fields: List[str],
        tag_filter: Optional[Dict[str, Any]],
        include_tags: bool = False,
        include_metadata: bool = False,
        ctx: RequestContext,
    ) -> Optional[Dict[str, Any]]:
        if not await self._should_use_vikingdb_glob(
            pattern=pattern,
            uri=uri,
            node_limit=node_limit,
            ctx=ctx,
        ):
            return None

        vector_store = self._get_vector_store()
        if vector_store is None or not hasattr(vector_store, "search_by_random"):
            return None

        remote_limit = self._remote_glob_limit(node_limit)
        filter_expr = self._remote_glob_filter(uri, pattern)
        if ctx.data_access is not None:
            filter_expr = And([filter_expr, ctx.data_access.query_filter()])
        if tag_filter:
            filter_expr = And([filter_expr, RawDSL(tag_filter)])
        full_pattern = _uri_to_remote_path_pattern(uri, pattern)
        advance = {
            "post_process_input_limit": _REMOTE_GLOB_POST_PROCESS_INPUT_LIMIT,
            "post_process_ops": [
                {
                    "op": "path_glob",
                    "field": "uri",
                    "pattern": full_pattern,
                    "stop_after_matches": remote_limit,
                }
            ],
        }

        try:
            records = await vector_store.search_by_random(
                filter=filter_expr,
                limit=remote_limit,
                offset=0,
                output_fields=self._remote_glob_output_fields(
                    extra_fields,
                    return_entries=return_entries,
                    include_tags=include_tags,
                    include_metadata=include_metadata,
                ),
                advance=advance,
                ctx=ctx,
            )
        except Exception as exc:
            logger.info("glob vikingdb step failed, falling back to fs: %s", type(exc).__name__)
            return None

        entries = self._remote_glob_records_to_entries(
            records,
            root_uri=uri,
            ctx=ctx,
            include_tags=include_tags,
            include_metadata=include_metadata,
        )
        entries.sort(key=lambda entry: _rel_path_sort_key(str(entry.get("uri", "")), uri))
        # search_by_random already enforced _tenant_filter (including acl_filter);
        # only delegated data_access requires exact in-memory policy filtering.
        if ctx.data_access is not None:
            entries = [
                entry
                for entry in entries
                if entry["uri"].startswith("viking://") and self._is_accessible(entry["uri"], ctx)
            ]
        if node_limit is not None and node_limit > 0:
            entries = entries[:node_limit]

        if return_entries:
            await self._fill_remote_glob_entry_fields(entries, extra_fields, ctx=ctx)
            return {"matches": entries, "count": len(entries)}

        return {
            "matches": [_glob_match_uri(entry["uri"], entry.get("isDir")) for entry in entries],
            "count": len(entries),
        }

    async def _should_use_vikingdb_glob(
        self,
        *,
        pattern: str,
        uri: str,
        node_limit: Optional[int],
        ctx: RequestContext,
    ) -> bool:
        if node_limit is not None and node_limit <= 0:
            return False
        if not _normalize_glob_path(pattern):
            return False

        glob_config = getattr(self, "glob_config", None)
        engine = getattr(glob_config, "engine", "fs")
        if engine == "fs":
            return False

        vector_store = self._get_vector_store()
        if vector_store is None:
            return False

        try:
            backend = await vector_store.get_account_backend(ctx.account_id)
        except Exception as _log_error:
            logger.info(
                "glob engine=auto: backend lookup failed, falling back to fs error_type=%s",
                type(_log_error).__name__,
            )
            return False
        if getattr(backend, "enable_path_glob", False) is not True:
            return False

        if not await self._collection_has_glob_uri_field(vector_store, ctx, backend=backend):
            return False

        threshold = getattr(glob_config, "switch_to_remote_threshold", 100)
        if threshold == 0:
            return True

        try:
            scoped_uri = self._remote_glob_scoped_uri(uri, pattern)
            count = await self._get_cached_count(scoped_uri, ctx)
        except Exception as _log_error:
            logger.info(
                "glob engine=auto: count() check failed, falling back to fs error_type=%s",
                type(_log_error).__name__,
            )
            return False
        return count >= threshold

    async def _collection_has_glob_uri_field(
        self, vector_store: Any, ctx: RequestContext, backend: Any = None
    ) -> bool:
        cache = getattr(self, "_glob_uri_field_available", None)
        cache_key = (
            ctx.account_id,
            str(getattr(backend, "_mode", "")),
            str(getattr(backend, "collection_name", getattr(backend, "_collection_name", ""))),
            str(getattr(backend, "index_name", getattr(backend, "_index_name", ""))),
        )
        if cache is not None and cache_key in cache:
            supported, expires_at = cache[cache_key]
            if expires_at is None or time.monotonic() < expires_at:
                return supported
            del cache[cache_key]
        try:
            if not hasattr(vector_store, "get_collection_meta"):
                return False
            meta = await vector_store.get_collection_meta(ctx=ctx)
            fields = meta.get("Fields", []) if isinstance(meta, dict) else []
            supported = any(
                field.get("FieldName") == "uri" for field in fields if isinstance(field, dict)
            )
            if cache is not None:
                cache[cache_key] = (supported, None if supported else time.monotonic() + 60.0)
            return supported
        except Exception as _log_error:
            logger.info(
                "Failed to check collection uri field, assuming no path_glob support error_type=%s",
                type(_log_error).__name__,
            )
            return False

    @staticmethod
    def _remote_glob_limit(node_limit: Optional[int]) -> int:
        if node_limit is None:
            return _REMOTE_GLOB_DEFAULT_LIMIT
        return min(max(math.ceil(node_limit * 1.2), 1), _REMOTE_GLOB_MAX_LIMIT)

    @staticmethod
    def _remote_glob_output_fields(
        extra_fields: List[str],
        *,
        return_entries: bool,
        include_tags: bool = False,
        include_metadata: bool = False,
    ) -> List[str]:
        fields = list(_REMOTE_GLOB_OUTPUT_FIELDS)
        if return_entries:
            for field in _REMOTE_GLOB_ENTRY_FIELDS:
                if field not in fields:
                    fields.append(field)
        if include_tags and "search_tags" not in fields:
            fields.append("search_tags")
        if include_metadata:
            for field in ("metadata", "description"):
                if field not in fields:
                    fields.append(field)
        local_only = _REMOTE_GLOB_LOCAL_STAT_FIELDS | _REMOTE_GLOB_LOCAL_COMPUTED_FIELDS
        for field in extra_fields:
            if field in local_only or field in fields:
                continue
            fields.append(field)
        return fields

    @staticmethod
    def _remote_glob_scoped_uri(uri: str, pattern: str) -> str:
        prefix = _literal_glob_prefix(pattern)
        return _join_uri_path(uri, prefix) if prefix else _normalize_uri_for_glob(uri)

    def _remote_glob_filter(self, uri: str, pattern: str) -> PathScope:
        scoped_uri = self._remote_glob_scoped_uri(uri, pattern)
        return PathScope("uri", scoped_uri, depth=-1)

    def _remote_glob_records_to_entries(
        self,
        records: List[Dict[str, Any]],
        *,
        root_uri: str,
        ctx: RequestContext,
        include_tags: bool = False,
        include_metadata: bool = False,
    ) -> List[Dict[str, Any]]:
        records_by_uri: Dict[str, List[Dict[str, Any]]] = {}
        for record in records:
            if not isinstance(record, dict):
                continue
            raw_uri = record.get("uri")
            if not isinstance(raw_uri, str) or not raw_uri:
                continue
            records_by_uri.setdefault(_normalize_uri_for_glob(raw_uri), []).append(record)

        entries: List[Dict[str, Any]] = []
        for entry_uri, uri_records in records_by_uri.items():
            primary = next((r for r in uri_records if r.get("level") == 0), uri_records[0])
            level = primary.get("level")
            is_dir = level != 2 if level is not None else bool(primary.get("isDir", False))
            name = primary.get("name") or entry_uri.rstrip("/").rsplit("/", 1)[-1]
            if not self._is_remote_glob_uri_visible(
                entry_uri,
                str(name),
                bool(is_dir),
                root_uri,
                ctx,
            ):
                continue
            if not self._is_accessible(entry_uri, ctx):
                continue

            entry = dict(primary)
            entry["uri"] = entry_uri
            entry["name"] = entry.get("name") or name
            entry["isDir"] = bool(is_dir)
            if include_tags:
                entry["tags"] = extract_entry_tags(uri_records, is_dir=is_dir)[0]
                entry.pop("search_tags", None)
            if include_metadata:
                entry["metadata"] = extract_entry_metadata(uri_records, is_dir=is_dir)
                entry.pop("description", None)
            entries.append(entry)
        return entries

    def _is_remote_glob_uri_visible(
        self,
        entry_uri: str,
        name: str,
        is_dir: bool,
        root_uri: str,
        ctx: RequestContext,
    ) -> bool:
        try:
            entry_parts = self._safe_uri_parts(entry_uri)
            root_parts = self._safe_uri_parts(root_uri)
        except ValueError:
            return False

        if root_parts and entry_parts[: len(root_parts)] != root_parts:
            return False
        if not root_parts and entry_parts:
            if entry_parts[0] not in VikingURI.LISTABLE_SCOPES:
                return False

        relative_parts = entry_parts[len(root_parts) :]
        if not is_dir and name.startswith("."):
            return False
        if is_storage_internal_name(name):
            return False
        return not any(is_storage_internal_name(part) for part in relative_parts)

    async def _fill_remote_glob_entry_fields(
        self,
        entries: List[Dict[str, Any]],
        extra_fields: List[str],
        ctx: Optional[RequestContext] = None,
    ) -> None:
        requested_stat_fields = {
            field for field in extra_fields if field in _REMOTE_GLOB_LOCAL_STAT_FIELDS
        }
        required_fields = set(_REMOTE_GLOB_ENTRY_FIELDS) | requested_stat_fields
        for entry in entries:
            entry.pop("level", None)
            entry.pop("_score", None)
        missing = [
            entry
            for entry in entries
            if not all(field in entry for field in required_fields) and entry.get("uri")
        ]
        if missing:
            permissions = await self._permissions_many([entry["uri"] for entry in missing], ctx)

            async def _stat_missing(entry: Dict[str, Any]) -> None:
                entry_uri = entry["uri"]
                try:
                    stat = await self.stat_raw(entry_uri, ctx=ctx)
                except Exception:
                    return
                permission = permissions.get(entry_uri)
                stat["access"] = permission.value if permission is not None else "container"
                stat.update({k: v for k, v in entry.items() if v is not None})
                entry.clear()
                entry.update(stat)

            await bounded_map(missing, _stat_missing, concurrency=FILE_TASK_CONCURRENCY)
        for entry in entries:
            if entry.get("isDir"):
                entry.pop("id", None)
        if extra_fields:
            await self._augment_entries_extra_fields(entries, extra_fields, ctx=ctx)

    async def _batch_fetch_abstracts(
        self,
        entries: List[Dict[str, Any]],
        abs_limit: int,
        ctx: Optional[RequestContext] = None,
        prefetched_file_abstracts: Optional[Dict[str, str]] = None,
    ) -> None:
        """Load directory summaries and indexed L2 abstracts for visible files."""
        await self._batch_fetch_directory_summaries(
            entries,
            field="abstract",
            limit=abs_limit,
            fallback="[.abstract.md is not ready]",
            ctx=ctx,
        )
        real_ctx = self._ctx_or_default(ctx)
        file_entries = [
            entry
            for entry in entries
            if not entry.get("isDir", False)
            and entry.get("access") not in {"denied", "container"}
            and (real_ctx.data_access is None or self._is_accessible(entry["uri"], real_ctx))
        ]
        if not file_entries:
            return
        abstracts: Dict[str, str] = dict(prefetched_file_abstracts or {})
        missing_uris = list(
            dict.fromkeys(entry["uri"] for entry in file_entries if entry["uri"] not in abstracts)
        )
        if missing_uris:
            vector_store = self._get_vector_store()
            if vector_store is None:
                return
            try:
                abstracts.update(
                    await vector_store.get_l2_abstracts_by_uris(
                        missing_uris,
                        ctx=real_ctx,
                    )
                )
            except Exception as exc:
                logger.warning("Failed to load listing file abstracts: %s", exc)
                return
        for entry in file_entries:
            abstract = abstracts.get(entry["uri"], "")
            if len(abstract) > abs_limit:
                abstract = "." * abs_limit if abs_limit <= 3 else abstract[: abs_limit - 3] + "..."
            entry["abstract"] = abstract

    async def _batch_fetch_overviews(
        self,
        entries: List[Dict[str, Any]],
        overview_limit: int,
        ctx: Optional[RequestContext] = None,
    ) -> None:
        """Batch fetch overviews for directory entries."""
        await self._batch_fetch_directory_summaries(
            entries,
            field="overview",
            limit=overview_limit,
            fallback="[.overview.md is not ready]",
            ctx=ctx,
        )

    async def _batch_fetch_directory_summaries(
        self,
        entries: List[Dict[str, Any]],
        *,
        field: Literal["abstract", "overview"],
        limit: int,
        fallback: str,
        ctx: Optional[RequestContext] = None,
    ) -> None:
        """Load one summary field for directories with a fixed-size worker pool."""
        dir_jobs = []
        for index, entry in enumerate(entries):
            if entry.get("access") in {"denied", "container"} or (
                self._ctx_or_default(ctx).data_access is not None
                and not self._is_accessible(entry["uri"], self._ctx_or_default(ctx))
            ):
                entry[field] = ""
                continue
            if not entry.get("isDir", False):
                entry[field] = ""
                continue
            dir_jobs.append((index, entry))

        if not dir_jobs:
            return

        worker_count = min(FILE_TASK_CONCURRENCY, len(dir_jobs))

        cursor = 0
        cursor_lock = asyncio.Lock()
        results: Dict[int, str] = {}

        async def worker() -> None:
            nonlocal cursor
            while True:
                async with cursor_lock:
                    if cursor >= len(dir_jobs):
                        return
                    index, entry = dir_jobs[cursor]
                    cursor += 1

                try:
                    summary = await self._read_directory_summary(entry["uri"], field, ctx=ctx)
                except PermissionDeniedError:
                    summary = ""
                except Exception:
                    summary = fallback

                results[index] = summary

        await asyncio.gather(*(worker() for _ in range(worker_count)))

        for index, summary in results.items():
            if len(summary) > limit:
                summary = "." * limit if limit <= 3 else summary[: limit - 3] + "..."
            entries[index][field] = summary

    async def _finalize_listing_entries(
        self,
        entries: List[Dict[str, Any]],
        output: str,
        abs_limit: int,
        extra_fields: Optional[List[str]],
        recursive: bool,
        ctx: Optional[RequestContext] = None,
        include_abstract: Optional[bool] = None,
        include_overview: bool = False,
        overview_limit: int = 4000,
        prefetched_file_abstracts: Optional[Dict[str, str]] = None,
    ) -> List[Dict[str, Any]]:
        """Format and enrich entries after visible-page selection.

        Args:
            entries: Selected entries in original format.
            output: Requested output format.
            abs_limit: Maximum abstract length.
            extra_fields: Optional original-output fields.
            recursive: Whether entries came from a tree traversal.
            ctx: Request identity used for enrichment.

        Returns:
            Entries in the requested output format.
        """
        load_abstract = output == "agent" if include_abstract is None else include_abstract
        if output == "original":
            if extra_fields:
                await self._augment_entries_extra_fields(entries, extra_fields, ctx=ctx)
            summary_entries = [entry for entry in entries if entry.get("access") != "denied"]
            if load_abstract:
                await self._batch_fetch_abstracts(
                    summary_entries,
                    abs_limit,
                    ctx=ctx,
                    prefetched_file_abstracts=prefetched_file_abstracts,
                )
            if include_overview:
                await self._batch_fetch_overviews(summary_entries, overview_limit, ctx=ctx)
            return entries
        if output != "agent":
            raise ValueError(f"Invalid output format: {output}")

        fallback_time = datetime.now(timezone.utc)
        result: List[Dict[str, Any]] = []
        for entry in entries:
            is_dir = bool(entry.get("isDir", False))
            if entry.get("access") == "denied":
                item = {
                    "uri": entry.get("uri", ""),
                    "isDir": is_dir,
                    "access": "denied",
                }
                if recursive:
                    item["rel_path"] = entry.get("rel_path", "")
                else:
                    item["name"] = entry.get("name", "")
            else:
                raw_time = entry.get("modTime", "")
                parsed_time = fallback_time
                if isinstance(raw_time, (int, float)):
                    parsed_time = datetime.fromtimestamp(raw_time, tz=timezone.utc)
                elif raw_time:
                    if len(raw_time) > 26 and "+" in raw_time:
                        parts = raw_time.split("+")
                        raw_time = parts[0][:26] + "+" + parts[1]
                    parsed_time = parse_iso_datetime(raw_time)
                elif isinstance(entry.get("mtime"), (int, float)):
                    parsed_time = datetime.fromtimestamp(entry["mtime"], tz=timezone.utc)
                item = {
                    "uri": entry.get("uri", ""),
                    "size": 0 if is_dir else entry.get("size", 0),
                    "isDir": is_dir,
                    "modTime": format_iso8601(parsed_time),
                }
                if recursive:
                    item["rel_path"] = entry.get("rel_path", "")
            item["access"] = entry["access"]
            if "tags" in entry and entry.get("access") not in {"denied", "container"}:
                item["tags"] = entry["tags"]
            if "metadata" in entry and entry.get("access") not in {"denied", "container"}:
                item["metadata"] = entry["metadata"]
            result.append(item)

        visible_entries = [entry for entry in result if entry.get("access") != "denied"]
        if load_abstract:
            await self._batch_fetch_abstracts(
                visible_entries,
                abs_limit,
                ctx=ctx,
                prefetched_file_abstracts=prefetched_file_abstracts,
            )
        if include_overview:
            await self._batch_fetch_overviews(visible_entries, overview_limit, ctx=ctx)
        return result

    async def tree(
        self,
        uri: str = "viking://",
        output: str = "original",
        abs_limit: int = 256,
        show_all_hidden: bool = False,
        node_limit: Optional[int] = 1000,
        level_limit: Optional[int] = 3,
        ctx: Optional[RequestContext] = None,
        extra_fields: Optional[List[str]] = None,
        offset: int = 0,
        sort_by: Optional[str] = None,
        sort_order: str = "asc",
        directories_only: bool = False,
        include_abstract: Optional[bool] = None,
        include_overview: bool = False,
        overview_limit: int = 4000,
    ) -> List[Dict[str, Any]]:
        """
        Recursively list all contents (includes rel_path).

        Args:
            uri: Viking URI
            output: str = "original" or "agent"
            abs_limit: int = 256 (for agent output abstract truncation)
            show_all_hidden: bool = False (list all hidden files, like -a)
            node_limit: int | None = 1000 (maximum number of nodes to list, None means unlimited)
            level_limit: int | None = 3 (maximum depth level to traverse, None means unlimited)
            extra_fields: optional list of extra fields to include: "locked", "id", "count"

        output="original"
        [{'name': '.abstract.md', 'size': 100, 'mode': 420, 'modTime': '2026-02-11T16:52:16.256334192+08:00', 'isDir': False, 'rel_path': '.abstract.md', 'uri': 'viking://resources...'}]

        output="agent"
        [{'uri': 'viking://resources...', 'size': 100, 'isDir': False, 'modTime': '2026-02-11T08:52:16.256Z', 'rel_path': '.abstract.md', 'abstract': "..."}]
        """
        if offset < 0:
            raise ValueError("offset must be non-negative")
        ctx = self.authorize_read(self._ctx_or_default(ctx), [uri])
        await self._ensure_traversable(uri, ctx)
        extra_fields = extra_fields or []
        if output not in {"original", "agent"}:
            raise ValueError(f"Invalid output format: {output}")
        entries = await self._tree_original(
            uri,
            show_all_hidden=show_all_hidden,
            directories_only=directories_only,
            node_limit=node_limit,
            level_limit=level_limit,
            offset=offset,
            sort_by=sort_by,
            sort_order=sort_order,
            ctx=ctx,
        )
        return await self._finalize_listing_entries(
            entries,
            output,
            abs_limit,
            extra_fields,
            True,
            ctx=ctx,
            include_abstract=include_abstract,
            include_overview=include_overview,
            overview_limit=overview_limit,
        )

    async def _tree_original(
        self,
        uri: str,
        show_all_hidden: bool = False,
        node_limit: Optional[int] = 1000,
        level_limit: Optional[int] = 3,
        offset: int = 0,
        sort_by: Optional[str] = None,
        sort_order: str = "asc",
        ctx: Optional[RequestContext] = None,
        directories_only: bool = False,
    ) -> List[Dict[str, Any]]:
        """Recursively list all contents (original format)."""
        result = []
        async for entry, entry_uri in self._iter_visible_tree_entries(
            uri,
            show_all_hidden=show_all_hidden,
            directories_only=directories_only,
            node_limit=node_limit,
            level_limit=level_limit,
            offset=offset,
            sort_by=sort_by,
            sort_order=sort_order,
            ctx=ctx,
        ):
            info = entry["info"]
            if entry.get("access") == "denied":
                result.append(
                    {
                        "name": info["name"],
                        "isDir": info["isDir"],
                        "rel_path": entry["rel_path"],
                        "uri": entry_uri,
                        "access": "denied",
                    }
                )
                continue
            new_entry = dict(entry.get("extra", {}))
            new_entry.update(
                {
                    "name": info["name"],
                    "size": info["size"],
                    "mode": info["mode"],
                    "modTime": info["modTime"],
                    "isDir": info["isDir"],
                    "rel_path": entry["rel_path"],
                    "uri": entry_uri,
                    "access": entry["access"],
                }
            )
            result.append(new_entry)
        return result

    # ========== Parent Directory Creation ==========

    async def _ensure_parent_dirs(
        self,
        path: str,
        ctx: Optional[RequestContext] = None,
        lease_ref: Dict[str, Any] | None = None,
    ) -> None:
        """Recursively create all parent directories."""
        try:
            await self._async_agfs.ensure_parent_dirs(
                path,
                fs_ctx=self._pathlock_fs_ctx(ctx, lease_ref),
            )
        except Exception as e:
            logger.info(
                "Failed to ensure parent directories for %s: %s",
                safe_path_for_log(str(path)),
                type(e).__name__,
            )
            parent = path.rstrip("/").rsplit("/", 1)[0]
            await self._mkdir_path_with_parents(parent, ctx=ctx, lease_ref=lease_ref)

    async def _mkdir_path_with_parents(
        self,
        dir_path: str,
        ctx: Optional[RequestContext] = None,
        lease_ref: Dict[str, Any] | None = None,
    ) -> None:
        """Create a directory path segment-by-segment using the same fs context."""
        parts = [part for part in dir_path.strip("/").split("/") if part]
        current = ""
        for part in parts:
            current = f"{current}/{part}"
            try:
                await self._async_agfs.mkdir(
                    current,
                    fs_ctx=self._pathlock_fs_ctx(ctx, lease_ref),
                )
            except Exception as e:
                message = str(e).lower()
                if "exist" in message or "already" in message:
                    continue
                logger.info(
                    "Failed to create parent directory %s: %s",
                    type(current).__name__,
                    type(e).__name__,
                )

    # ========== Batch Read (backward compatible) ==========

    async def read_batch(
        self, uris: List[str], level: str = "l0", ctx: Optional[RequestContext] = None
    ) -> Dict[str, str]:
        """Batch read content from multiple URIs."""
        results = {}
        for uri in uris:
            try:
                content = ""
                if level == "l0":
                    content = await self.abstract(uri, ctx=ctx)
                elif level == "l1":
                    content = await self.overview(uri, ctx=ctx)
                results[uri] = content
            except Exception:
                pass
        return results

    # ========== Other Preserved Methods ==========

    async def write_file(
        self,
        uri: str,
        content: Union[str, bytes],
        ctx: Optional[RequestContext] = None,
        lease_ref: Dict[str, Any] | None = None,
        auto_pathlock: bool = True,
    ) -> None:
        """Write file directly. Encryption lock handled internally by EncryptionWrappedFS.

        When ``auto_pathlock`` is False the underlying AGFS write runs with
        automatic pathlock disabled. Only safe for URIs that are never written
        concurrently (e.g. unique-per-request shared upload directories).
        """
        await self._ensure_access(uri, ctx, action=AclAction.WRITE)
        path = self._uri_to_path(uri, ctx=ctx)
        await self._ensure_parent_dirs(path, ctx=ctx, lease_ref=lease_ref)

        await self._write_file_content(
            uri, content, ctx=ctx, lease_ref=lease_ref, auto_pathlock=auto_pathlock
        )

    async def _write_file_content(
        self,
        uri: str,
        content: Union[str, bytes],
        *,
        ctx: Optional[RequestContext],
        lease_ref: Dict[str, Any] | None = None,
        auto_pathlock: bool = True,
    ) -> None:
        """Sanitize and persist an authorized file whose parent already exists."""
        if isinstance(content, str):
            sanitizer = getattr(self, "_privacy_sanitizer", None)
            if sanitizer is not None and ctx is not None:
                content = await sanitizer.sanitize_for_write(
                    content, ctx=ctx, uri=uri, lease_ref=lease_ref
                )
            content = content.encode("utf-8")

        path = self._uri_to_path(uri, ctx=ctx)
        existed = await file_exists_before(self, path)
        try:
            await self._async_agfs.write(
                path,
                content,
                fs_ctx=self._pathlock_fs_ctx(ctx, lease_ref),
                auto_pathlock=auto_pathlock,
            )
        finally:
            # A backend error does not prove that the write had no effect.
            _invalidate_read_cache(self, uri, ctx)
        emit_file_change(uri, ctx, "modified" if existed else "added" if existed is False else None)
        await self._notify_post_write(uri, ctx)

    async def _read_bytes(
        self,
        uri: str,
        ctx: RequestContext,
        *,
        max_bytes: Optional[int] = None,
        file_stat: Dict[str, Any] | None = None,
    ) -> bytes:
        """Read bytes for a URI already resolved and authorized for ``ctx``."""
        path = self._uri_to_path(uri, ctx=ctx)
        if max_bytes is not None:
            try:
                stat = file_stat if file_stat is not None else await self._async_agfs.stat(path)
            except Exception as exc:
                if is_not_found_error(exc):
                    raise NotFoundError(uri, "file") from exc
                raise
            if isinstance(stat, dict) and stat.get("isDir", False):
                raise InvalidArgumentError(
                    f"Directory URI is not readable as a file: {uri}. "
                    "List it first, then read a file URI.",
                    details={"resource": uri, "expected": "file", "actual": "directory"},
                )
            size = stat.get("size") if isinstance(stat, dict) else None
            if isinstance(size, int) and size > max_bytes:
                raise ResourceExhaustedError(
                    "File exceeds the configured read size limit",
                    details={
                        "uri": uri,
                        "reason": "read_limit_exceeded",
                        "size_bytes": size,
                        "max_bytes": max_bytes,
                    },
                )
        try:
            content = (
                await self._async_agfs.read(path)
                if max_bytes is None
                else await self._async_agfs.read(path, size=max_bytes + 1)
            )
            raw = self._handle_agfs_read(content)
        except Exception as exc:
            if is_not_found_error(exc):
                raise NotFoundError(uri, "file") from exc
            if isinstance(exc, (AGFSIsADirectoryError, IsADirectoryError)) or (
                isinstance(exc, AGFSClientError) and "is a directory" in str(exc).lower()
            ):
                raise InvalidArgumentError(
                    f"Directory URI is not readable as a file: {uri}. "
                    "List it first, then read a file URI.",
                    details={"resource": uri, "expected": "file", "actual": "directory"},
                ) from exc
            raise
        if max_bytes is not None and len(raw) > max_bytes:
            raise ResourceExhaustedError(
                "File exceeds the configured read size limit",
                details={
                    "uri": uri,
                    "reason": "read_limit_exceeded",
                    "size_bytes": len(raw),
                    "max_bytes": max_bytes,
                },
            )
        return raw

    async def read_file(
        self,
        uri: str,
        offset: int = 0,
        limit: int = -1,
        ctx: Optional[RequestContext] = None,
        *,
        with_meta: bool = False,
        max_bytes: Optional[int] = None,
        bypass_acl: bool = False,
    ) -> str | ReadResult:
        """Read text, optionally sliced by lines, with opt-in fresh metadata.

        Metadata is read before the body without locking writers. Its precision
        follows the backend's modification time.

        ``bypass_acl`` is for trusted internal callers that already checked the
        resolved URI's ACL. Namespace visibility is still enforced.
        """
        if max_bytes is not None and max_bytes < 0:
            raise InvalidArgumentError("max_bytes must be non-negative")
        ctx = self._ctx_or_default(ctx)
        uri = await self.resolve_uri(uri, ctx)
        ctx = self.authorize_read(ctx, [uri])
        if bypass_acl:
            if not self._is_accessible(uri, ctx):
                raise PermissionDeniedError(f"Access denied for {uri}", resource=uri)
        else:
            await self._ensure_access(uri, ctx)
        stat = None
        meta = None
        if with_meta:
            path = self._uri_to_path(uri, ctx=ctx)
            try:
                stat = await self._async_agfs.stat(
                    path, fs_ctx={"account_id": ctx.account_id}, refresh=True
                )
            except Exception as exc:
                if is_not_found_error(exc):
                    raise NotFoundError(uri, "file") from exc
                raise
            meta = ReadMeta(timestamp_version=stat.get("timestamp_version"))
        read_cache = getattr(self, "_read_cache", None)
        cache_allowed = (
            read_cache is not None and read_cache.enabled and max_bytes is None and not with_meta
        )
        if cache_allowed:
            cache_key = _read_cache_path(self, uri, ctx)
            cached_text = read_cache.get(cache_key)
            if cached_text is not None:
                text = cached_text
            else:
                # Only a backend read can publish into the cache. Registering the
                # in-flight read before that read preserves stale-write protection
                # while keeping the hot cache-hit path to a single lock acquisition.
                cache_version = read_cache.begin_read(cache_key)
                try:
                    raw = await self._read_bytes(uri, ctx, max_bytes=None, file_stat=stat)
                    text = self._decode_bytes(raw)
                    read_cache.put(cache_key, text, cache_version, size_bytes=len(raw))
                finally:
                    read_cache.finish_read(cache_key)
        else:
            # with_meta and max_bytes must stay on the native path: with_meta
            # needs a body and timestamp_version from the same read, while a
            # cached full body cannot enforce the backend max_bytes contract.
            text = self._decode_bytes(
                await self._read_bytes(uri, ctx, max_bytes=max_bytes, file_stat=stat)
            )
        text = _slice_read_text(text, offset, limit)
        return ReadResult(text, meta) if with_meta else text

    async def read_file_bytes(
        self,
        uri: str,
        ctx: Optional[RequestContext] = None,
        max_bytes: Optional[int] = None,
    ) -> bytes:
        """Read single binary file. Accepts a Viking URI or a 32-char hex vector record id."""
        if max_bytes is not None and max_bytes < 0:
            raise InvalidArgumentError("max_bytes must be non-negative")
        real_ctx = self._ctx_or_default(ctx)
        uri = await self.resolve_uri(uri, real_ctx)
        ctx = self.authorize_read(real_ctx, [uri])
        await self._ensure_access(uri, ctx)
        return await self._read_bytes(uri, ctx, max_bytes=max_bytes)

    async def write_file_bytes(
        self,
        uri: str,
        content: bytes,
        ctx: Optional[RequestContext] = None,
        lease_ref: Dict[str, Any] | None = None,
        auto_pathlock: bool = True,
    ) -> None:
        """Write single binary file. Encryption lock handled internally by EncryptionWrappedFS.

        When ``auto_pathlock`` is False the underlying AGFS write runs with
        automatic pathlock disabled. Only safe for URIs that are never written
        concurrently (e.g. unique-per-request shared upload directories).
        """
        await self._ensure_access(uri, ctx, action=AclAction.WRITE)
        path = self._uri_to_path(uri, ctx=ctx)
        await self._ensure_parent_dirs(path, ctx=ctx, lease_ref=lease_ref)

        existed = await file_exists_before(self, path)
        try:
            await self._async_agfs.write(
                path,
                content,
                fs_ctx=self._pathlock_fs_ctx(ctx, lease_ref),
                auto_pathlock=auto_pathlock,
            )
        finally:
            _invalidate_read_cache(self, uri, ctx)
        emit_file_change(uri, ctx, "modified" if existed else "added" if existed is False else None)
        await self._notify_post_write(uri, ctx)

    async def append_file_bytes(
        self,
        uri: str,
        content: bytes,
        ctx: Optional[RequestContext] = None,
        lease_ref: Dict[str, Any] | None = None,
        auto_pathlock: bool = True,
    ) -> None:
        """Append binary content to an existing file without rewriting its history.

        The file must already exist; the backend append returns NotFound when it
        does not. The optional `lease_ref` reuses an already-held PathLock lease;
        without one, automatic path locking applies according to `auto_pathlock`.
        Errors from the underlying AGFS append propagate unchanged, matching
        `write_file_bytes`.
        """
        if not isinstance(content, (bytes, bytearray, memoryview)):
            raise TypeError("append_file_bytes content must be bytes-like")
        await self._ensure_access(uri, ctx, action=AclAction.WRITE)
        path = self._uri_to_path(uri, ctx=ctx)

        try:
            await self._async_agfs.append(
                path,
                content,
                fs_ctx=self._pathlock_fs_ctx(ctx, lease_ref),
                auto_pathlock=auto_pathlock,
            )
        finally:
            _invalidate_read_cache(self, uri, ctx)
        emit_file_change(uri, ctx, "modified")
        await self._notify_post_write(uri, ctx)

    async def append_file(
        self,
        uri: str,
        content: str,
        ctx: Optional[RequestContext] = None,
        lease_ref: Dict[str, Any] | None = None,
    ) -> None:
        """Append content to file while holding one exact pathlock lease."""
        await self._ensure_access(uri, ctx, action=AclAction.WRITE)
        path = self._uri_to_path(uri, ctx=ctx)

        owned_lease = None
        try:
            await self._ensure_parent_dirs(path, ctx=ctx, lease_ref=lease_ref)
            lease = lease_ref
            if lease is None:
                lease = await self._async_agfs.pathlock_acquire_exact(path)
                owned_lease = lease
            fs_ctx = self._pathlock_fs_ctx(ctx, lease)

            # Read old content and rewrite the whole file to avoid lost updates.
            existing = ""
            try:
                existing_bytes = self._handle_agfs_read(
                    await self._async_agfs.read(path, fs_ctx=fs_ctx)
                )
                existing = self._decode_bytes(existing_bytes)
            except FileNotFoundError:
                pass
            except AGFSHTTPError as e:
                if e.status_code != 404:
                    raise
            except AGFSClientError:
                raise

            final_text = existing + content
            sanitizer = getattr(self, "_privacy_sanitizer", None)
            if sanitizer is not None and ctx is not None:
                final_text = await sanitizer.sanitize_for_write(final_text, ctx=ctx, uri=uri)
            final_content = final_text.encode("utf-8")
            existed = await file_exists_before(self, path)
            try:
                await self._async_agfs.write(
                    path,
                    final_content,
                    fs_ctx=fs_ctx,
                )
            finally:
                _invalidate_read_cache(self, uri, ctx)
            emit_file_change(
                uri, ctx, "modified" if existed else "added" if existed is False else None
            )

        except Exception as e:
            logger.debug(
                "Failed to append to file %s: %s", safe_uri_for_log(str(uri)), type(e).__name__
            )
            mapped = map_exception(e, resource=uri, resource_type="file")
            if mapped is not None:
                raise mapped from e
            raise IOError(f"Failed to append to file {uri}: {e}") from e
        finally:
            if owned_lease is not None:
                await self._async_agfs.pathlock_release(owned_lease)
        await self._notify_post_write(uri, ctx)

    async def ls(
        self,
        uri: str,
        output: str = "original",
        abs_limit: int = 256,
        include_abstract: Optional[bool] = None,
        include_overview: bool = False,
        overview_limit: int = 4000,
        show_all_hidden: bool = False,
        node_limit: int = 1000,
        sort_by: Optional[str] = None,
        sort_order: str = "asc",
        ctx: Optional[RequestContext] = None,
        extra_fields: Optional[List[str]] = None,
        offset: int = 0,
    ) -> List[Dict[str, Any]]:
        """
        List directory contents (URI version).

        Args:
            uri: Viking URI
            output: str = "original"
            abs_limit: Maximum returned abstract length
            include_abstract: Include directory L0 abstracts and file abstracts; defaults to the output format
            include_overview: Include directory L1 overviews
            overview_limit: Maximum returned overview length
            show_all_hidden: bool = False (list all hidden files, like -a)
            node_limit: int = 1000 (maximum number of nodes to list)
            sort_by: Optional sort field, "name" or "mtime"
            sort_order: Sort direction, "asc" or "desc"
            extra_fields: optional list of extra fields to include: "locked", "id", "count"

        output="original"
        [{'name': '.abstract.md', 'size': 100, 'mode': 420, 'modTime': '2026-02-11T16:52:16.256334192+08:00', 'isDir': False, 'meta': {'Name': 'localfs', 'Type': 'local', 'Content': None}, 'uri': 'viking://resources/.abstract.md'}]

        output="agent"
        [{'name': '.abstract.md', 'size': 100, 'modTime': '2026-02-11T08:52:16.256Z', 'isDir': False, 'uri': 'viking://resources/.abstract.md', 'abstract': "..."}]
        """
        ctx = self.authorize_read(self._ctx_or_default(ctx), [uri])
        await self._ensure_traversable(uri, ctx)
        extra_fields = extra_fields or []
        if sort_by not in {None, "name", "mtime"}:
            raise ValueError("sort_by must be 'name' or 'mtime'")
        if sort_order not in {"asc", "desc"}:
            raise ValueError("sort_order must be 'asc' or 'desc'")
        if output not in {"original", "agent"}:
            raise ValueError(f"Invalid output format: {output}")
        entries = await self._ls_original(
            uri,
            show_all_hidden,
            node_limit,
            offset=offset,
            sort_by=sort_by,
            sort_order=sort_order,
            ctx=ctx,
        )
        return await self._finalize_listing_entries(
            entries,
            output,
            abs_limit,
            extra_fields,
            False,
            ctx=ctx,
            include_abstract=include_abstract,
            include_overview=include_overview,
            overview_limit=overview_limit,
        )

    async def _ls_original(
        self,
        uri: str,
        show_all_hidden: bool = False,
        node_limit: int = 1000,
        offset: int = 0,
        sort_by: Optional[str] = None,
        sort_order: str = "asc",
        ctx: Optional[RequestContext] = None,
    ) -> List[Dict[str, Any]]:
        """List directory contents (URI version)."""
        entry_items = await self._ls_browsable_items(
            uri,
            show_all_hidden=show_all_hidden,
            offset=offset,
            node_limit=node_limit,
            sort_by=sort_by,
            sort_order=sort_order,
            ctx=ctx,
        )
        # AGFS returns read-only structure, need to create new dict
        all_entries = []
        for entry, entry_uri in entry_items:
            name = entry.get("name", "")
            if entry.get("access") == "denied":
                new_entry = {
                    "name": name,
                    "isDir": bool(entry.get("isDir", False)),
                    "uri": entry_uri,
                    "access": "denied",
                }
            else:
                new_entry = self._normalize_ls_entry(dict(entry))
                new_entry["uri"] = entry_uri
            if new_entry.get("isDir"):
                all_entries.append(new_entry)
            elif not name.startswith("."):
                all_entries.append(new_entry)
            elif show_all_hidden:
                all_entries.append(new_entry)
        return all_entries

    @staticmethod
    def _normalize_ls_entry(entry: Dict[str, Any]) -> Dict[str, Any]:
        """Fill synthetic metadata for virtual directory rows (#4859).

        S3/TOS CommonPrefixes under ``directory_marker_mode=none`` may omit
        ``modTime`` / ``size``. Keep those rows listable instead of letting
        downstream WebDAV/CLI paths treat them as incomplete and drop them.
        """
        is_dir = bool(entry.get("isDir", False))
        mode = entry.get("mode")
        # Some backends omit isDir but still advertise a directory mode bit.
        if not is_dir and isinstance(mode, int) and (mode & 0o170000) == 0o040000:
            is_dir = True
            entry["isDir"] = True
        if is_dir:
            entry.setdefault("size", 0)
            if not entry.get("modTime") and entry.get("mtime") is None:
                entry["modTime"] = format_iso8601(datetime.now(timezone.utc))
        return entry

    async def _ls_browsable_items(
        self,
        uri: str,
        show_all_hidden: bool = False,
        offset: int = 0,
        node_limit: Optional[int] = None,
        sort_by: Optional[str] = None,
        sort_order: str = "asc",
        ctx: Optional[RequestContext] = None,
    ) -> List[tuple[Dict[str, Any], str]]:
        """Return one visible page while preserving RagFS ordering."""
        if offset < 0:
            raise ValueError("offset must be non-negative")
        if node_limit == 0:
            return []

        raw_offset = 0
        raw_limit = None if node_limit is None else max(node_limit, 256)
        remaining_offset = offset
        browsable: List[tuple[Dict[str, Any], str]] = []
        acl_enabled = await self._acl_enabled(ctx)
        expose_resource_names = acl_enabled and is_acl_uri(uri)

        while True:
            entry_items, consumed, exhausted = await self._list_read_path_items(
                uri,
                raw_offset=raw_offset,
                raw_limit=raw_limit,
                sort_by=sort_by,
                sort_order=sort_order,
                ctx=ctx,
            )
            entry_items = [
                item
                for item in entry_items
                if item[0].get("isDir")
                or not str(item[0].get("name", "")).startswith(".")
                or show_all_hidden
            ]
            permissions = await self._permissions_many(
                [entry_uri for _, entry_uri in entry_items], ctx
            )
            for entry, entry_uri in entry_items:
                permission = permissions[entry_uri]
                if permission is not None:
                    item = (dict(entry, access=permission.value), entry_uri)
                elif (
                    entry.get("isDir")
                    and self._access_decision(entry_uri, self._ctx_or_default(ctx))
                    is AccessDecision.CONTAINER
                ):
                    item = (
                        {
                            k: v
                            for k, v in entry.items()
                            if k in {"name", "size", "modTime", "mtime", "mode", "isDir"}
                        }
                        | {"access": "container"},
                        entry_uri,
                    )
                elif expose_resource_names:
                    item = (
                        {
                            "name": entry.get("name", ""),
                            "isDir": bool(entry.get("isDir", False)),
                            "access": "denied",
                        },
                        entry_uri,
                    )
                else:
                    continue

                if remaining_offset:
                    remaining_offset -= 1
                    continue
                browsable.append(item)
                if node_limit is not None and len(browsable) >= node_limit:
                    return browsable
            if exhausted:
                break
            raw_offset += consumed

        return browsable

    async def _augment_entries_extra_fields(
        self,
        entries: List[Dict[str, Any]],
        extra_fields: List[str],
        ctx: Optional[RequestContext] = None,
    ) -> None:
        """Augment entries in-place with extra fields (locked, id, count)."""
        real_ctx = self._ctx_or_default(ctx)
        need_locked = "locked" in extra_fields
        need_id = "id" in extra_fields
        need_count = "count" in extra_fields
        vector_store = self._get_vector_store() if need_count else None

        count_targets: List[tuple[int, str]] = []
        lock_paths: List[tuple[int, str]] = []
        for i, entry in enumerate(entries):
            # ACL directory enumeration may expose only a name/type placeholder.
            # Do not enrich denied entries with metadata from inaccessible paths.
            if entry.get("access") in {"denied", "container"}:
                continue
            entry_uri = entry.get("uri", "")
            is_dir = entry.get("isDir", False)
            if need_locked:
                path = self._try_uri_to_path(entry_uri, ctx=ctx)
                if path is not None:
                    lock_paths.append((i, path))
            if need_id and not is_dir:
                entry["id"] = vector_record_id(real_ctx.account_id, entry_uri, level=2)
            if (
                need_count
                and is_dir
                and vector_store
                and entry_uri
                and not may_include_hidden_actor_peers(entry_uri, real_ctx)
            ):
                count_targets.append((i, entry_uri))

        async def _fetch_count(item: tuple[int, str]) -> None:
            idx, target_uri = item
            try:
                entries[idx]["count"] = await vector_store.count(
                    filter=And([PathScope("uri", target_uri, depth=-1), Eq("level", 2)]),
                    ctx=real_ctx,
                )
            except Exception as e:
                logger.debug(
                    "Failed to count nodes for %s: %s",
                    safe_uri_for_log(str(target_uri)),
                    type(e).__name__,
                )

        async def _fetch_lock(item: tuple[int, str]) -> None:
            idx, target_path = item
            try:
                entries[idx]["isLocked"] = await self._is_path_locked_async(target_path)
            except Exception:
                entries[idx]["isLocked"] = False

        tasks = []
        if count_targets and vector_store is not None:
            tasks.append(
                bounded_map(count_targets, _fetch_count, concurrency=FILE_TASK_CONCURRENCY)
            )
        if lock_paths:
            tasks.append(bounded_map(lock_paths, _fetch_lock, concurrency=FILE_TASK_CONCURRENCY))
        if tasks:
            await asyncio.gather(*tasks)

    def _try_uri_to_path(self, uri: str, ctx: Optional[RequestContext] = None) -> Optional[str]:
        """Best-effort URI to path conversion; returns None on failure."""
        try:
            return self._uri_to_path(uri, ctx=ctx)
        except Exception:
            return None

    async def move_file(
        self,
        from_uri: str,
        to_uri: str,
        ctx: Optional[RequestContext] = None,
    ) -> None:
        """Move file."""
        await self._ensure_access(from_uri, ctx, action=AclAction.WRITE)
        await self._ensure_access(to_uri, ctx, action=AclAction.WRITE)
        from_path = self._uri_to_path(from_uri, ctx=ctx)

        try:
            await self._copy_file_through_vikingfs(from_uri, to_uri, ctx=ctx)
            await self._async_agfs.rm(from_path)
        finally:
            _invalidate_read_cache(self, from_uri, ctx)
            _invalidate_read_cache(self, to_uri, ctx)

    # ========== Temp File Operations (backward compatible) ==========

    def create_temp_uri(self, ctx: Optional[RequestContext] = None) -> str:
        """Create a temp directory URI.

        - explicit ctx or bound request context -> user-scoped temp URI
        - no explicit/bound context -> legacy temp URI shape for backward compatibility
        """
        real_ctx = ctx if ctx is not None else self._bound_ctx.get()
        if real_ctx is None:
            return VikingURI.create_temp_uri()
        return VikingURI.create_temp_uri(space=real_ctx.user.user_space_name())

    async def persist_temp_tree(
        self,
        temp_uri: str,
        target_uri: str,
        ctx: Optional[RequestContext] = None,
        lease_ref: Dict[str, Any] | None = None,
    ) -> None:
        """Persist an already-encrypted temp tree without rewriting file bytes."""
        await self._ensure_access(temp_uri, ctx)
        await self._ensure_access(target_uri, ctx, action=AclAction.WRITE)
        src_path = self._uri_to_path(temp_uri, ctx=ctx)
        dst_path = self._uri_to_path(target_uri, ctx=ctx)
        fs_ctx = self._pathlock_fs_ctx(ctx, lease_ref)
        await self._ensure_parent_dirs(dst_path, ctx=ctx, lease_ref=lease_ref)
        try:
            await self._async_agfs.cp(
                src_path,
                dst_path,
                recursive=True,
                fs_ctx=fs_ctx or {"account_id": self._ctx_or_default(ctx).account_id},
                allow_same_mount_fast_path=True,
            )
        finally:
            _invalidate_read_cache_prefix(self, target_uri, ctx)

    async def delete_temp(
        self,
        temp_uri: str,
        ctx: Optional[RequestContext] = None,
        lease_ref: Dict[str, Any] | None = None,
    ) -> None:
        """Delete temp directory and its contents."""
        await self._ensure_access(temp_uri, ctx, action=AclAction.MANAGE)
        path = self._uri_to_path(temp_uri, ctx=ctx)
        fs_ctx = self._pathlock_fs_ctx(ctx, lease_ref)
        try:
            await self._async_agfs.rm(path, recursive=True, fs_ctx=fs_ctx)
        except Exception as e:
            logger.info(
                "Failed to delete temp %s: %s", safe_uri_for_log(str(temp_uri)), type(e).__name__
            )
        finally:
            _invalidate_read_cache_prefix(self, temp_uri, ctx)

    @staticmethod
    def _filter_ls_entries(path: str, entries: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
        """Return entries visible at the given storage path."""
        parts = [p for p in path.strip("/").split("/") if p]
        if len(parts) == 2 and parts[0] == "local":
            return [e for e in entries if e.get("name") in VikingURI.LISTABLE_SCOPES]
        return [e for e in entries if not is_storage_internal_name(str(e.get("name", "")))]

    async def _ls_entries(
        self,
        path: str,
        offset: int = 0,
        limit: Optional[int] = None,
        sort_by: Optional[str] = None,
        sort_order: str = "asc",
        filter_internal: bool = True,
        ctx: Optional[RequestContext] = None,
    ) -> List[Dict[str, Any]]:
        """List directory entries, filtering out internal directories.

        At account root (/local/{account}), uses LISTABLE_SCOPES whitelist.
        At other levels, uses the shared storage internal-name blacklist.
        """
        entries = await self._async_agfs.ls(
            path,
            offset=offset,
            limit=limit,
            sort_by=sort_by,
            sort_order=sort_order,
        )
        return self._filter_ls_entries(path, entries) if filter_internal else entries

    # ========== Directory Summary & Context File Operations ==========

    async def _read_directory_summary(
        self, uri: str, field: Literal["abstract", "overview"], ctx: Optional[RequestContext] = None
    ) -> str:
        """Read a fixed summary file from an already authorized, known directory."""
        real_ctx = self._ctx_or_default(ctx)
        if real_ctx.role == Role.GLOBAL:
            ctx = self.authorize_read(real_ctx, [uri])
            if ctx.data_access is not None:
                await self._ensure_access(f"{uri.rstrip('/')}/.{field}.md", ctx)
        path = self._uri_to_path(uri, ctx=ctx)
        try:
            raw = self._handle_agfs_read(await self._async_agfs.read(f"{path}/.{field}.md"))
            return body_for_preview(self._decode_bytes(raw))
        except AbstractOverviewFormatError as exc:
            logger.info(
                "Malformed directory %s for %s: %s",
                type(field).__name__,
                safe_uri_for_log(str(uri)),
                type(exc).__name__,
            )
        except Exception as exc:
            if not is_not_found_error(exc):
                mapped = map_exception(exc, resource=uri)
                if mapped is not None:
                    raise mapped from exc
                raise
        if field == "abstract":
            return f"# {uri} [Directory abstract is not ready]"
        return f"# {uri}\n\n[Directory overview is not ready]"

    async def abstract(
        self,
        uri: str,
        ctx: Optional[RequestContext] = None,
    ) -> str:
        """Read a directory's L0 summary or a file's stored L2 index abstract."""
        real_ctx = self._ctx_or_default(ctx)
        ctx = self.authorize_read(real_ctx, [uri])
        await self._ensure_access(uri, ctx)
        path = self._uri_to_path(uri, ctx=ctx)
        try:
            info = await self._async_agfs.stat(path)
        except Exception as exc:
            mapped = map_exception(exc, resource=uri)
            if mapped is not None:
                raise mapped from exc
            raise
        if not info.get("isDir", info.get("is_dir")):
            vector_store = self._get_vector_store()
            if vector_store is None:
                raise NotInitializedError("Vector store")
            records = await vector_store.get_strict(
                [vector_record_id(ctx.account_id, uri, level=2)], ctx=ctx
            )
            if not records or records[0].get("uri") != uri or records[0].get("level") != 2:
                raise NotFoundError(uri, "index", reason="The file may not have been indexed yet")
            abstract = records[0].get("abstract")
            if abstract is None:
                return ""
            if not isinstance(abstract, str):
                raise OpenVikingError("Stored index abstract must be a string", code="INTERNAL")
            return abstract
        return await self._read_directory_summary(uri, "abstract", ctx=ctx)

    async def overview(
        self,
        uri: str,
        ctx: Optional[RequestContext] = None,
    ) -> str:
        """Read directory's L1 overview (.overview.md).

        If the caller points to a file, its parent directory is used instead so
        the endpoint remains usable for both file and directory URIs.
        """
        real_ctx = self._ctx_or_default(ctx)
        ctx = self.authorize_read(real_ctx, [uri])
        await self._ensure_access(uri, ctx)
        path = self._uri_to_path(uri, ctx=ctx)
        try:
            info = await self._async_agfs.stat(path)
        except Exception as exc:
            mapped = map_exception(exc, resource=uri)
            if mapped is not None:
                raise mapped from exc
            raise
        if not info.get("isDir", info.get("is_dir")):
            parent_path = path.rsplit("/", 1)[0] or "/"
            parent_uri = self._path_to_uri(parent_path, ctx=ctx)
            logger.info(
                "content/overview: %s is a file, falling back to parent directory %s",
                safe_uri_for_log(str(uri)),
                safe_uri_for_log(str(parent_uri)),
            )
            return await self.overview(parent_uri, ctx=real_ctx)
        return await self._read_directory_summary(uri, "overview", ctx=ctx)

    async def write_context(
        self,
        uri: str,
        content: Union[str, bytes] = "",
        abstract: str = "",
        overview: str = "",
        content_filename: str = "content.md",
        is_leaf: bool = False,
        ctx: Optional[RequestContext] = None,
        *,
        lease_ref: Any = None,
    ) -> None:
        """Write context, preparing and authorizing its directory summaries together."""

        summaries = [
            (level, f"{uri}/{filename}", text)
            for level, filename, text in (
                (ContextLevel.ABSTRACT, ".abstract.md", abstract),
                (ContextLevel.OVERVIEW, ".overview.md", overview),
            )
            if text
        ]
        await self._ensure_access_many(
            [
                uri,
                *(summary_uri for _, summary_uri, _ in summaries),
                *([f"{uri}/{content_filename}"] if content else []),
            ],
            ctx,
            action=AclAction.WRITE,
        )
        path = self._uri_to_path(uri, ctx=ctx)

        try:
            await self._ensure_parent_dirs(path, ctx=ctx, lease_ref=lease_ref)
            try:
                # _pathlock_fs_ctx is supplied by VikingFS's _AccessMixin.
                fs_ctx = self._pathlock_fs_ctx(ctx, lease_ref)  # type: ignore[attr-defined]
                await self._async_agfs.mkdir(path, fs_ctx=fs_ctx)
            except Exception as e:
                if "exist" not in str(e).lower():
                    raise

            if content:
                content_uri = f"{uri}/{content_filename}"
                await self.write_file(content_uri, content, ctx=ctx, lease_ref=lease_ref)

            # Both summary files have already been authorized, and mkdir above
            # prepared their shared parent. Keep sanitization and write observers
            # in the same storage path used by ordinary file writes.
            for level, summary_uri, text in summaries:
                await self._write_file_content(
                    summary_uri,
                    render_abstract_overview(
                        level,
                        uri,
                        text,
                        {
                            "generated_by": {
                                "component": "VikingFS.write_context",
                                "trigger": "context_write",
                            },
                            **({"maintenance": "manual"} if level == ContextLevel.ABSTRACT else {}),
                        },
                    ),
                    ctx=ctx,
                    lease_ref=lease_ref,
                )

        except Exception as e:
            logger.debug("Failed to write %s: %s", safe_uri_for_log(str(uri)), type(e).__name__)
            raise IOError(f"Failed to write {uri}: {e}")
