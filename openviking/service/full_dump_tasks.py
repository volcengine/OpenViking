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

FULL_DUMP_TASK_TYPES = frozenset({"pack_backup_full"})
FULL_DUMP_ARTIFACT_DIR = "viking://upload/.full-dump-artifacts"
MANIFEST = "full-dump.json"


def validate_paths(names, limit):
    if (
        (limit is not None and len(names) > limit)
        or MANIFEST not in names
        or len(set(names)) != len(names)
    ):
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
            or (
                self.config.full_dump_max_bytes is not None
                and sum(sizes.values()) > self.config.full_dump_max_bytes
            )
        ):
            raise InvalidArgumentError("Full dump exceeds its manifest, file or total size limit")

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
                    or (
                        self.config.full_dump_max_bytes is not None
                        and total > self.config.full_dump_max_bytes
                    )
                    or (
                        self.config.full_dump_max_files is not None
                        and count >= self.config.full_dump_max_files
                    )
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
