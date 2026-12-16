# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Prepare in-place replacement without copying the previous target."""

from __future__ import annotations

from contextlib import asynccontextmanager
from typing import Any, AsyncIterator

from openviking.core.namespace import is_session_uri
from openviking.resource.watch_storage import is_watch_task_control_uri
from openviking.server.error_mapping import is_not_found_error
from openviking.service.task_tracker_concurrency import run_to_completion
from openviking.storage.acl import AclMode, is_acl_uri
from openviking.storage.errors import LockAcquisitionError, ResourceBusyError
from openviking.storage.ovpack.format import join_uri, sha256_hex
from openviking.storage.ovpack.policy import is_excluded_rel_path
from openviking.storage.pathlock_transfer import PathLockGuard
from openviking.storage.vector_ids import vector_record_id
from openviking_cli.exceptions import InvalidArgumentError


class OverwriteChanges:
    def __init__(self, fs, root, ctx, lease, incoming, scopes=None):
        self.fs, self.root, self.ctx, self.lease = fs, root, ctx, lease
        self.scopes = scopes
        self.incoming = dict(incoming)
        # Archives may omit explicit directory members.
        for rel in list(incoming):
            parent = rel
            while "/" in parent:
                parent = parent.rsplit("/", 1)[0]
                self.incoming.setdefault(parent, {"isDir": True})
        self.old: dict[str, dict[str, Any]] = {}
        self.keep: set[str] = set()
        self.protected: set[str] = set()
        self.vector_ids: list[str] = []
        self.acl_records: list[dict[str, Any]] = []
        self.finished = False

    def path(self, rel):
        return self.fs._uri_to_path(join_uri(self.root, rel), ctx=self.ctx)

    @property
    def fs_ctx(self):
        return self.fs._pathlock_fs_ctx(self.ctx, self.lease)

    def excluded(self, rel):
        return is_excluded_rel_path(rel) or is_watch_task_control_uri(join_uri(self.root, rel))

    async def prepare(self, store):
        agfs = self.fs._async_agfs
        stack = []
        for rel in self.scopes if self.scopes is not None else [""]:
            try:
                stat = await agfs.stat(self.path(rel), fs_ctx=self.fs_ctx)
            except Exception as exc:
                if is_not_found_error(exc):
                    continue
                raise
            self.old[rel] = dict(stat)
            if stat["isDir"]:
                stack.append(rel)
            elif not rel:
                self.incoming[""] = {"isDir": True}
        while stack:
            parent = stack.pop()
            offset = 0
            while True:
                page = await agfs.ls(
                    self.path(parent), offset=offset, limit=100, sort_by="name",
                    detail="full", fs_ctx=self.fs_ctx,
                )
                for entry in page:
                    name = entry["name"]
                    if name in {".", ".."} or "/" in name or not name:
                        raise RuntimeError("Invalid entry in OVPack overwrite inventory")
                    rel = parent + "/" + name if parent else name
                    if self.excluded(rel):
                        # Preserve excluded control files and their containing directories.
                        ancestor = rel
                        while ancestor:
                            self.protected.add(ancestor)
                            ancestor = ancestor.rsplit("/", 1)[0] if "/" in ancestor else ""
                        continue
                    self.old[rel] = dict(entry)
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
                # Encrypted storage reports ciphertext sizes; compare plaintext instead.
                if getattr(self.fs, "_encryptor", None) is None:
                    old_size = old.get("size")
                    if old_size is None:
                        old_size = (await agfs.stat(self.path(rel), fs_ctx=self.fs_ctx)).get("size")
                    if old_size is not None and new.get("size") != old_size:
                        continue
                data = await self.fs.read_file_bytes(join_uri(self.root, rel), ctx=self.ctx)
                if sha256_hex(data) == new["sha256"]:
                    self.keep.add(rel)
                del data

        for rel in self.protected:
            old, new = self.old.get(rel), self.incoming.get(rel)
            if old and new and old["isDir"] != new["isDir"]:
                raise InvalidArgumentError("OVPack type conflict contains excluded control files")

        if store is not None:
            # Inventory all IDs before deleting; deletion changes pagination/cursors.
            for rel in self.scopes if self.scopes is not None else [""]:
                async for page in store._iter_uri_transfer_scope(
                    self.ctx, join_uri(self.root, rel), recursive=True, include_full_records=False
                ):
                    self.vector_ids.extend(
                        str(record["id"])
                        for record in page
                        if not is_excluded_rel_path(record["uri"])
                        and not is_watch_task_control_uri(record["uri"])
                    )
            acl = getattr(store, "acl_manager", None)
            if acl is not None and await acl.is_enabled(self.ctx.account_id):
                retained = {
                    join_uri(self.root, rel): old
                    for rel, old in self.old.items()
                    if (rel in self.incoming or rel in self.protected or not rel)
                    and is_acl_uri(join_uri(self.root, rel))
                }
                effective = await acl.resolve_many(retained, self.ctx)
                backend = await store.get_account_backend(self.ctx.account_id)
                zero_vector = [0.0] * backend.vector_dim
                for uri, permissions in effective.items():
                    if permissions.mode != AclMode.RESTRICTED and permissions.direct.empty:
                        continue
                    rel = uri[len(self.root) :].lstrip("/")
                    is_dir = self.incoming.get(rel, retained[uri])["isDir"]
                    level = 0 if is_dir else 2
                    # ACL lives in index scalars. Preserve its authority before clearing
                    # vectors so interrupted replacement cannot broaden permissions.
                    self.acl_records.append(
                        {
                            "id": vector_record_id(self.ctx.account_id, uri, level),
                            "uri": uri,
                            "account_id": self.ctx.account_id,
                            "level": level,
                            "context_type": "resource",
                            "vector": zero_vector,
                            **permissions.context_fields(),
                        }
                    )
                acl_ids = {record["id"] for record in self.acl_records}
                self.vector_ids = [
                    record_id for record_id in self.vector_ids if record_id not in acl_ids
                ]

    async def remove(self, rel):
        try:
            stat = await self.fs._async_agfs.stat(self.path(rel), fs_ctx=self.fs_ctx)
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
            for offset in range(0, len(self.acl_records), 100):
                batch = self.acl_records[offset : offset + 100]
                ids = await store._upsert_many_raw(batch, ctx=self.ctx)
                if len(ids) != len(batch):
                    raise RuntimeError("Failed to establish OVPack restore ACL records")
            await store._delete_vector_transfer_ids(self.ctx, self.vector_ids)
        for rel in sorted(self.incoming, key=lambda p: (p.count("/"), p)):
            old = self.old.get(rel)
            if old and old["isDir"] != self.incoming[rel]["isDir"]:
                await self.remove(rel)
        for rel in sorted(self.incoming, key=lambda p: (p.count("/"), p)):
            if self.incoming[rel]["isDir"] and rel not in self.keep:
                if self.root == "viking://" and rel == "user":
                    continue
                await self.fs.mkdir(
                    join_uri(self.root, rel), exist_ok=True, ctx=self.ctx, lease_ref=self.lease
                )

    async def write(self, rel, data):
        if rel in self.keep:
            return
        expected = self.incoming[rel].get("sha256")
        if expected is not None and sha256_hex(data) != expected:
            raise InvalidArgumentError("OVPack source changed after validation")
        await self.fs.write_file_bytes(
            join_uri(self.root, rel), data, ctx=self.ctx, lease_ref=self.lease
        )

    async def finish(self):
        if self.finished:
            return
        for rel in sorted(self.old, key=lambda p: (-p.count("/"), p)):
            if not rel or rel in self.incoming or rel in self.protected:
                continue
            # A directory replaced by a file already removed its descendants.
            parent = rel
            while "/" in parent:
                parent = parent.rsplit("/", 1)[0]
                if parent in self.incoming and not self.incoming[parent]["isDir"]:
                    break
            else:
                await self.remove(rel)
        self.finished = True


@asynccontextmanager
async def overwrite_changes(
    fs, root, ctx, *, overwrite, incoming, vector_store, on_write, scopes=None, acl_records=None
) -> AsyncIterator[OverwriteChanges | None]:
    """Validate the replacement plan, then mutate; failures require a fresh overwrite run."""
    if not overwrite:
        if on_write is not None:
            await on_write(root, False)
        yield None
        if on_write is not None:
            await on_write(root, True)
        return

    agfs = fs._async_agfs
    guard = PathLockGuard(agfs)
    roots = [join_uri(root, scope) for scope in scopes] if scopes is not None else [root]
    try:
        await guard.acquire(
            lambda: agfs.pathlock_acquire_batch(
                [{"path": fs._uri_to_path(uri, ctx=ctx), "kind": "tree"} for uri in roots]
            )
        )
    except LockAcquisitionError as exc:
        await guard.close()
        raise ResourceBusyError(f"Resource is being processed: {root}", uri=root) from exc
    except BaseException:
        await guard.close()
        raise
    try:
        changes = OverwriteChanges(fs, root, ctx, guard.lease, incoming, scopes)
        store = None if is_session_uri(root) else getattr(fs, "vector_store", None) or vector_store
        await changes.prepare(store)
        if acl_records is not None:
            changes.vector_ids.extend(record["id"] for record in changes.acl_records)
            # Restore incoming ACL rules, while retaining authority for target-only
            # directories that survive because they contain excluded control files.
            # Incoming inherited nodes must still lose any old explicit target ACL.
            retained_acl_records = [
                record
                for record in changes.acl_records
                if (rel := record["uri"][len(root) :].lstrip("/")) in changes.protected
                and rel not in changes.incoming
            ]
            changes.acl_records = [*retained_acl_records, *acl_records]
            acl_ids = {record["id"] for record in changes.acl_records}
            changes.vector_ids = [
                record_id for record_id in changes.vector_ids if record_id not in acl_ids
            ]
        if on_write is not None:
            await on_write(root, False)
        await changes.begin(store)
        yield changes
        await changes.finish()
        if on_write is not None:
            await on_write(root, True)
    finally:
        await run_to_completion(guard.close)
