# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Core filesystem operations mixin for VikingFS."""

import asyncio
import inspect
import math
import time
import uuid
from dataclasses import replace
from datetime import datetime, timezone
from typing import Any, Dict, List, Literal, Optional, Sequence, Union

from openviking.concurrency import FILE_TASK_CONCURRENCY, bounded_map
from openviking.core.namespace import (
    is_hidden_by_actor_peer_view,
    may_include_hidden_actor_peers,
    uri_parts,
)
from openviking.core.namespace_policy import is_system_uri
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
from openviking.storage.abstract_overview import ABSTRACT_OVERVIEW_FILENAMES
from openviking.storage.acl import AclAction, AclLevel, is_acl_uri
from openviking.storage.catalog import maintain_local_items
from openviking.storage.expr import And, Eq, PathScope, RawDSL
from openviking.storage.internal_names import is_storage_internal_name
from openviking.storage.vector_ids import is_vector_record_id, vector_record_id
from openviking.storage.viking_fs._base import (
    LS_ALL_NODES,
    _ensure_non_empty_search_query,
    _is_directory_not_empty_error,
    _TransferEntry,
    logger,
)
from openviking.utils.time_utils import format_iso8601, parse_iso_datetime
from openviking_cli.exceptions import (
    ConflictError,
    InvalidArgumentError,
    NotFoundError,
    PermissionDeniedError,
    ResourceExhaustedError,
)
from openviking_cli.utils.uri import VikingURI

_UNSET: Any = object()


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
        result = await self._async_agfs.write(path, data)
        emit_file_change(uri, ctx, "modified" if existed else "added" if existed is False else None)
        await self._notify_post_write(uri, ctx)
        return result

    async def _notify_post_write(
        self,
        uri: str,
        ctx: Optional[RequestContext],
        written_at_ms: Optional[int] = None,
    ) -> None:
        """Best-effort notification for optional product adapters.

        The storage write is already committed when this runs, so observer
        failures are logged and must not turn a successful write into an API
        failure. A disabled hook returns before reading the clock or doing I/O.
        """
        hook = getattr(self, "_post_write_hook", None)
        if hook is None:
            return
        if written_at_ms is None:
            written_at_ms = time.time_ns() // 1_000_000
        try:
            result = hook(uri, ctx, written_at_ms)
            if inspect.isawaitable(result):
                await result
        except Exception as _log_error:
            logger.info(
                "Post-write hook failed for %s error_type=%s",
                safe_uri_for_log(str(uri)),
                type(_log_error).__name__,
            )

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
        preserve_items: bool = False,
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
        OVPack sets ``preserve_items`` to reject replacement of a subtree with
        explicit local Item roots.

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
        uri_aliases: tuple[str, ...] = ()
        if not no_vector:
            uri, uri_aliases = await self._indexed_uri_scope(uri, ctx)
        guard_ctx = replace(ctx, bypass_acl=True)
        await self._ensure_access(uri, guard_ctx, action=AclAction.MANAGE)
        await self._ensure_access(uri, ctx, action=AclAction.WRITE)
        path = self._uri_to_path(uri, ctx=ctx)
        physical_uri = self._path_to_uri(path, ctx=ctx)
        target_uri = physical_uri
        index_uris = [physical_uri]
        logical_uri = "viking://" + "/".join(self._safe_uri_parts(uri))
        if (logical_uri != physical_uri or uri_aliases) and not no_vector:
            uses_local_index = getattr(self._get_vector_store(), "uses_local_index", None)
            if uses_local_index is not None and await uses_local_index(ctx):
                target_uri = logical_uri
                index_uris = list(dict.fromkeys((logical_uri, *uri_aliases, physical_uri)))
        await self._ensure_file_changes_allowed(index_uris, ctx, recursive=recursive)

        async def _delete_index_state() -> int:
            """Retire the vectors and Item declarations before removing the files."""
            vector_store = self._get_vector_store()
            if no_vector or vector_store is None:
                return 0
            if recursive and preserve_items:
                stored_uri, aliases = await self._indexed_uri_scope(uri, ctx)
                for index_uri in dict.fromkeys((*index_uris, stored_uri, *aliases)):
                    state = await maintain_local_items(
                        vector_store, {"op": "has_item_subtree", "uri": index_uri}, ctx
                    )
                    if state.get("has_items"):
                        raise ConflictError(
                            "OVPack cannot replace a subtree containing Item declarations.",
                            resource=uri,
                        )
            estimated_count = await vector_store.delete_uris(ctx, index_uris, recursive=recursive)
            if recursive and not preserve_items:
                for index_uri in index_uris:
                    await maintain_local_items(
                        vector_store, {"op": "delete_subtree", "uri": index_uri}, ctx
                    )
            return estimated_count

        async def _finish_missing_delete() -> Dict[str, Any]:
            """Clean orphan index records for an idempotent delete."""
            estimated_count = await _delete_index_state()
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
                for index_uri in index_uris:
                    await self._ensure_access(index_uri, ctx, action=AclAction.MANAGE)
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
                for index_uri in index_uris:
                    await self._ensure_access(index_uri, ctx, action=AclAction.MANAGE)
                    await self._ensure_descendant_access(index_uri, ctx, action=AclAction.MANAGE)
            estimated_count = await _delete_index_state()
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
            emit_file_change(target_uri, ctx, "deleted", is_dir=is_dir)
            if isinstance(result, dict):
                result["estimated_deleted_count"] = estimated_count
            else:
                result = {"estimated_deleted_count": estimated_count}
            return result
        finally:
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
        ``viking://upload`` — so cleanup avoids pointless ``delete_by_filter``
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
        return await self._async_agfs.rm(
            path,
            recursive=recursive,
            fs_ctx=self._pathlock_fs_ctx(ctx, lease_ref),
            auto_pathlock=auto_pathlock,
        )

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
        await self._ensure_copy_source_access(old_uri, recursive=recursive, ctx=ctx)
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

        await self._ensure_transfer_parent_directory(new_path, new_uri, operation="cp")
        await self._ensure_file_changes_allowed([new_uri], ctx, recursive=is_dir)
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
                    old_uri, new_uri, is_dir=is_dir, move=False, ctx=ctx
                )
            prepared_vectors = None
            if maintain_vectors:
                prepared_vectors = await self._prepare_vector_store_uris(
                    old_uri,
                    new_uri,
                    recursive=is_dir,
                    ctx=copy_ctx,
                    **(
                        {
                            "source_uris": [entry.source_uri for entry in manifest],
                            "source_expected_levels": {
                                entry.source_uri: {0, 1} if entry.is_dir else {2}
                                for entry in manifest
                            },
                        }
                        if is_dir
                        else {}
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
                manifest=manifest,
            )
            vector_result = None
            if prepared_vectors is not None:
                try:
                    vector_result = await self._copy_vector_store_uris(
                        prepared_vectors,
                        ctx=copy_ctx,
                    )
                except Exception:
                    try:
                        await self._cleanup_transfer_target(
                            new_path, is_dir=is_dir, ctx=copy_ctx, lease_ref=lease
                        )
                    except Exception as _log_error:
                        logger.info(
                            "Failed to clean copy target %s error_type=%s",
                            safe_uri_for_log(str(new_uri)),
                            type(_log_error).__name__,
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
            if vector_result is not None:
                result["vectors"] = {
                    "scanned": vector_result.scanned,
                    "written": vector_result.written,
                    "deleted": vector_result.deleted,
                    "restored": vector_result.restored,
                    "batches": vector_result.batches,
                }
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
            await self._async_agfs.pathlock_release(lease)

    async def _ensure_transfer_target_type(self, path: str, uri: str, *, is_dir: bool) -> bool:
        """Allow overwrite/merge, but never replace a file with a directory or vice versa."""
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

    async def _prepare_transfer_entries(
        self,
        old_uri: str,
        new_uri: str,
        *,
        is_dir: bool,
        move: bool,
        ctx: Optional[RequestContext],
        source_only: bool = False,
        use_directory_listing: bool = False,
    ) -> tuple[_TransferEntry, ...]:
        """Validate all affected entries under the lease before the first content write."""
        entries: List[_TransferEntry] = []
        # Copy ACLs were checked under the lease; retain per-path namespace guards.
        guard_ctx = ctx if move else replace(self._ctx_or_default(ctx), bypass_acl=True)

        async def visit(
            source: str,
            target: str,
            directory: bool,
            *,
            source_listed: bool = False,
            target_parent_exists: bool = True,
        ) -> None:
            source_path = self._uri_to_path(source, ctx=ctx)
            if not source_listed:
                stat = await self._async_agfs.stat(source_path)
                if bool(stat.get("isDir", False)) != directory:
                    raise InvalidArgumentError(f"transfer source type changed: {source}")
            if move:
                if directory or source != old_uri:
                    await self._ensure_access(source, ctx, action=AclAction.MANAGE)
            if not move or source != old_uri:
                await self._ensure_copy_source_access(source, recursive=directory, ctx=guard_ctx)
            target_path = self._uri_to_path(target, ctx=ctx)
            target_exists = False
            if not source_only:
                await self._ensure_access(target, guard_ctx, action=AclAction.WRITE)
                if target_parent_exists:
                    target_exists = await self._ensure_transfer_target_type(
                        target_path, target, is_dir=directory
                    )
            entries.append(
                _TransferEntry(source, target, source_path, target_path, directory, target_exists)
            )
            if directory:
                # Match the copy traversal exactly; user content can use names
                # that the namespace listing API hides, such as tasks/_system.
                for entry in await self._async_agfs.ls(source_path):
                    name = entry.get("name", "")
                    if not name or name in (".", ".."):
                        continue
                    await visit(
                        f"{source.rstrip('/')}/{name}",
                        f"{target.rstrip('/')}/{name}",
                        bool(entry.get("isDir", False)),
                        source_listed=use_directory_listing,
                        # Both trees are leased. A missing destination directory
                        # also establishes that its descendants are absent.
                        target_parent_exists=not use_directory_listing or target_exists,
                    )

        await visit(old_uri, new_uri, is_dir)
        return tuple(entries)

    async def _ensure_copy_source_access(
        self,
        uri: str,
        *,
        recursive: bool,
        ctx: Optional[RequestContext],
    ) -> None:
        """Require a copy source to stay inside the caller's visible data view."""
        await self._ensure_access(uri, ctx)
        real_ctx = self._ctx_or_default(ctx)
        canonical_uri = uri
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
        if real_ctx.role != Role.ROOT and uri_parts(canonical_uri) in (
            [],
            ["user"],
            ["resources"],
            ["temp"],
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

    async def _pending_item_move(self, source: str, target: str, ctx: RequestContext):
        if is_system_uri(source):
            return None
        result = await maintain_local_items(
            self._get_vector_store(),
            {"op": "pending_move", "from_uri": source, "to_uri": target},
            ctx,
        )
        return result.get("pending_cleanup")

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
        The source stays in place until its index update has committed.
        """
        from openviking.storage.viking_fs._local_move import LocalItemMove

        ctx = self._ctx_or_default(ctx)
        old_uri, old_aliases = await self._indexed_uri_scope(
            self._normalize_transfer_uri(old_uri), ctx
        )
        new_uri, new_aliases = await self._indexed_uri_scope(
            self._normalize_transfer_uri(new_uri), ctx
        )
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
            receipt = await self._pending_item_move(old_uri, new_uri, ctx)
            if receipt is None or receipt["phase"] != "committed":
                raise FileNotFoundError(f"mv source not found: {old_uri}") from exc
            is_dir = receipt["is_dir"]

        if is_dir:
            await self._ensure_access(old_uri, ctx, action=AclAction.MANAGE)
        await self._ensure_file_changes_allowed(
            [old_uri, *old_aliases, new_uri, *new_aliases], ctx, recursive=is_dir
        )
        await self._ensure_transfer_parent_directory(new_path, new_uri, operation="mv")
        await self._ensure_transfer_target_type(new_path, new_uri, is_dir=is_dir)

        if not is_dir:
            if new_uri.rstrip("/") != new_uri:
                raise InvalidArgumentError(
                    f"mv destination for a file must include the target file name: {new_uri}",
                    details={"from_uri": old_uri, "to_uri": new_uri},
                )
            try:
                destination_stat = await self._async_agfs.stat(new_path)
            except Exception as exc:
                if not is_not_found_error(exc):
                    mapped = map_exception(exc, resource=new_uri)
                    if mapped is not None:
                        raise mapped from exc
                    raise
            else:
                if isinstance(destination_stat, dict) and destination_stat.get("isDir", False):
                    raise InvalidArgumentError(
                        f"mv destination for a file must include the target file name: {new_uri}",
                        details={"from_uri": old_uri, "to_uri": new_uri},
                    )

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
            remove_catalog_source = is_dir and (
                vector_mode == "delete_source" or is_system_uri(new_uri)
            )
            vector_store = self._get_vector_store()
            source_aliases = tuple(
                sorted({*old_aliases, self._path_to_uri(old_path, ctx=ctx)} - {old_scope})
            )
            target_aliases = tuple(
                sorted({*new_aliases, self._path_to_uri(new_path, ctx=ctx)} - {new_scope})
            )
            move_paths = {
                "from_uri": old_uri,
                "to_uri": new_uri,
                "from_uri_aliases": source_aliases,
                "to_uri_aliases": target_aliases,
            }
            validation = (
                await maintain_local_items(vector_store, {"op": "validate_move", **move_paths}, ctx)
                if not is_system_uri(old_uri)
                else {}
            )
            receipt = validation.get("pending_cleanup")
            if receipt is not None:
                previous_target = "viking:/" + receipt["to_uri"]
                interrupted = LocalItemMove(
                    self,
                    old_uri,
                    previous_target,
                    is_dir,
                    receipt["operation_id"],
                    ctx,
                    lease,
                    source_aliases=source_aliases,
                )
                if self._uri_to_path(previous_target, ctx=ctx) != new_path:
                    await interrupted.retire_replaced_source(
                        receipt, source_redeclared=validation["source_redeclared"]
                    )
                elif receipt["phase"] == "committed":
                    deleted = await interrupted.finish(receipt)
                    emit_file_change(
                        new_uri, ctx, "modified", old_uri=old_uri, is_dir=is_dir, operation="move"
                    )
                    return {
                        "operation_id": receipt["operation_id"],
                        "operation": "move",
                        "from": old_uri,
                        "to": new_uri,
                        "recursive": is_dir,
                        "phase": "completed",
                        "files_created": 0,
                        "files_deleted": deleted,
                    }
                else:
                    await interrupted.rollback()
                validation = await maintain_local_items(
                    vector_store, {"op": "validate_move", **move_paths}, ctx
                )

            has_items = bool(validation.get("has_items"))
            manifest = await self._prepare_transfer_entries(
                old_uri,
                new_uri,
                is_dir=is_dir,
                move=True,
                ctx=ctx,
                use_directory_listing=has_items,
            )
            item_move = (
                LocalItemMove(
                    self,
                    old_uri,
                    new_uri,
                    is_dir,
                    operation_id,
                    ctx,
                    lease,
                    source_aliases=source_aliases,
                    target_aliases=target_aliases,
                )
                if has_items
                else None
            )
            uris_to_move = [entry.source_uri for entry in manifest]
            prepared_vectors = None
            if vector_mode == "transfer" or (
                item_move is not None and vector_mode == "delete_source"
            ):
                prepared_vectors = await self._prepare_vector_store_uris(
                    old_uri,
                    new_uri,
                    recursive=is_dir,
                    ctx=ctx,
                    source_aliases=source_aliases,
                    target_aliases=target_aliases,
                    move=vector_mode == "transfer",
                    **(
                        {
                            "source_uris": uris_to_move,
                            "source_expected_levels": {
                                entry.source_uri: {0, 1} if entry.is_dir else {2}
                                for entry in manifest
                            },
                            "manifest": manifest,
                            "source_items": tuple(
                                "viking:/" + uri for uri in validation.get("source_items", ())
                            ),
                            "target_items": tuple(
                                "viking:/" + uri for uri in validation.get("target_items", ())
                            ),
                        }
                        if is_dir
                        else {}
                    ),
                )

            vector_result = None
            if item_move is not None:
                item_targets = prepared_vectors.item_targets if prepared_vectors is not None else {}
                if item_targets:
                    await maintain_local_items(
                        vector_store,
                        {"op": "validate_move", **move_paths, "item_targets": item_targets},
                        ctx,
                    )

                async def commit_item_move(
                    delete_ids: list[str], target_records: list[dict]
                ) -> None:
                    await item_move.catalog(
                        "move_subtree",
                        delete_ids=delete_ids,
                        target_records=target_records,
                        **({"item_targets": item_targets} if item_targets else {}),
                    )

                try:
                    files_created = await item_move.prepare_files(
                        manifest, copy_semantic_sidecars=copy_semantic_sidecars
                    )
                    if vector_mode == "transfer":
                        if prepared_vectors is None:
                            raise RuntimeError(
                                "Local Item move requires a prepared vector transfer"
                            )
                        vector_result = await self._update_vector_store_uris(
                            prepared_vectors,
                            ctx=ctx,
                            restore_acl=restore_acl,
                            commit_item_move=commit_item_move,
                        )
                    elif vector_mode in ("delete_source", "none"):
                        delete_ids = (
                            [str(row["id"]) for row in prepared_vectors.source_records]
                            if prepared_vectors is not None
                            else []
                        )
                        await commit_item_move(delete_ids, [])
                    else:
                        raise ValueError(f"unsupported move vector mode: {vector_mode}")
                except BaseException:
                    try:
                        await item_move.rollback()
                    except Exception as error:
                        logger.error(
                            "Item move recovery is pending error_type=%s", type(error).__name__
                        )
                    raise
                await item_move.finish()
            else:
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

                try:
                    if vector_mode == "transfer":
                        if prepared_vectors is not None:
                            vector_result = await self._update_vector_store_uris(
                                prepared_vectors,
                                ctx=ctx,
                                **({"restore_acl": restore_acl} if restore_acl is not None else {}),
                            )
                    elif vector_mode == "delete_source":
                        uses_local_index = getattr(vector_store, "uses_local_index", None)
                        if uses_local_index is not None and await uses_local_index(ctx):
                            await vector_store.delete_uris(
                                ctx,
                                list(dict.fromkeys((old_scope, *source_aliases))),
                                recursive=is_dir,
                            )
                        else:
                            await self._delete_from_vector_store(uris_to_move, ctx=ctx)
                    elif vector_mode != "none":
                        raise ValueError(f"unsupported move vector mode: {vector_mode}")
                except Exception:
                    try:
                        await self._cleanup_transfer_target(
                            new_path, is_dir=is_dir, ctx=ctx, lease_ref=lease
                        )
                    except Exception as _log_error:
                        logger.info(
                            "Failed to clean move target %s error_type=%s",
                            safe_uri_for_log(str(new_uri)),
                            type(_log_error).__name__,
                        )
                    raise

                # Old mv semantics: source deletion is the last step, with no copy-back on failure.
                await self._async_agfs.rm(
                    old_path, recursive=is_dir, fs_ctx=self._pathlock_fs_ctx(ctx, lease)
                )
            if remove_catalog_source and item_move is None:
                await maintain_local_items(
                    vector_store, {"op": "delete_subtree", "uri": old_uri}, ctx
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
            emit_file_change(
                new_uri, ctx, "modified", old_uri=old_uri, is_dir=is_dir, operation="move"
            )
            if is_dir and vector_result is not None:
                report_indexed_descendant_moves(manifest, old_uri, ctx)
            return result
        finally:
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
                if copy_semantic_sidecars or name not in ABSTRACT_OVERVIEW_FILENAMES:
                    file_jobs.append(entry)
                continue
            # Tree acquisition may already have created the target to hold its lock.
            try:
                stat = await self._async_agfs.stat(entry.target_path)
            except Exception as exc:
                if not is_not_found_error(exc):
                    raise
                await self._async_agfs.mkdir(entry.target_path, fs_ctx=fs_ctx)
            else:
                if not stat.get("isDir", False):
                    raise InvalidArgumentError(
                        f"transfer target is not a directory: {entry.target_uri}"
                    )
            copied_directories += 1

        async def copy_file(entry: _TransferEntry) -> int:
            worker_fs_ctx = self._pathlock_fs_ctx(ctx, lease_ref)
            if entry.is_sidecar:
                raw = await self._async_agfs.cat(entry.source_path, fs_ctx=worker_fs_ctx)
                await self._async_agfs.write(
                    entry.target_path,
                    entry.rewrite_sidecar(raw, transfer_source_uri, transfer_target_uri),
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

    async def stat(
        self,
        uri: str,
        ctx: Optional[RequestContext] = None,
        skip_count: bool = False,
        include_lock_status: bool = False,
        include_vector_fields: bool = True,
        *,
        permission: Any = _UNSET,
    ) -> Dict[str, Any]:
        """
        File/directory information.

        example: {'name': 'resources', 'size': 128, 'mode': 2147484141, 'modTime': '2026-02-10T21:26:02.934376379+08:00', 'isDir': True, 'count': 42, 'meta': {'Name': 'localfs', 'Type': 'local', 'Content': {'local_path': '...'}}}

        Extra fields:
            access (str): The caller's effective read/write/manage level, or container
                for a directory that can only be traversed.
            isLocked (bool): When ``include_lock_status`` is True, whether the
                path is currently held by a path lock
                (either the path itself or any ancestor directory). Returns
                False when the pathlock system is not enabled or the lookup
                fails.
            id (str): For files (non-directories), the deterministic VikingDB
                vector record primary key (level 2), computed as
                ``md5(f"{account_id}:{uri}")``. This matches the ID used in the
                vector collection so callers can cross-reference without an
                extra lookup. Not present for directories (which may have
                multiple records across L0/L1/L2 levels).
            count (int): For directories, the number of visible level-2 vector
                records under this directory (including subdirectories). For
                files, this field is not included.

        Args:
            uri: Viking URI, or a 32-char hex vector record id (resolves to URI via vector store)
            ctx: Request context
            skip_count: If True, skip the vector_store.count() call for directories.
                Use this when the count field is not needed (e.g. in grep) to avoid
                an extra VikingDB API call.
            include_lock_status: If True, include ``isLocked`` in the result.
                Leave disabled for internal metadata checks to avoid the extra
                PathLock filesystem lookup.
        """
        real_ctx = self._ctx_or_default(ctx)
        uri = await self.resolve_uri(uri, real_ctx)
        ctx = self.authorize_read(real_ctx, [uri])
        real_ctx = ctx
        if permission is _UNSET:
            permission = await self._ensure_traversable(uri, ctx)
        path = self._uri_to_path(uri, ctx=ctx)
        try:
            result = await self._async_agfs.stat(path)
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
            if include_lock_status:
                result["isLocked"] = await self._is_path_locked_async(path)
            # Add deterministic vector record id for files (level 2).
            # This matches the ID used in VikingDB so callers can cross-reference
            # vector records without an extra lookup.
            if include_vector_fields and not result.get("isDir", False):
                result["id"] = vector_record_id(real_ctx.account_id, uri, level=2)
            # Add count for directories if vector store available
            if include_vector_fields and not skip_count and result.get("isDir", False):
                try:
                    vector_store = self._get_vector_store()
                    if vector_store:
                        if not may_include_hidden_actor_peers(uri, real_ctx):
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
                    logger.info("Failed to count nodes for directory stat: %s", type(e).__name__)
        return result

    async def exists(self, uri: str, ctx: Optional[RequestContext] = None) -> bool:
        """Check whether a URI is physically present in the caller's namespace.

        Resource ACLs control access to content, not namespace occupancy.  In
        particular, auto-naming must not treat an occupied but unreadable URI
        as available.  Namespace isolation still applies to private user,
        actor-peer, upload, and internal paths.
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
        return await self._agfs_path_exists(self._uri_to_path(uri, ctx=ctx))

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

        if not force_fs:
            remote_result = await self._try_glob_vikingdb(
                pattern=pattern,
                uri=uri,
                node_limit=node_limit,
                return_entries=return_entries,
                extra_fields=aug_fields,
                tag_filter=tag_filter,
                ctx=ctx,
            )
            if remote_result is not None:
                return remote_result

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

                async def _stat_entry(
                    entry_uri: str, entry: Dict[str, Any], permission: AclLevel
                ) -> Dict[str, Any]:
                    try:
                        entry_stat = await self.stat(
                            entry_uri, ctx=ctx, skip_count=True, permission=permission
                        )
                    except NotFoundError:
                        name = entry.get("name") or entry["path"].rsplit("/", 1)[-1]
                        entry_stat = {
                            "uri": entry_uri,
                            "name": name,
                            "isDir": bool(entry.get("is_dir", False)),
                        }
                    entry_stat.setdefault("uri", entry_uri)
                    return entry_stat

                matches.extend(
                    await asyncio.gather(
                        *(
                            _stat_entry(entry_uri, entry, permission)
                            for entry_uri, _, entry, permission in allowed_page
                        )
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

        if not await self._collection_has_glob_uri_field(vector_store, ctx):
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

    async def _collection_has_glob_uri_field(self, vector_store: Any, ctx: RequestContext) -> bool:
        try:
            if not hasattr(vector_store, "get_collection_meta"):
                return False
            meta = await vector_store.get_collection_meta(ctx=ctx)
            fields = meta.get("Fields", []) if isinstance(meta, dict) else []
            return any(
                field.get("FieldName") == "uri" for field in fields if isinstance(field, dict)
            )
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
    ) -> List[str]:
        fields = list(_REMOTE_GLOB_OUTPUT_FIELDS)
        if return_entries:
            for field in _REMOTE_GLOB_ENTRY_FIELDS:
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
    ) -> List[Dict[str, Any]]:
        seen: set[str] = set()
        entries: List[Dict[str, Any]] = []
        for record in records:
            if not isinstance(record, dict):
                continue
            entry_uri = record.get("uri")
            if not isinstance(entry_uri, str) or not entry_uri:
                continue
            entry_uri = _normalize_uri_for_glob(entry_uri)
            if entry_uri in seen:
                continue
            seen.add(entry_uri)

            level = record.get("level")
            is_dir = level != 2 if level is not None else bool(record.get("isDir", False))
            name = record.get("name") or entry_uri.rstrip("/").rsplit("/", 1)[-1]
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

            entry = dict(record)
            entry["uri"] = entry_uri
            entry["name"] = entry.get("name") or name
            entry["isDir"] = bool(is_dir)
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
                    stat = await self.stat(
                        entry_uri,
                        ctx=ctx,
                        skip_count=True,
                        permission=permissions.get(entry_uri, _UNSET),
                    )
                except Exception:
                    return
                stat.update({k: v for k, v in entry.items() if v is not None})
                entry.clear()
                entry.update(stat)

            await asyncio.gather(*(_stat_missing(entry) for entry in missing))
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
        vector_store = self._get_vector_store()
        if vector_store is None:
            return
        try:
            abstracts = await vector_store.get_l2_abstracts_by_uris(
                list(dict.fromkeys(entry["uri"] for entry in file_entries)),
                ctx=real_ctx,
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
                await self._batch_fetch_abstracts(summary_entries, abs_limit, ctx=ctx)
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
            if "tags" in entry and entry.get("access") != "container":
                item["tags"] = entry["tags"]
            result.append(item)

        visible_entries = [entry for entry in result if entry.get("access") != "denied"]
        if load_abstract:
            await self._batch_fetch_abstracts(visible_entries, abs_limit, ctx=ctx)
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
                content = await sanitizer.sanitize_for_write(content, ctx=ctx, uri=uri)
            content = content.encode("utf-8")

        path = self._uri_to_path(uri, ctx=ctx)
        existed = await file_exists_before(self, path)
        await self._async_agfs.write(
            path,
            content,
            fs_ctx=self._pathlock_fs_ctx(ctx, lease_ref),
            auto_pathlock=auto_pathlock,
        )
        emit_file_change(uri, ctx, "modified" if existed else "added" if existed is False else None)
        await self._notify_post_write(uri, ctx)

    async def _read_bytes(
        self,
        uri: str,
        ctx: RequestContext,
        *,
        max_bytes: Optional[int] = None,
    ) -> bytes:
        """Read bytes for a URI already resolved and authorized for ``ctx``."""
        path = self._uri_to_path(uri, ctx=ctx)
        if max_bytes is not None:
            try:
                stat = await self._async_agfs.stat(path)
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
    ) -> str:
        """Read single file, optionally sliced by line range."""
        text = self._decode_bytes(await self.read_file_bytes(uri, ctx=ctx))
        if offset == 0 and limit == -1:
            return text
        lines = text.splitlines(keepends=True)
        sliced = lines[offset:] if limit == -1 else lines[offset : offset + limit]
        return "".join(sliced)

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
        await self._async_agfs.write(
            path,
            content,
            fs_ctx=self._pathlock_fs_ctx(ctx, lease_ref),
            auto_pathlock=auto_pathlock,
        )
        emit_file_change(uri, ctx, "modified" if existed else "added" if existed is False else None)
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
        written_at_ms: Optional[int] = None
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
            await self._async_agfs.write(
                path,
                final_content,
                fs_ctx=fs_ctx,
            )
            emit_file_change(
                uri, ctx, "modified" if existed else "added" if existed is False else None
            )
            if getattr(self, "_post_write_hook", None) is not None:
                written_at_ms = time.time_ns() // 1_000_000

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
        if written_at_ms is not None:
            await self._notify_post_write(uri, ctx, written_at_ms)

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
            if need_count and is_dir and vector_store and entry_uri:
                try:
                    if not may_include_hidden_actor_peers(entry_uri, real_ctx):
                        entry["count"] = await vector_store.count(
                            filter=And(
                                [
                                    PathScope("uri", entry_uri, depth=-1),
                                    Eq("level", 2),
                                ]
                            ),
                            ctx=real_ctx,
                        )
                except Exception as e:
                    logger.debug(
                        "Failed to count nodes for %s: %s",
                        safe_uri_for_log(str(entry_uri)),
                        type(e).__name__,
                    )

        if need_locked and lock_paths:
            for i, path in lock_paths:
                try:
                    entries[i]["isLocked"] = await self._is_path_locked_async(path)
                except Exception:
                    entries[i]["isLocked"] = False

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

        await self._copy_file_through_vikingfs(from_uri, to_uri, ctx=ctx)
        await self._async_agfs.rm(from_path)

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
        await self._async_agfs.cp(
            src_path,
            dst_path,
            recursive=True,
            fs_ctx=fs_ctx or {"account_id": self._ctx_or_default(ctx).account_id},
            allow_same_mount_fast_path=True,
        )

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
