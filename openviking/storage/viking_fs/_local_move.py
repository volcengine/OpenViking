# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""File preparation and recovery for local moves that affect Items."""

from __future__ import annotations

from contextlib import asynccontextmanager
from hashlib import sha256
from typing import TYPE_CHECKING, Any

from openviking.concurrency import FILE_TASK_CONCURRENCY, bounded_map
from openviking.server.error_mapping import is_not_found_error
from openviking.server.identity import RequestContext, Role
from openviking.storage.catalog import maintain_local_items
from openviking_cli.exceptions import ConflictError
from openviking_cli.session.user_id import UserIdentifier

if TYPE_CHECKING:
    from openviking.storage.viking_fs import VikingFS
    from openviking.storage.viking_fs._base import _TransferEntry


def _staging_path(fs: VikingFS, ctx: RequestContext, operation_id: str) -> str:
    return fs._uri_to_path(f"viking://_system/item_moves/{operation_id}", ctx=ctx)


class LocalItemMove:
    """Use the persisted move record to settle bytes before or after the index commit."""

    def __init__(
        self,
        fs: VikingFS,
        source: str,
        target: str,
        is_dir: bool,
        operation_id: str,
        ctx: RequestContext,
        lease: dict[str, Any],
        *,
        source_aliases: tuple[str, ...] = (),
        target_aliases: tuple[str, ...] = (),
    ) -> None:
        self.fs = fs
        self.agfs = fs._async_agfs
        self.ctx = ctx
        self.source = source
        self.target = target
        self.is_dir = is_dir
        self.operation_id = operation_id
        self.lease = lease
        fs_ctx = fs._pathlock_fs_ctx(ctx, lease)
        assert fs_ctx is not None
        self.fs_ctx = fs_ctx
        self.source_path = fs._uri_to_path(source, ctx=ctx)
        self.target_path = fs._uri_to_path(target, ctx=ctx)
        self.source_uris = tuple(
            dict.fromkeys(
                (source.rstrip("/"), *source_aliases, fs._path_to_uri(self.source_path, ctx=ctx))
            )
        )
        self.target_aliases = target_aliases
        self.stage_path = _staging_path(fs, ctx, operation_id)

    async def catalog(self, op: str, **fields: Any) -> dict[str, Any]:
        return await maintain_local_items(
            self.fs._get_vector_store(),
            {
                "op": op,
                "from_uri": self.source,
                "to_uri": self.target,
                "from_uri_aliases": self.source_uris[1:],
                "to_uri_aliases": self.target_aliases,
                "operation_id": self.operation_id,
                **fields,
            },
            self.ctx,
        )

    @asynccontextmanager
    async def _with_stage_lease(self):
        await self.agfs.ensure_parent_dirs(f"{self.stage_path}/file")
        kind = "tree" if self.is_dir else "exact"
        requests = [
            {"path": self.source_path, "kind": kind},
            {"path": self.target_path, "kind": kind},
            {"path": self.stage_path, "kind": "tree"},
        ]
        lease = await self.agfs.pathlock_acquire_batch(requests, owner_lease_ref=self.lease)
        original_ctx = self.fs_ctx
        fs_ctx = self.fs._pathlock_fs_ctx(self.ctx, lease)
        assert fs_ctx is not None
        self.fs_ctx = fs_ctx
        try:
            yield
        finally:
            self.fs_ctx = original_ctx
            await self.agfs.pathlock_release(lease)

    async def _discard_staging(self) -> None:
        try:
            await self.agfs.rm(self.stage_path, recursive=True)
        except Exception as exc:
            if not is_not_found_error(exc):
                raise

    async def _remove(self, path: str, *, recursive: bool = False) -> None:
        try:
            await self.agfs.rm(path, recursive=recursive, fs_ctx=self.fs_ctx)
        except Exception as exc:
            if not is_not_found_error(exc):
                raise

    async def _read(self, path: str) -> bytes:
        return self.fs._handle_agfs_read(await self.agfs.cat(path, fs_ctx=self.fs_ctx))

    def _relative(self, entry: _TransferEntry) -> str:
        return entry.source_uri[len(self.source) :].lstrip("/")

    async def prepare_files(
        self, manifest: tuple[_TransferEntry, ...], *, copy_semantic_sidecars: bool
    ) -> int:
        await self.catalog("begin_move", is_dir=self.is_dir, owner_id=self.lease.get("owner_id"))
        async with self._with_stage_lease():
            return await self._prepare_files(manifest, copy_semantic_sidecars)

    async def _can_publish_directory(self) -> bool:
        """Check for the local mount where directory rename publishes the staged tree."""
        try:
            mounts = await self.agfs.run("mounts")
        except AttributeError:
            return False
        local_mounts = [
            m for m in mounts if m["path"] == "/local" or m["path"].startswith("/local/")
        ]
        return (
            len(local_mounts) == 1
            and local_mounts[0]["path"] == "/local"
            and local_mounts[0]["fstype"] == "localfs"
        )

    async def _prepare_files(
        self, manifest: tuple[_TransferEntry, ...], copy_semantic_sidecars: bool
    ) -> int:
        directories = [
            self._relative(entry) for entry in manifest if entry.is_dir and not entry.target_exists
        ]
        files = [entry for entry in manifest if not entry.is_dir]
        source_entries: dict[str, str | None] = {
            self._relative(entry): None for entry in manifest if entry.is_dir
        }

        stage_tree = None
        if self.is_dir and not manifest[0].target_exists and await self._can_publish_directory():
            stage_tree = f"{self.stage_path}/incoming"
            for entry in manifest:
                if entry.is_dir:
                    await self.agfs.mkdir(
                        stage_tree + entry.target_path[len(self.target_path) :],
                        fs_ctx=self.fs_ctx,
                    )

        async def stage(numbered_entry: tuple[int, _TransferEntry]) -> dict | None:
            i, entry = numbered_entry
            relative = self._relative(entry)
            data = await self._read(entry.source_path)
            digest = sha256(data).hexdigest()
            source_entries[relative] = digest
            if entry.is_sidecar:
                if not copy_semantic_sidecars:
                    return None
                data = entry.rewrite_sidecar(data, self.source, self.target)
                digest = sha256(data).hexdigest()
            if entry.target_exists:
                await self.agfs._copy_file(
                    entry.target_path, f"{self.stage_path}/old-{i}", fs_ctx=self.fs_ctx
                )
            staged_path = (
                stage_tree + entry.target_path[len(self.target_path) :]
                if stage_tree is not None
                else f"{self.stage_path}/new-{i}"
            )
            await self.agfs.write(staged_path, data, fs_ctx=self.fs_ctx)
            return {
                "slot": i,
                "path": relative,
                "backup": entry.target_exists,
                "digest": digest,
            }

        staged = await bounded_map(enumerate(files), stage, concurrency=FILE_TASK_CONCURRENCY)
        published_files = [entry for entry in staged if entry is not None]
        await self.catalog(
            "stage_move",
            directories=directories,
            files=published_files,
            source_entries=source_entries,
        )
        if stage_tree is not None:
            await self.agfs.mv(stage_tree, self.target_path, fs_ctx=self.fs_ctx)
        else:
            for relative in directories:
                await self.agfs.mkdir(self._target(relative), fs_ctx=self.fs_ctx)

            async def publish(entry: dict) -> None:
                await self.agfs.mv(
                    f"{self.stage_path}/new-{entry['slot']}",
                    self._target(entry["path"]),
                    fs_ctx=self.fs_ctx,
                )

            await bounded_map(published_files, publish, concurrency=FILE_TASK_CONCURRENCY)
        return len(manifest) - (len(files) - len(published_files))

    def _target(self, relative: str) -> str:
        if not relative:
            return self.target_path
        return self.fs._uri_to_path(f"{self.target}/{relative}", ctx=self.ctx)

    async def rollback(self) -> None:
        receipt = (await self.catalog("abort_move")).get("aborted_move")
        if receipt is None:
            return

        if receipt.get("phase") == "prepared":
            async with self._with_stage_lease():
                await self._restore_files(receipt)
        await self._discard_staging()
        await self.catalog("finish_move")

    async def _restore_files(self, receipt: dict) -> None:
        async def restore(entry: dict) -> None:
            target = self._target(entry["path"])
            try:
                stat = await self.agfs.stat(target, bypass_cache=True)
                if stat["isDir"] or sha256(await self._read(target)).hexdigest() != entry["digest"]:
                    return
            except Exception as exc:
                if is_not_found_error(exc):
                    return
                raise
            if entry["backup"]:
                backup = f"{self.stage_path}/old-{entry['slot']}"
                if await self.fs._agfs_path_exists(backup):
                    await self.agfs.mv(backup, target, fs_ctx=self.fs_ctx)
            else:
                await self._remove(target)

        await bounded_map(receipt.get("files", ()), restore, concurrency=FILE_TASK_CONCURRENCY)
        for relative in reversed(receipt.get("directories", ())):
            path = self._target(relative)
            try:
                # Keep unrelated entries created in this directory.
                if await self.agfs.ls(path):
                    continue
            except Exception as exc:
                if not is_not_found_error(exc):
                    raise
                continue
            await self._remove(path)

    async def _check_original_source(self, receipt: dict) -> int:
        store = self.fs._get_vector_store()
        if store is None:
            raise RuntimeError("Item move requires the original store")
        for uri in self.source_uris:
            if await store.has_local_move_source_records(uri, self.is_dir, ctx=self.ctx):
                raise ConflictError(
                    "Item move source was reindexed before cleanup", resource=self.source
                )
        entries = await self.fs._prepare_transfer_entries(
            self.source,
            self.target,
            is_dir=self.is_dir,
            move=True,
            ctx=self.ctx,
            source_only=True,
        )
        expected = receipt["source_entries"]
        without_phase = "phase" not in receipt

        async def check(entry: _TransferEntry) -> None:
            relative = self._relative(entry)
            original = expected.get(relative)
            if without_phase and not entry.is_dir and isinstance(original, str) and ":" in original:
                raise ConflictError(
                    "This Item move committed using a preview receipt without source checksums. "
                    "Verify the destination, then move the remaining source to a new path to keep "
                    "it, or remove it if safe to discard and retry the original move.",
                    resource=self.source,
                )
            digest = (
                None if entry.is_dir else sha256(await self._read(entry.source_path)).hexdigest()
            )
            if relative not in expected or digest != original:
                raise ConflictError(
                    "Item move source changed before cleanup", resource=entry.source_uri
                )

        await bounded_map(entries, check, concurrency=FILE_TASK_CONCURRENCY)
        return sum(not entry.is_dir for entry in entries)

    async def retire_replaced_source(self, receipt: dict, *, source_redeclared: bool) -> None:
        """Leave both paths intact when a new move supersedes committed cleanup."""
        if not source_redeclared and self.is_dir == receipt.get("is_dir", self.is_dir):
            try:
                await self._check_original_source(receipt)
            except ConflictError:
                pass  # Keep the current source when cleanup cannot verify its identity.
            else:
                raise ConflictError("Item move still needs source cleanup", resource=self.source)
        if "phase" in receipt:
            await self._discard_staging()
        await self.catalog("finish_move")

    async def finish(self, receipt: dict | None = None) -> int:
        """Remove the old source under its lease. Retry only the original bytes."""
        if receipt is None or "phase" in receipt:
            await self._discard_staging()
        deleted = 0
        if await self.fs._agfs_path_exists(self.source_path):
            if receipt is not None:
                deleted = await self._check_original_source(receipt)
            await self._remove(self.source_path, recursive=self.is_dir)
        await self.catalog("finish_move")
        return deleted


async def recover_local_moves(fs: VikingFS) -> None:
    """Undo precommit publications before the service begins accepting requests."""
    store = fs._get_vector_store()
    if store is None:
        return
    for receipt in await store.list_local_item_moves():
        phase = receipt.get("phase")
        if phase is None:
            continue  # Preview receipts already committed and have no staged files.
        ctx = RequestContext(
            user=UserIdentifier(receipt["account_id"], "default"), role=Role(Role.ROOT)
        )
        operation_id = receipt["operation_id"]
        source, target = ("viking:/" + receipt[k] for k in ("from_uri", "to_uri"))
        is_dir = receipt["is_dir"]
        agfs = fs._async_agfs
        if phase == "committed":
            # Readable destinations need no recovery. Clean only the private backups.
            stage = _staging_path(fs, ctx, operation_id)
            if not await fs._agfs_path_exists(stage):
                continue
            requests = [{"path": stage, "kind": "tree"}]
        else:
            requests = [
                {"path": fs._uri_to_path(uri, ctx=ctx), "kind": "tree" if is_dir else "exact"}
                for uri in (source, target)
            ]
        if owner := receipt.get("owner_id"):
            lease = await agfs.pathlock_reacquire_batch(requests, owner)
        else:
            lease = await agfs.pathlock_acquire_batch(requests)
        try:
            move = LocalItemMove(fs, source, target, is_dir, operation_id, ctx, lease)
            if phase == "committed":
                await move._remove(stage, recursive=True)
            else:
                await move.rollback()
        finally:
            await agfs.pathlock_release(lease)
