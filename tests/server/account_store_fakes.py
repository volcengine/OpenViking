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
        self._leases: dict[str, tuple[str, str]] = {}
        self._guard = threading.Lock()
        self._lock_changed = threading.Condition(self._guard)

    def read(self, path: str, ctx=None) -> bytes:
        del ctx
        with self._guard:
            try:
                return self._files[path]
            except KeyError as exc:
                raise AGFSNotFoundError(path) from exc

    def write(self, path: str, content: bytes, ctx=None) -> None:
        del ctx
        with self._guard:
            self._files[path] = bytes(content)
            self._modified_at[path] = time.monotonic()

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

    def ensure_parent_dirs(self, path: str, ctx=None) -> None:
        del path, ctx

    def ls(self, path: str, ctx=None) -> list[dict]:
        del ctx
        prefix = path.rstrip("/") + "/"
        with self._guard:
            children = {}
            for name in self._files:
                if name.startswith(prefix):
                    child, separator, _ = name[len(prefix) :].partition("/")
                    children[child] = {"name": child, "isDir": bool(separator)}
            if not children:
                raise AGFSNotFoundError(path)
        return list(children.values())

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
        kind = request["kind"]
        lease_ref = uuid.uuid4().hex

        def acquire():
            deadline = time.monotonic() + timeout_secs
            with self._lock_changed:
                while any(
                    path == held_path
                    or (kind == "tree" and held_path.startswith(path.rstrip("/") + "/"))
                    or (held_kind == "tree" and path.startswith(held_path.rstrip("/") + "/"))
                    for held_path, held_kind in self._leases.values()
                ):
                    remaining = deadline - time.monotonic()
                    if remaining <= 0:
                        raise TimeoutError(f"timed out acquiring account store lock: {path}")
                    self._lock_changed.wait(remaining)
                self._leases[lease_ref] = (path, kind)

        await asyncio.to_thread(acquire)
        return {"lease_ref": lease_ref, "owned": True}

    def pathlock_release(self, ctx, owned_lease_ref: dict) -> None:
        del ctx
        lease_ref = owned_lease_ref["lease_ref"]
        with self._lock_changed:
            self._leases.pop(lease_ref)
            self._lock_changed.notify_all()
