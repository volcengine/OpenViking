# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""A prepared file change list for synchronous overwrite exception recovery."""

from __future__ import annotations

import json
from contextlib import asynccontextmanager, suppress
from typing import Any, AsyncIterator

from openviking.server.error_mapping import is_not_found_error
from openviking.service.task_tracker_concurrency import run_to_completion
from openviking.storage.errors import LockAcquisitionError, ResourceBusyError
from openviking.storage.ovpack.format import join_uri, sha256_hex
from openviking.storage.pathlock_transfer import PathLockGuard
from openviking_cli.exceptions import InternalError, InvalidArgumentError
from openviking_cli.utils.logger import get_logger

logger = get_logger(__name__)


def _covered_path(rel, roots):
    if rel in roots or "" in roots:
        return True
    while "/" in rel:
        rel = rel.rsplit("/", 1)[0]
        if rel in roots:
            return True
    return False


class OverwriteChanges:
    def __init__(self, fs, root, ctx, lease, recovery, incoming):
        self.fs, self.root, self.ctx, self.lease = fs, root, ctx, lease
        self.recovery = recovery
        self.incoming = dict(incoming)
        # Archives may omit explicit directory members.
        for rel in list(incoming):
            parent = rel
            while "/" in parent:
                parent = parent.rsplit("/", 1)[0]
                self.incoming.setdefault(parent, {"isDir": True})
        self.old: dict[str, dict[str, Any]] = {}
        self.keep: set[str] = set()
        self.touched: set[str] = set()
        self.vector_pages: list[str] = []
        self.vector_ids: list[str] = []
        self.vectors_started = False

    def path(self, rel):
        return self.fs._uri_to_path(join_uri(self.root, rel), ctx=self.ctx)

    @property
    def fs_ctx(self):
        return self.fs._pathlock_fs_ctx(self.ctx, self.lease)

    async def prepare(self, store):
        agfs = self.fs._async_agfs
        root_stat = await agfs.stat(self.path(""), fs_ctx=self.fs_ctx)
        if root_stat["isDir"]:
            stack = [""]
        else:
            # An existing file at the package root is also a type conflict.
            self.old[""] = {"isDir": False}
            self.incoming[""] = {"isDir": True}
            stack = []
        while stack:
            parent = stack.pop()
            offset = 0
            while True:
                page = await agfs.ls(
                    self.path(parent),
                    offset=offset,
                    limit=100,
                    sort_by="name",
                    fs_ctx=self.fs_ctx,
                )
                for entry in page:
                    name = entry["name"]
                    if name in {".", ".."} or "/" in name or not name:
                        raise RuntimeError("Invalid entry in OVPack overwrite inventory")
                    rel = parent + "/" + name if parent else name
                    self.old[rel] = {"isDir": bool(entry["isDir"])}
                    if entry["isDir"]:
                        stack.append(rel)
                if len(page) < 100:
                    break
                offset += len(page)

        for rel, old in self.old.items():
            new = self.incoming.get(rel)
            if old["isDir"]:
                if new and new["isDir"]:
                    self.keep.add(rel)
                continue
            if new and not new["isDir"] and new.get("sha256"):
                # Compare actual plaintext, not vector MD5 or a storage ETag.
                data = await self.fs.read_file_bytes(join_uri(self.root, rel), ctx=self.ctx)
                identical = sha256_hex(data) == new["sha256"]
                del data
                if identical:
                    self.keep.add(rel)
                    continue
            backup_rel = "files/" + rel if rel else "root-file"
            backup = self.fs._uri_to_path(self.recovery + "/" + backup_rel, ctx=self.ctx)
            await agfs.ensure_parent_dirs(backup, fs_ctx=self.fs_ctx)
            await agfs.cp(
                self.path(rel),
                backup,
                recursive=False,
                fs_ctx=self.fs_ctx,
                allow_same_mount_fast_path=True,
            )
            old["backup"] = backup_rel

        if store is not None:
            async for page in store._iter_uri_transfer_scope(
                self.ctx, self.root, recursive=True, include_full_records=True
            ):
                uri = f"{self.recovery}/vectors/{len(self.vector_pages):08d}.json"
                await self.fs.write_file_bytes(
                    uri, json.dumps(page).encode(), ctx=self.ctx, lease_ref=self.lease
                )
                self.vector_pages.append(uri)
                self.vector_ids.extend(str(record["id"]) for record in page)

        plan = {
            "root": self.root,
            "scope": "synchronous_exception_recovery",
            "changes": [
                {
                    "path": rel,
                    "action": (
                        "keep"
                        if rel in self.keep
                        else "delete"
                        if rel not in self.incoming
                        else "replace"
                        if rel in self.old
                        else "add"
                    ),
                    "old": self.old.get(rel),
                    "new": self.incoming.get(rel),
                }
                for rel in sorted(self.old.keys() | self.incoming.keys())
            ],
            "vector_pages": self.vector_pages,
        }
        # One immutable manifest, rather than rewriting a growing journal per file.
        await self.fs.write_file_bytes(
            self.recovery + "/changes.json",
            json.dumps(plan).encode(),
            ctx=self.ctx,
            lease_ref=self.lease,
        )

    async def remove(self, rel, *, recovering=False):
        # Include uncertain writes/deletes that mutate and then raise.
        self.touched.add(rel)
        try:
            stat = await self.fs._async_agfs.stat(self.path(rel), fs_ctx=self.fs_ctx)
            if recovering:
                await self.fs._async_agfs.rm(
                    self.path(rel), recursive=bool(stat["isDir"]), fs_ctx=self.fs_ctx
                )
            else:
                # The old index was cleared before applying the file plan.
                # Old-only paths have no incoming records, even after vector restore.
                await self.fs.rm(
                    join_uri(self.root, rel),
                    recursive=bool(stat["isDir"]),
                    ctx=self.ctx,
                    lease_ref=self.lease,
                    no_vector=True,
                )
        except Exception as exc:
            if not is_not_found_error(exc):
                raise

    async def begin(self, store):
        if store is not None:
            self.vectors_started = True
            await store._delete_vector_transfer_ids(self.ctx, self.vector_ids)
        # Remove type conflicts before creating parents or writing new files.
        for rel in sorted(self.incoming, key=lambda p: (p.count("/"), p)):
            old = self.old.get(rel)
            if old and old["isDir"] != self.incoming[rel]["isDir"]:
                await self.remove(rel)
        for rel in sorted(self.incoming, key=lambda p: (p.count("/"), p)):
            if self.incoming[rel]["isDir"] and rel not in self.keep:
                self.touched.add(rel)
                await self.fs.mkdir(
                    join_uri(self.root, rel), exist_ok=True, ctx=self.ctx, lease_ref=self.lease
                )

    async def write(self, rel, data):
        if rel in self.keep:
            return
        expected = self.incoming[rel].get("sha256")
        if expected is not None and sha256_hex(data) != expected:
            raise InvalidArgumentError("OVPack source changed after validation")
        self.touched.add(rel)
        await self.fs.write_file_bytes(
            join_uri(self.root, rel), data, ctx=self.ctx, lease_ref=self.lease
        )

    async def finish(self):
        # Ordinary old-only deletions happen after all parts and vectors are written.
        for rel in sorted(self.old, key=lambda p: (-p.count("/"), p)):
            if rel not in self.incoming:
                # A directory replaced by a file already removed these descendants.
                parent = rel
                under_file = False
                while "/" in parent:
                    parent = parent.rsplit("/", 1)[0]
                    if parent in self.incoming and not self.incoming[parent]["isDir"]:
                        under_file = True
                        break
                if not under_file:
                    await self.remove(rel)

    async def rollback(self, store):
        # Restore only touched paths and their old descendants. The root remains in place.
        roots = set()
        for rel in sorted(self.touched, key=lambda p: (p.count("/"), p)):
            if not _covered_path(rel, roots):
                roots.add(rel)
        for rel in sorted(roots):
            await self.remove(rel, recovering=True)
        restore = [rel for rel in self.old if _covered_path(rel, roots)]
        for rel in sorted(restore, key=lambda p: (p.count("/"), p)):
            old = self.old[rel]
            if old["isDir"]:
                await self.fs.mkdir(
                    join_uri(self.root, rel), exist_ok=True, ctx=self.ctx, lease_ref=self.lease
                )
            else:
                backup = self.fs._uri_to_path(self.recovery + "/" + old["backup"], ctx=self.ctx)
                await self.fs._async_agfs.ensure_parent_dirs(self.path(rel), fs_ctx=self.fs_ctx)
                await self.fs._async_agfs.cp(
                    backup,
                    self.path(rel),
                    recursive=False,
                    fs_ctx=self.fs_ctx,
                    allow_same_mount_fast_path=True,
                )
        if store is not None and self.vectors_started:
            current_ids = []
            async for page in store._iter_uri_transfer_scope(
                self.ctx, self.root, recursive=True, include_full_records=False
            ):
                current_ids.extend(str(record["id"]) for record in page)
            await store._delete_vector_transfer_ids(self.ctx, current_ids)
            for uri in self.vector_pages:
                records = json.loads(await self.fs.read_file_bytes(uri, ctx=self.ctx))
                restored = await store._upsert_many_raw(records, ctx=self.ctx)
                if set(restored) != {str(record["id"]) for record in records}:
                    raise RuntimeError("Incomplete OVPack vector rollback")


@asynccontextmanager
async def overwrite_changes(
    fs, root, ctx, *, overwrite, incoming, vector_store, on_write, on_state
) -> AsyncIterator[OverwriteChanges | None]:
    """Recover synchronous failures; leave artifacts for manual recovery if rollback fails."""
    if not overwrite:
        if on_write is not None:
            await on_write(root, False)
        yield None
        if on_write is not None:
            await on_write(root, True)
        return

    if on_state is not None:
        await on_state(root, "preparing")
    recovery = fs.create_temp_uri(ctx=ctx)
    agfs = fs._async_agfs
    guard = PathLockGuard(agfs)

    async def acquire():
        return await agfs.pathlock_acquire_batch(
            [
                {"path": fs._uri_to_path(root, ctx=ctx), "kind": "tree"},
                {"path": fs._uri_to_path(recovery, ctx=ctx), "kind": "tree"},
            ]
        )

    try:
        await guard.acquire(acquire)
    except LockAcquisitionError as exc:
        raise ResourceBusyError(f"Resource is being processed: {root}", uri=root) from exc
    except BaseException:
        await guard.close()
        raise
    lease = guard.lease
    changes = OverwriteChanges(fs, root, ctx, lease, recovery, incoming)
    store = getattr(fs, "vector_store", None) or vector_store
    preserve = False
    rollback_complete = False

    async def cleanup():
        await fs.delete_temp(recovery, ctx=ctx, lease_ref=lease)

    async def release():
        await guard.close()

    async def rollback():
        nonlocal rollback_complete
        await changes.rollback(store)
        rollback_complete = True

    async def report_rollback():
        if on_state is not None:
            try:
                await on_state(root, "rolled_back")
            except Exception as exc:
                logger.warning(
                    "OVPack data rollback completed but task state recording failed: %s",
                    type(exc).__name__,
                )

    try:
        await changes.prepare(store)
        # State-recording failure here cannot have damaged files or vectors.
        if on_write is not None:
            await on_write(root, False)
        try:
            await changes.begin(store)
            yield changes
            await changes.finish()
            if on_write is not None:
                await on_write(root, True)
        except BaseException as import_error:
            preserve = True
            try:
                await run_to_completion(rollback)
            except BaseException as rollback_error:
                if rollback_complete:
                    raise
                if on_state is not None:
                    with suppress(Exception):
                        await on_state(root, "recovery_required")
                error = InternalError(
                    f"OVPack overwrite failed ({type(import_error).__name__}); "
                    f"rollback failed ({type(rollback_error).__name__}). "
                    f"Recovery data retained at {recovery}"
                )
                error.details["recovery_uri"] = recovery
                raise error from rollback_error
            finally:
                if rollback_complete:
                    preserve = False
                    await run_to_completion(report_rollback)
            raise
    finally:
        try:
            if not preserve:
                await run_to_completion(cleanup)
        finally:
            await run_to_completion(release)
