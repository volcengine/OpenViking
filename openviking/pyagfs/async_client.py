# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Async adapter for the synchronous AGFS client."""

from __future__ import annotations

import asyncio
import logging
import weakref
from collections.abc import Iterator
from threading import Lock
from typing import Any, BinaryIO, Callable, ClassVar, Dict, List, Tuple, TypeVar, Union

from openviking.service.task.tracker_concurrency import run_to_completion
from openviking.storage.errors import InvalidPathLockRequestError

from .leader import LeaderCandidate, leader_candidate
from .protocols import AGFSSyncClientProtocol, CacheRuntimeHandleProtocol

_SYSTEM_ACCOUNT_ID = "_system"
_T = TypeVar("_T")
_MutationObserver = Callable[[str, Tuple[str, ...]], None]
_MutationObserverEntry = tuple[
    weakref.ReferenceType[Any],
    weakref.ReferenceType[Any] | None,
    _MutationObserver,
]
_logger = logging.getLogger(__name__)


def fs_ctx_from_agfs_path(path: str) -> Dict[str, str]:
    """Derive a stable FsContext from an absolute AGFS path.

    `/local/{account_id}/...` paths use their path-scoped account to match
    VikingFS URI conversion. Plugin/system paths do not encode a tenant, so
    they use the reserved system account key instead of running without ctx.
    """
    parts = path.strip("/").split("/")
    if len(parts) >= 2 and parts[0] == "local" and parts[1]:
        return {"account_id": parts[1]}
    return {"account_id": _SYSTEM_ACCOUNT_ID}


def _fs_ctx_or_default(path: str, fs_ctx: Dict[str, str] | None) -> Dict[str, str]:
    """Return explicit FsContext when present, otherwise derive it from path."""
    return fs_ctx if fs_ctx is not None else fs_ctx_from_agfs_path(path)


def _fs_ctx_with_auto_pathlock(
    path: str,
    fs_ctx: Dict[str, str] | None,
    auto_pathlock: bool,
) -> Dict[str, str]:
    """Return FsContext with optional auto PathLock bypass for unlocked calls.

    Args:
        path: AGFS path used to derive a default context when ``fs_ctx`` is absent.
        fs_ctx: Optional caller-provided context.
        auto_pathlock: Whether PathLockWrappedFS should acquire locks automatically.

    Returns:
        A copied FsContext. Existing ``lease_ref`` takes precedence and keeps wrapper
        lease validation enabled; otherwise ``auto_pathlock=False`` disables auto-locking.
    """
    ctx = dict(_fs_ctx_or_default(path, fs_ctx))
    if ctx.get("lease_ref"):
        ctx.pop("disable_auto_pathlock", None)
    elif not auto_pathlock:
        ctx["disable_auto_pathlock"] = "true"
    return ctx


def local_account_id_from_agfs_path(path: str) -> str | None:
    """Extract the account_id from `/local/{account_id}/...`, or None for non-local paths."""
    parts = path.strip("/").split("/")
    if len(parts) >= 2 and parts[0] == "local" and parts[1]:
        return parts[1]
    return None


def encryption_account_id_from_agfs_path(path: str) -> str:
    """Return the account_id used by the encryption layer for this AGFS path."""
    return fs_ctx_from_agfs_path(path)["account_id"]


def ensure_same_encryption_account(src_path: str, dst_path: str) -> None:
    """Reject AGFS moves/copies across encryption-account domains."""
    src_account = encryption_account_id_from_agfs_path(src_path)
    dst_account = encryption_account_id_from_agfs_path(dst_path)
    if src_account != dst_account:
        raise ValueError(
            f"cross-account AGFS move/copy is not supported: {src_account!r} -> {dst_account!r}"
        )


class AsyncAGFSClient:
    """Run blocking AGFS binding client operations off the event loop.

    This is a thin adapter over ``RAGFSBindingClient``. Blocking methods use a
    worker thread; native async methods, currently PathLock acquisition, run
    without occupying that shared executor.
    """

    _mutation_observers: ClassVar[dict[int, list[_MutationObserverEntry]]] = {}
    _mutation_observers_lock: ClassVar[Lock] = Lock()

    def __init__(self, client: AGFSSyncClientProtocol):
        self._client = client
        self._cache_runtimes: dict[str, CacheRuntimeHandleProtocol] = {}
        self._cache_runtime_lock = Lock()

    def add_mutation_observer(self, observer: _MutationObserver) -> None:
        """Observe mutations through wrappers sharing this underlying AGFS client.

        Bound methods are stored as weak references to both the owner and this
        adapter. The unbound function stays strongly referenced, so a temporary
        bound-method object cannot be collected immediately after registration.
        """
        owner = getattr(observer, "__self__", None)
        function = getattr(observer, "__func__", observer)
        owner_ref = weakref.ref(owner) if owner is not None else None
        wrapper_ref = weakref.ref(self)
        client_id = id(self._client)
        with self._mutation_observers_lock:
            observers = self._mutation_observers.setdefault(client_id, [])
            live: list[_MutationObserverEntry] = []
            for entry in observers:
                existing_wrapper = entry[0]()
                existing_owner = entry[1]() if entry[1] is not None else None
                if existing_wrapper is None or (entry[1] is not None and existing_owner is None):
                    continue
                live.append(entry)
                if existing_wrapper._client is not self._client or entry[2] is not function:
                    continue
                if (owner is None and entry[1] is None) or (
                    owner is not None and existing_owner is owner
                ):
                    self._mutation_observers[client_id] = live
                    return
            live.append((wrapper_ref, owner_ref, function))
            self._mutation_observers[client_id] = live

    @classmethod
    def _notify_mutation(cls, client: AGFSSyncClientProtocol, operation: str, *paths: str) -> None:
        """Notify cache observers without letting observer failures affect I/O."""
        client_id = id(client)
        with cls._mutation_observers_lock:
            entries = list(cls._mutation_observers.get(client_id, ()))
            if not entries:
                return
            live: list[_MutationObserverEntry] = []
            callbacks: list[_MutationObserver] = []
            changed = False
            for entry in entries:
                wrapper = entry[0]()
                owner = entry[1]() if entry[1] is not None else None
                if wrapper is None or wrapper._client is not client:
                    changed = True
                    continue
                if entry[1] is not None and owner is None:
                    changed = True
                    continue
                live.append(entry)
                callback = entry[2].__get__(owner) if owner is not None else entry[2]
                callbacks.append(callback)
            # Keep the registry mutation and callback snapshot under one lock;
            # otherwise a concurrent registration can be overwritten by this
            # notification's stale list.
            if changed:
                if live:
                    cls._mutation_observers[client_id] = live
                else:
                    cls._mutation_observers.pop(client_id, None)
        for callback in callbacks:
            try:
                callback(operation, tuple(paths))
            except Exception as exc:
                _logger.debug("AGFS mutation observer failed: %s", type(exc).__name__)

    def cache_runtime(self, instance: str = "default") -> CacheRuntimeHandleProtocol:
        """Return the configured cache Runtime selected by instance.

        Pass the owning component's configured instance name. Omitting
        ``instance`` uses ``default``; an unknown configured name raises
        ``ValueError``.
        """
        with self._cache_runtime_lock:
            runtime = self._cache_runtimes.get(instance)
            if runtime is None:
                runtime = self._client.cache_runtime(instance)
                self._cache_runtimes[instance] = runtime
            return runtime

    def leader_candidate(
        self,
        key: str,
        holder_id: str,
        *,
        ttl_secs: float,
        renew_interval_secs: float,
        retry_interval_secs: float,
    ) -> LeaderCandidate:
        """Create a leader candidate whose terms expose only a stop event."""
        return leader_candidate(
            self._client,
            key=key,
            holder_id=holder_id,
            ttl_secs=ttl_secs,
            renew_interval_secs=renew_interval_secs,
            retry_interval_secs=retry_interval_secs,
        )

    async def revision_allocate(self, key: str) -> int:
        """Reserve a revision without publishing it."""
        return await self._client.revision_allocate_async(key)

    async def revision_publish(self, key: str, revision: int) -> int:
        """Publish persisted work; returns the maximum published revision."""
        return await self._client.revision_publish_async(key, revision)

    async def revision_latest(self, key: str) -> int:
        """Read the maximum published revision, or zero for an unseen key."""
        return await self._client.revision_latest_async(key)

    async def run(self, method_name: str, /, *args: Any, **kwargs: Any) -> Any:
        """Run a sync method off-thread, settling I/O before propagating cancellation."""
        method = getattr(self._client, method_name)
        try:
            return await run_to_completion(lambda: asyncio.to_thread(method, *args, **kwargs))
        except TypeError as exc:
            message = str(exc)
            if "ctx" not in kwargs or "unexpected keyword argument 'ctx'" not in message:
                raise
            kwargs.pop("ctx")
            return await run_to_completion(lambda: asyncio.to_thread(method, *args, **kwargs))

    async def ls(
        self,
        path: str = "/",
        *,
        offset: int = 0,
        limit: int | None = None,
        sort_by: str | None = None,
        sort_order: str = "asc",
        fs_ctx: Dict[str, str] | None = None,
    ) -> List[Dict[str, Any]]:
        """Return a sorted directory range."""
        kwargs: Dict[str, Any] = {}
        if offset:
            kwargs["offset"] = offset
        if limit is not None:
            kwargs["limit"] = limit
        if sort_by is not None:
            kwargs["sort_by"] = sort_by
            kwargs["sort_order"] = sort_order
        resolved_ctx = _fs_ctx_or_default(path, fs_ctx)
        return await run_to_completion(
            lambda: self._client.ls_async(path, ctx=resolved_ctx, **kwargs)
        )

    async def read(
        self,
        path: str,
        offset: int = 0,
        size: int = -1,
        stream: bool = False,
        *,
        fs_ctx: Dict[str, str] | None = None,
    ) -> Any:
        resolved_ctx = _fs_ctx_or_default(path, fs_ctx)
        return await run_to_completion(
            lambda: self._client.read_async(
                path, offset=offset, size=size, stream=stream, ctx=resolved_ctx
            )
        )

    async def read_each(self, paths: List[str], handle: Callable[[int, Any], _T]) -> List[_T]:
        """Read whole files in one worker thread and hand each to ``handle`` there.

        ``handle`` gets the index of the file and its content, or the error that
        reading it raised.
        """

        def read_all() -> List[_T]:
            results: List[_T] = []
            for index, path in enumerate(paths):
                try:
                    try:
                        content = self._client.read(path, ctx=_fs_ctx_or_default(path, None))
                    except TypeError as exc:
                        if "unexpected keyword argument 'ctx'" not in str(exc):
                            raise
                        content = self._client.read(path)
                except Exception as exc:
                    content = exc
                results.append(handle(index, content))
            return results

        return await run_to_completion(lambda: asyncio.to_thread(read_all))

    async def cat(
        self,
        path: str,
        offset: int = 0,
        size: int = -1,
        stream: bool = False,
        *,
        fs_ctx: Dict[str, str] | None = None,
    ) -> Any:
        resolved_ctx = _fs_ctx_or_default(path, fs_ctx)
        return await run_to_completion(
            lambda: self._client.cat_async(
                path, offset=offset, size=size, stream=stream, ctx=resolved_ctx
            )
        )

    async def write(
        self,
        path: str,
        data: Union[bytes, Iterator[bytes], BinaryIO],
        max_retries: int = 3,
        *,
        fs_ctx: Dict[str, str] | None = None,
        auto_pathlock: bool = True,
    ) -> str:
        """Write file content to AGFS.

        1. Automatic PathLock is enabled by default to prevent data conflicts in concurrent scenarios.
        2. If automatic PathLock is disabled, the caller must assess the possible data conflict risk.
        """
        ctx = _fs_ctx_with_auto_pathlock(path, fs_ctx, auto_pathlock)
        try:
            return await run_to_completion(
                lambda: self._client.write_async(path, data, max_retries, ctx=ctx)
            )
        finally:
            self._notify_mutation(self._client, "write", path)

    async def append(
        self,
        path: str,
        data: Union[bytes, bytearray, memoryview],
        *,
        fs_ctx: Dict[str, str] | None = None,
        auto_pathlock: bool = True,
    ) -> str:
        """Append bytes to an existing file.

        Automatic PathLock is enabled by default. Passing a held `lease_ref`
        in `fs_ctx` reuses that lease instead of acquiring a nested lock.
        """
        ctx = _fs_ctx_with_auto_pathlock(path, fs_ctx, auto_pathlock)
        try:
            return await run_to_completion(
                lambda: self._client.append_async(path, data, ctx=ctx)
            )
        finally:
            self._notify_mutation(self._client, "append", path)

    async def mkdir(
        self, path: str, mode: str = "755", *, fs_ctx: Dict[str, str] | None = None
    ) -> Dict[str, Any]:
        resolved_ctx = _fs_ctx_or_default(path, fs_ctx)
        return await run_to_completion(
            lambda: self._client.mkdir_async(path, mode, ctx=resolved_ctx)
        )

    async def ensure_parent_dirs(
        self, path: str, mode: str = "755", *, fs_ctx: Dict[str, str] | None = None
    ) -> Dict[str, Any]:
        resolved_ctx = _fs_ctx_or_default(path, fs_ctx)
        return await run_to_completion(
            lambda: self._client.ensure_parent_dirs_async(path, mode, ctx=resolved_ctx)
        )

    async def rm(
        self,
        path: str,
        recursive: bool = False,
        force: bool = True,
        *,
        fs_ctx: Dict[str, str] | None = None,
        auto_pathlock: bool = True,
    ) -> Dict[str, Any]:
        """Remove a file or directory from AGFS.

        1. Automatic PathLock is enabled by default to prevent data conflicts in concurrent scenarios.
        2. If automatic PathLock is disabled, the caller must assess the possible data conflict risk.
        """
        resolved_ctx = _fs_ctx_with_auto_pathlock(path, fs_ctx, auto_pathlock)
        try:
            return await run_to_completion(
                lambda: self._client.rm_async(
                    path, recursive=recursive, force=force, ctx=resolved_ctx
                )
            )
        finally:
            operation = "rm_tree" if recursive else "rm_file"
            self._notify_mutation(self._client, operation, path)

    async def stat(
        self,
        path: str,
        *,
        fs_ctx: Dict[str, str] | None = None,
        bypass_cache: bool = False,
        refresh: bool = False,
    ) -> Dict[str, Any]:
        """Stat a path; refresh also bypasses application metadata caches.

        On non-Windows LocalFS, refresh uses read-only open + fstat, requiring read
        permission and adding open/close overhead. Windows keeps path metadata.
        Refresh depends on mount semantics and does not guarantee an atomic
        metadata/content snapshot. S3 uses uncached metadata.
        """
        ctx = dict(_fs_ctx_or_default(path, fs_ctx))
        if bypass_cache or refresh:
            # Force plugin-local metadata caches (e.g. S3FS stat cache) to serve
            # fresh backend state so pollers observe writer-side changes.
            ctx["bypass_cache"] = "true"
        if refresh:
            ctx["refresh"] = "true"
        return await run_to_completion(lambda: self._client.stat_async(path, ctx=ctx))

    async def mv(
        self,
        old_path: str,
        new_path: str,
        *,
        fs_ctx: Dict[str, str] | None = None,
        auto_pathlock: bool = True,
    ) -> Dict[str, Any]:
        """Move or rename a path inside AGFS.

        1. Automatic PathLock is enabled by default to prevent data conflicts in concurrent scenarios.
        2. If automatic PathLock is disabled, the caller must assess the possible data conflict risk.
        """
        ensure_same_encryption_account(old_path, new_path)
        resolved_ctx = _fs_ctx_with_auto_pathlock(old_path, fs_ctx, auto_pathlock)
        try:
            return await run_to_completion(
                lambda: self._client.mv_async(old_path, new_path, ctx=resolved_ctx)
            )
        finally:
            self._notify_mutation(self._client, "mv", old_path, new_path)

    async def cp(
        self,
        src_path: str,
        dst_path: str,
        recursive: bool = False,
        *,
        fs_ctx: Dict[str, str] | None = None,
        auto_pathlock: bool = True,
        allow_same_mount_fast_path: bool = False,
    ) -> Any:
        """Copy a path within AGFS while preserving the caller's FsContext.

        1. Automatic PathLock is enabled by default to prevent data conflicts in concurrent scenarios.
        2. If automatic PathLock is disabled, the caller must assess the possible data conflict risk.
        """
        ensure_same_encryption_account(src_path, dst_path)
        resolved_ctx = _fs_ctx_with_auto_pathlock(src_path, fs_ctx, auto_pathlock)

        async def _copy() -> None:
            info = await run_to_completion(
                lambda: self._client.stat_async(src_path, ctx=resolved_ctx)
            )
            if info.get("isDir", False):
                if not recursive:
                    raise ValueError(
                        f"Cannot copy directory '{src_path}' without recursive=True"
                    )
                await self._copy_directory_async(
                    src_path,
                    dst_path,
                    fs_ctx=resolved_ctx,
                    allow_same_mount_fast_path=allow_same_mount_fast_path,
                )
            else:
                await self._copy_file_async(
                    src_path,
                    dst_path,
                    fs_ctx=resolved_ctx,
                    allow_same_mount_fast_path=allow_same_mount_fast_path,
                )

        try:
            await run_to_completion(_copy)
            return None
        finally:
            operation = "cp_tree" if recursive else "cp_file"
            self._notify_mutation(self._client, operation, dst_path)

    async def _copy_file_async(
        self,
        src_path: str,
        dst_path: str,
        *,
        fs_ctx: Dict[str, str],
        allow_same_mount_fast_path: bool = False,
        parent_prepared: bool = False,
    ) -> None:
        ensure_same_encryption_account(src_path, dst_path)
        if not parent_prepared:
            await run_to_completion(
                lambda: self._client.ensure_parent_dirs_async(dst_path, ctx=fs_ctx)
            )
        if allow_same_mount_fast_path:
            copied = await run_to_completion(
                lambda: self._client.copy_within_mount_async(src_path, dst_path, ctx=fs_ctx)
            )
            if isinstance(copied, dict):
                if copied.get("performed", False):
                    return
            elif copied:
                return
        data = await run_to_completion(
            lambda: self._client.cat_async(src_path, ctx=fs_ctx)
        )
        await run_to_completion(
            lambda: self._client.write_async(dst_path, data, 3, ctx=fs_ctx)
        )

    async def _copy_directory_async(
        self,
        src_path: str,
        dst_path: str,
        *,
        fs_ctx: Dict[str, str],
        allow_same_mount_fast_path: bool = False,
        parent_prepared: bool = False,
    ) -> None:
        if not parent_prepared:
            await run_to_completion(
                lambda: self._client.ensure_parent_dirs_async(dst_path, ctx=fs_ctx)
            )
        try:
            await run_to_completion(
                lambda: self._client.mkdir_async(dst_path, ctx=fs_ctx)
            )
        except Exception:
            pass
        items = await run_to_completion(
            lambda: self._client.ls_async(src_path, ctx=fs_ctx)
        )
        for item in items:
            item_name = item["name"]
            src_item = f"{src_path.rstrip('/')}/{item_name}"
            dst_item = f"{dst_path.rstrip('/')}/{item_name}"
            if item.get("isDir", False):
                await self._copy_directory_async(
                    src_item,
                    dst_item,
                    fs_ctx=fs_ctx,
                    allow_same_mount_fast_path=allow_same_mount_fast_path,
                    parent_prepared=True,
                )
            else:
                await self._copy_file_async(
                    src_item,
                    dst_item,
                    fs_ctx=fs_ctx,
                    allow_same_mount_fast_path=allow_same_mount_fast_path,
                    parent_prepared=True,
                )

    async def _copy_file(self, src_path: str, dst_path: str, *, fs_ctx: Dict[str, str]) -> None:
        """Copy a prevalidated file under a lease after its parent is prepared."""
        resolved_ctx = _fs_ctx_with_auto_pathlock(src_path, fs_ctx, True)
        try:
            await self._copy_file_async(
                src_path,
                dst_path,
                fs_ctx=resolved_ctx,
                parent_prepared=True,
            )
        finally:
            self._notify_mutation(self._client, "_copy_file", dst_path)

    async def grep(self, **kwargs: Any) -> Dict[str, Any]:
        if "ctx" not in kwargs or kwargs["ctx"] is None:
            path = kwargs.get("path")
            if isinstance(path, str):
                kwargs["ctx"] = fs_ctx_from_agfs_path(path)
        return await run_to_completion(lambda: self._client.grep_async(**kwargs))

    async def grep_files(self, paths: list[str], **kwargs: Any) -> Dict[str, Any]:
        if "ctx" not in kwargs or kwargs["ctx"] is None:
            contexts = [fs_ctx_from_agfs_path(path) for path in paths]
            if contexts and any(ctx != contexts[0] for ctx in contexts[1:]):
                raise ValueError("grep_files paths must share one filesystem context")
            if contexts:
                kwargs["ctx"] = contexts[0]
        return await run_to_completion(
            lambda: self._client.grep_files_async(paths=paths, **kwargs)
        )

    async def tree_directory(
        self,
        path: str,
        show_hidden: bool = False,
        node_limit: int | None = None,
        level_limit: int | None = None,
        *,
        offset: int = 0,
        sort_by: str | None = None,
        sort_order: str = "asc",
        directories_only: bool = False,
        fs_ctx: Dict[str, str] | None = None,
    ) -> list[Dict[str, Any]]:
        """Return a sorted range from a recursive directory traversal."""
        kwargs: Dict[str, Any] = {
            "show_hidden": show_hidden,
            "node_limit": node_limit,
            "level_limit": level_limit,
        }
        if directories_only:
            kwargs["directories_only"] = True
        if offset:
            kwargs["offset"] = offset
        if sort_by is not None:
            kwargs["sort_by"] = sort_by
            kwargs["sort_order"] = sort_order
        resolved_ctx = _fs_ctx_or_default(path, fs_ctx)
        return await run_to_completion(
            lambda: self._client.tree_directory_async(
                path, ctx=resolved_ctx, **kwargs
            )
        )

    async def glob_directory(
        self,
        path: str,
        pattern: str,
        show_hidden: bool = False,
        page_size: int | None = None,
        level_limit: int | None = None,
        continuation_token: str | None = None,
        *,
        fs_ctx: Dict[str, str] | None = None,
    ) -> Dict[str, Any]:
        resolved_ctx = _fs_ctx_or_default(path, fs_ctx)
        return await run_to_completion(
            lambda: self._client.glob_directory_async(
                path,
                pattern,
                show_hidden=show_hidden,
                page_size=page_size,
                level_limit=level_limit,
                continuation_token=continuation_token,
                ctx=resolved_ctx,
            )
        )

    # -- pathlock async wrappers ------------------------------------------------

    async def pathlock_acquire_exact(
        self,
        path: str,
        timeout_secs: float = 0.0,
        owner_lease_ref: Dict[str, Any] | None = None,
        *,
        fs_ctx: Dict[str, str] | None = None,
    ) -> Dict[str, Any]:
        """Acquire an exact lock on a single path."""
        return await self.pathlock_acquire_batch(
            [{"path": path, "kind": "exact"}],
            timeout_secs,
            owner_lease_ref,
            fs_ctx=fs_ctx,
        )

    async def pathlock_acquire_exact_batch(
        self,
        paths: list[str],
        timeout_secs: float = 0.0,
        owner_lease_ref: Dict[str, Any] | None = None,
        *,
        fs_ctx: Dict[str, str] | None = None,
    ) -> Dict[str, Any]:
        """Acquire exact locks on multiple paths."""
        return await self.pathlock_acquire_batch(
            [{"path": path, "kind": "exact"} for path in paths],
            timeout_secs,
            owner_lease_ref,
            fs_ctx=fs_ctx,
        )

    async def pathlock_acquire_tree(
        self,
        path: str,
        timeout_secs: float = 0.0,
        owner_lease_ref: Dict[str, Any] | None = None,
        *,
        fs_ctx: Dict[str, str] | None = None,
    ) -> Dict[str, Any]:
        """Acquire a tree lock on a single path."""
        return await self.pathlock_acquire_batch(
            [{"path": path, "kind": "tree"}],
            timeout_secs,
            owner_lease_ref,
            fs_ctx=fs_ctx,
        )

    async def pathlock_acquire_tree_batch(
        self,
        paths: list[str],
        timeout_secs: float = 0.0,
        owner_lease_ref: Dict[str, Any] | None = None,
        *,
        fs_ctx: Dict[str, str] | None = None,
    ) -> Dict[str, Any]:
        """Acquire tree locks on multiple paths."""
        return await self.pathlock_acquire_batch(
            [{"path": path, "kind": "tree"} for path in paths],
            timeout_secs,
            owner_lease_ref,
            fs_ctx=fs_ctx,
        )

    async def pathlock_acquire_exact_tree_batch(
        self,
        exact_paths: list[str],
        tree_paths: list[str],
        timeout_secs: float = 0.0,
        owner_lease_ref: Dict[str, Any] | None = None,
        *,
        fs_ctx: Dict[str, str] | None = None,
    ) -> Dict[str, Any]:
        """Acquire a mixed batch of exact and tree locks."""
        requests = [{"path": path, "kind": "exact"} for path in exact_paths]
        requests.extend({"path": path, "kind": "tree"} for path in tree_paths)
        return await self.pathlock_acquire_batch(
            requests,
            timeout_secs,
            owner_lease_ref,
            fs_ctx=fs_ctx,
        )

    async def pathlock_acquire_batch(
        self,
        requests: list[Dict[str, str]],
        timeout_secs: float = 0.0,
        owner_lease_ref: Dict[str, Any] | None = None,
        *,
        fs_ctx: Dict[str, str] | None = None,
    ) -> Dict[str, Any]:
        """Acquire a batch of locks from a list of request dicts."""
        if not requests:
            raise ValueError("pathlock request batch must not be empty")
        for request in requests:
            path = request.get("path")
            if not path or not path.startswith("/"):
                raise ValueError("pathlock request.path must be an absolute path")
            if request.get("kind") not in {"exact", "tree"}:
                raise ValueError("pathlock request.kind must be 'exact' or 'tree'")
        fs_ctx = _fs_ctx_or_default(requests[0]["path"], fs_ctx)
        future = asyncio.ensure_future(
            self._client.pathlock_acquire_batch_async(
                fs_ctx, requests, timeout_secs, owner_lease_ref
            )
        )
        return await self._settle_pathlock_acquisition(future, fs_ctx)

    async def pathlock_reacquire_batch(
        self,
        requests: list[Dict[str, str]],
        owner_id: str,
        timeout_secs: float = 0.0,
        *,
        fs_ctx: Dict[str, str] | None = None,
    ) -> Dict[str, Any]:
        """Acquire fresh holders under the durable owner validated by the recovery helper."""
        fs_ctx = _fs_ctx_or_default(requests[0]["path"] if requests else "/", fs_ctx)
        future = asyncio.ensure_future(
            self._client.pathlock_reacquire_batch_async(fs_ctx, requests, owner_id, timeout_secs)
        )
        return await self._settle_pathlock_acquisition(future, fs_ctx)

    async def _settle_pathlock_acquisition(
        self, future: asyncio.Future[Dict[str, Any]], fs_ctx: Dict[str, str]
    ) -> Dict[str, Any]:
        """Release a lease that finishes acquisition after Python cancellation."""
        try:
            return await asyncio.shield(future)
        except asyncio.CancelledError as cancelled:

            async def release_acquired() -> None:
                await self.pathlock_release(await future, fs_ctx=fs_ctx)

            try:
                await run_to_completion(release_acquired)
            finally:
                raise cancelled

    async def pathlock_as_borrowed(
        self,
        owned_lease_ref: Dict[str, Any],
        *,
        fs_ctx: Dict[str, str] | None = None,
    ) -> Dict[str, Any]:
        """Create a borrowed view of an owned lease."""
        return await self.run(
            "pathlock_as_borrowed",
            _fs_ctx_or_default("/", fs_ctx),
            owned_lease_ref,
        )

    async def pathlock_refresh(
        self,
        owned_lease_ref: Dict[str, Any],
        *,
        fs_ctx: Dict[str, str] | None = None,
    ) -> str:
        """Refresh an owned lease. Returns 'refreshed', 'lost', or 'failed'."""
        return await self.run(
            "pathlock_refresh",
            _fs_ctx_or_default("/", fs_ctx),
            owned_lease_ref,
        )

    async def pathlock_release(
        self,
        owned_lease_ref: Dict[str, Any],
        *,
        fs_ctx: Dict[str, str] | None = None,
    ) -> None:
        """Release an owned lease."""
        resolved_ctx = _fs_ctx_or_default("/", fs_ctx)
        await run_to_completion(
            lambda: self._client.pathlock_release_async(resolved_ctx, owned_lease_ref)
        )

    async def pathlock_to_handoff(
        self,
        owned_lease_ref: Dict[str, Any],
        *,
        fs_ctx: Dict[str, str] | None = None,
    ) -> Dict[str, Any]:
        """Export a handoff ref from an owned lease."""
        return await self.run(
            "pathlock_to_handoff",
            _fs_ctx_or_default("/", fs_ctx),
            owned_lease_ref,
        )

    async def pathlock_handoff(
        self,
        owned_lease_ref: Dict[str, Any],
        *,
        fs_ctx: Dict[str, str] | None = None,
    ) -> None:
        """Mark an owned lease as handed off."""
        await self.run(
            "pathlock_handoff",
            _fs_ctx_or_default("/", fs_ctx),
            owned_lease_ref,
        )

    async def pathlock_abandon(
        self,
        handoff_ref: Dict[str, Any],
        *,
        fs_ctx: Dict[str, str] | None = None,
    ) -> None:
        """Abandon local handoff_ref in fs_ctx; return None after native cleanup."""
        await self.run(
            "pathlock_abandon",
            _fs_ctx_or_default("/", fs_ctx),
            handoff_ref,
        )

    async def pathlock_adopt(
        self,
        handoff_ref: Dict[str, Any],
        *,
        fs_ctx: Dict[str, str] | None = None,
    ) -> Dict[str, Any]:
        """Adopt a handoff ref, returning a new owned lease."""
        try:
            return await self.run(
                "pathlock_adopt",
                _fs_ctx_or_default("/", fs_ctx),
                handoff_ref,
            )
        except ValueError as exc:
            # The native binding maps PathLockError::InvalidRequest to ValueError.
            # Give queue consumers a typed, non-retryable error without changing
            # unrelated ValueError contracts from legacy binding clients.
            if str(exc).startswith("invalid lock request:"):
                raise InvalidPathLockRequestError(str(exc)) from exc
            raise

    async def pathlock_is_locked(
        self,
        path: str,
        ignore_stale: bool = True,
        *,
        fs_ctx: Dict[str, str] | None = None,
    ) -> bool:
        """Check if a path is locked."""
        return await self.run(
            "pathlock_is_locked",
            _fs_ctx_or_default(path, fs_ctx),
            path,
            ignore_stale,
        )

    async def pathlock_observe(
        self,
        *,
        fs_ctx: Dict[str, str] | None = None,
    ) -> Dict[str, Any]:
        """Return an observability snapshot of current lock state."""
        return await self.run(
            "pathlock_observe",
            _fs_ctx_or_default("/", fs_ctx),
            **({"account_scope": True} if fs_ctx is not None else {}),
        )
