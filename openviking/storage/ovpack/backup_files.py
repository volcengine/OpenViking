# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Integrity checks for internal backup files."""

import zipfile
from typing import Any

from openviking.core.identifiers import validate_user_id
from openviking.storage.ovpack.format import OVPACK_INTERNAL_DIR, internal_zip_path, sha256_hex
from openviking_cli.exceptions import InvalidArgumentError

LIVE_CONTEXT_PATH = "live_context_nodes.jsonl"


def validate_backup_path(path: str) -> None:
    if not isinstance(path, str) or not (
        path in {"mcps.json", LIVE_CONTEXT_PATH}
        or (
            path.startswith("mcps/") and path.endswith(".json") and not validate_user_id(path[5:-5])
        )
    ):
        raise InvalidArgumentError(f"Invalid OVPack backup file path: {path}")


def read_backup_files(
    zf: zipfile.ZipFile, base_name: str, manifest: dict[str, Any]
) -> dict[str, bytes] | None:
    if "backup_files" not in manifest:
        return None
    entries = manifest["backup_files"]
    if not isinstance(entries, list):
        raise InvalidArgumentError("Invalid OVPack backup_files list")
    files = {}
    for entry in entries:
        if not isinstance(entry, dict) or set(entry) != {"path", "size", "sha256"}:
            raise InvalidArgumentError("Invalid OVPack backup file entry")
        path = entry["path"]
        validate_backup_path(path)
        if path in files:
            raise InvalidArgumentError(f"Duplicate OVPack backup file: {path}")
        zip_path = internal_zip_path(base_name, f"{OVPACK_INTERNAL_DIR}/{path}")
        if zf.namelist().count(zip_path) != 1:
            raise InvalidArgumentError(f"Missing or duplicate OVPack backup file: {path}")
        data = zf.read(zip_path)
        if (
            type(entry["size"]) is not int
            or len(data) != entry["size"]
            or sha256_hex(data) != entry["sha256"]
        ):
            raise InvalidArgumentError(f"OVPack backup file integrity mismatch: {path}")
        files[path] = data
    if LIVE_CONTEXT_PATH not in files:
        raise InvalidArgumentError(f"Missing OVPack backup file: {LIVE_CONTEXT_PATH}")
    return files
