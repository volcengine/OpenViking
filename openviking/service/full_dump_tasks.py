# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Transfer FullDump v1 directories without a server-side outer ZIP."""

import json
import re
import shutil
import tempfile
from contextlib import suppress
from pathlib import Path

import anyio

from openviking.pyagfs.exceptions import AGFSNotFoundError
from openviking.storage.ovpack.format import sha256_file
from openviking.storage.ovpack.full_dump import _disk, _read_json
from openviking_cli.exceptions import InvalidArgumentError

FULL_DUMP_TASK_TYPES = frozenset({"pack_backup_full", "pack_restore_full"})
FULL_DUMP_ARTIFACT_DIR = "viking://upload/.full-dump-artifacts"
MANIFEST = "full-dump.json"


def validate_paths(names, limit):
    if len(names) > limit or MANIFEST not in names or len(set(names)) != len(names):
        raise InvalidArgumentError("Invalid full dump file list")
    paths = set(names)
    for name in names:
        if (
            len(name) > 1024
            or not re.fullmatch(r"[A-Za-z0-9_.@/-]+", name)
            or any(part in {"", ".", ".."} for part in name.split("/"))
            or any(parent.as_posix() in paths for parent in Path(name).parents)
        ):
            raise InvalidArgumentError("Invalid or conflicting full dump file path")


def _manifest_inventory(path):
    manifest = _read_json(path)
    files = manifest.get("files") if isinstance(manifest, dict) else None
    if not isinstance(files, dict) or MANIFEST in files:
        raise InvalidArgumentError("Invalid full dump inventory")
    return files


class FullDumpTransfer:
    def __init__(self, dump, store, config):
        self.dump = dump
        self.store = store
        self.config = config

    def check_sizes(self, sizes):
        if (
            sizes[MANIFEST] > self.config.full_dump_manifest_max_bytes
            or max(sizes.values()) > self.store.temp_cfg.shared_max_size_bytes
            or sum(sizes.values()) > self.config.full_dump_max_bytes
        ):
            raise InvalidArgumentError("Full dump exceeds its manifest, file or total size limit")

    async def uploaded_sizes(self, files, ctx, *, check_expiry=False):
        validate_paths([item["path"] for item in files], self.config.full_dump_max_files)
        if len({item["temp_file_id"] for item in files}) != len(files):
            raise InvalidArgumentError("Full dump upload IDs must be unique")
        sizes = {}
        for item in files:
            sizes[item["path"]] = await self.store.full_dump_upload_size(
                item["temp_file_id"], ctx, check_expiry=check_expiry
            )
        self.check_sizes(sizes)
        return sizes

    async def bundle_uploads(self, manifest_id, part_ids, ctx):
        size = await self.store.full_dump_upload_size(manifest_id, ctx, check_expiry=True)
        self.check_sizes({MANIFEST: size})
        resolved = await self.store.resolve_for_consume(manifest_id, ctx, purpose="full_dump")
        try:
            inventory = await _disk(_manifest_inventory, resolved.local_path)
        finally:
            await resolved.cleanup()
        names = sorted(inventory)
        validate_paths([MANIFEST, *names], self.config.full_dump_max_files)
        if len(names) != len(part_ids):
            raise InvalidArgumentError("Full dump part_temp_file_ids count does not match manifest")
        return [
            {"path": MANIFEST, "temp_file_id": manifest_id},
            *[
                {"path": name, "temp_file_id": upload_id}
                for name, upload_id in zip(names, part_ids, strict=True)
            ],
        ]

    async def archive(self, task_id, args, ctx, vfs, write_chunks):
        root = f"{FULL_DUMP_ARTIFACT_DIR}/{task_id}"
        with suppress(AGFSNotFoundError):
            await vfs.remove_files(root, recursive=True, ctx=ctx)
        directory = Path(tempfile.mkdtemp(prefix="ov-full-backup-"))
        try:
            dump_dir = directory / "dump"
            total, count = 0, 0

            async def check_part(part, _path):
                nonlocal total, count
                total += part["size"]
                count += 1
                if (
                    part["size"] > self.store.temp_cfg.shared_max_size_bytes
                    or total > self.config.full_dump_max_bytes
                    or count >= self.config.full_dump_max_files
                ):
                    raise InvalidArgumentError("Full dump parts exceed the file or total budget")

            await self.dump.backup(
                str(dump_dir),
                ctx,
                include_vectors=True,
                on_part_ready=check_part,
                **args,
            )
            manifest = dump_dir / MANIFEST
            manifest_size = manifest.stat().st_size
            self.check_sizes({MANIFEST: manifest_size})
            inventory = await _disk(_manifest_inventory, manifest)
            validate_paths([MANIFEST, *inventory], self.config.full_dump_max_files)
            _, digest = await _disk(sha256_file, str(manifest))
            files = {MANIFEST: {"size": manifest_size, "sha256": digest}, **inventory}
            self.check_sizes({name: entry["size"] for name, entry in files.items()})
            download = f"/api/v1/pack/download/{task_id}"
            index = []
            for pos, (name, entry) in enumerate(files.items()):
                size = await write_chunks(vfs, dump_dir / name, f"{root}/{pos}", ctx)
                if size != entry["size"]:
                    raise InvalidArgumentError("Full dump file changed while publishing")
                suffix = "manifest" if pos == 0 else f"parts/{pos}"
                index.append({"path": name, **entry, "download_path": f"{download}/{suffix}"})
            await vfs.write_file_bytes(
                f"{root}/index.json", json.dumps({"files": index}).encode(), ctx=ctx
            )
            return {"file_count": len(index), "download_path": download}
        except BaseException:
            with anyio.CancelScope(shield=True), suppress(AGFSNotFoundError):
                await vfs.remove_files(root, recursive=True, ctx=ctx)
            raise
        finally:
            with anyio.CancelScope(shield=True):
                await _disk(shutil.rmtree, directory)

    async def restore(self, files, ctx, before_write):
        from openviking.service.pack_tasks import build_store_part_resolver

        sizes = await self.uploaded_sizes(files, ctx)
        uploads = {item["path"]: item["temp_file_id"] for item in files}
        positions = {name: pos for pos, name in enumerate(uploads, 1)}
        resolve_part = build_store_part_resolver(
            self.store, list(uploads.values()), ctx, purpose="full_dump"
        )
        directory = Path(tempfile.mkdtemp(prefix="ov-full-restore-"))

        async def materialize(name):
            async with resolve_part(positions[name]) as local_path:
                target = directory / name
                if Path(local_path).stat().st_size != sizes[name]:
                    raise InvalidArgumentError("Full dump upload length changed")
                await _disk(target.parent.mkdir, parents=True, exist_ok=True)
                # The upload store and this staging directory share the temp filesystem.
                await _disk(Path(local_path).replace, target)

        try:
            await materialize(MANIFEST)
            inventory = await _disk(_manifest_inventory, directory / MANIFEST)
            if set(inventory) != sizes.keys() - {MANIFEST}:
                raise InvalidArgumentError("Full dump uploads do not match manifest inventory")
            for name, entry in inventory.items():
                if not isinstance(entry, dict) or entry.get("size") != sizes[name]:
                    raise InvalidArgumentError("Full dump upload length does not match manifest")
                await materialize(name)
            # FullDump verifies the inventory SHA-256 and all account bundles before before_write.
            await self.dump.restore(
                str(directory), ctx, maintenance=True, before_write=before_write
            )
        finally:
            with anyio.CancelScope(shield=True):
                await _disk(shutil.rmtree, directory)
