# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Test doubles for file-backed account-store tests."""

import asyncio
import threading
import time
import uuid

from openviking.pyagfs import AGFSNotFoundError


class InMemoryAGFS:
    def __init__(self):
        self._files: dict[str, bytes] = {}
        self._modified_at: dict[str, float] = {}
        self._locks: dict[str, threading.Lock] = {}
        self._leases: dict[str, threading.Lock] = {}
        self._guard = threading.Lock()

    def read(self, path: str, ctx=None) -> bytes:
        del ctx
        with self._guard:
            try:
                return self._files[path]
            except KeyError as exc:
                raise AGFSNotFoundError(path) from exc

    async def read_async(
        self, path: str, offset: int = 0, size: int = -1, stream: bool = False, ctx=None
    ):
        del offset, size, stream
        return await asyncio.to_thread(self.read, path, ctx=ctx)

    async def cat_async(
        self, path: str, offset: int = 0, size: int = -1, stream: bool = False, ctx=None
    ):
        return await self.read_async(path, offset=offset, size=size, stream=stream, ctx=ctx)

    def write(self, path: str, content: bytes, ctx=None) -> None:
        del ctx
        with self._guard:
            self._files[path] = bytes(content)
            self._modified_at[path] = time.monotonic()

    async def write_async(self, path: str, content: bytes, max_retries: int = 3, ctx=None) -> str:
        del max_retries
        await asyncio.to_thread(self.write, path, content, ctx=ctx)
        return f"Written {len(bytes(content))} bytes"

    def stat(self, path: str, ctx=None, bypass_cache: bool = False) -> dict:
        del ctx, bypass_cache
        with self._guard:
            try:
                content = self._files[path]
            except KeyError as exc:
                raise AGFSNotFoundError(path) from exc
            return {
                "size": len(content),
                "modTime": self._modified_at[path],
                "isDir": False,
            }

    async def stat_async(self, path: str, *, ctx=None) -> dict:
        return await asyncio.to_thread(self.stat, path, ctx=ctx)

    def mkdir(self, path: str, mode: str = "755", ctx=None) -> dict:
        del mode, ctx
        return {"message": "created", "path": path}

    async def mkdir_async(self, path: str, mode: str = "755", ctx=None) -> dict:
        return await asyncio.to_thread(self.mkdir, path, mode, ctx=ctx)

    def ensure_parent_dirs(self, path: str, ctx=None) -> None:
        del path, ctx

    async def ensure_parent_dirs_async(self, path: str, mode: str = "755", ctx=None) -> dict:
        del path, mode, ctx
        return {"message": "parent directories ensured"}

    def ls(self, path: str, ctx=None) -> list[dict]:
        del ctx
        prefix = path.rstrip("/") + "/"
        with self._guard:
            entries = {}
            for name in self._files:
                if name.startswith(prefix):
                    relative = name[len(prefix) :]
                    child = relative.split("/", 1)[0]
                    entries[child] = {"name": child, "isDir": "/" in relative}
            return [entries[name] for name in sorted(entries)]

    async def ls_async(self, path: str = "/", ctx=None, *, offset=0, limit=None, sort_by=None, sort_order="asc"):
        del offset, limit, sort_by, sort_order
        return await asyncio.to_thread(self.ls, path, ctx=ctx)

    def rm(self, path: str, recursive=False, force=True, ctx=None) -> dict:
        del force, ctx
        with self._guard:
            targets = [
                name
                for name in self._files
                if name == path or (recursive and name.startswith(path.rstrip("/") + "/"))
            ]
            for name in targets:
                del self._files[name]
                self._modified_at.pop(name, None)
        return {}

    async def rm_async(
        self, path: str, recursive: bool = False, force: bool = True, *, ctx=None
    ) -> dict:
        return await asyncio.to_thread(self.rm, path, recursive=recursive, force=force, ctx=ctx)

    async def pathlock_acquire_batch_async(
        self,
        ctx,
        requests,
        timeout_secs: float = 0.0,
        owner_lease_ref=None,
    ) -> dict:
        del ctx, owner_lease_ref
        (request,) = requests
        path = request["path"]
        with self._guard:
            lock = self._locks.setdefault(path, threading.Lock())
        if not await asyncio.to_thread(lock.acquire, timeout=timeout_secs):
            raise TimeoutError(f"timed out acquiring account store lock: {path}")
        lease_ref = uuid.uuid4().hex
        with self._guard:
            self._leases[lease_ref] = lock
        return {"lease_ref": lease_ref, "owned": True}

    def pathlock_release(self, ctx, owned_lease_ref: dict) -> None:
        del ctx
        lease_ref = owned_lease_ref["lease_ref"]
        with self._guard:
            lock = self._leases.pop(lease_ref)
        lock.release()

    async def pathlock_release_async(self, ctx, owned_lease_ref: dict) -> None:
        await asyncio.to_thread(self.pathlock_release, ctx, owned_lease_ref)
