# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Integrity checks for archive metadata and account backup path policy."""

import zipfile
from typing import Any

from openviking.storage.ovpack.format import (
    OVPACK_DENSE_FILENAME,
    OVPACK_INDEX_RECORDS_FILENAME,
    OVPACK_INTERNAL_DIR,
    OVPACK_MANIFEST_FILENAME,
    internal_zip_path,
    sha256_hex,
    validate_ovpack_rel_path,
)
from openviking_cli.exceptions import InvalidArgumentError

LIVE_CONTEXT_PATH = "live_context_nodes.jsonl"
MCP_REGISTRY_PATH = "mcps.json"


def validate_metadata_path(path: str) -> None:
    """Keep extension metadata separate from the archive's built-in files."""
    if not isinstance(path, str) or "\x00" in path:
        raise InvalidArgumentError(f"Invalid OVPack metadata path: {path}")
    validate_ovpack_rel_path(path, allow_root=False)
    if path.split("/", 1)[0] in {
        OVPACK_MANIFEST_FILENAME,
        OVPACK_INDEX_RECORDS_FILENAME,
        OVPACK_DENSE_FILENAME,
    }:
        raise InvalidArgumentError(f"Reserved OVPack metadata path: {path}")


def validate_backup_path(path: str) -> None:
    if not isinstance(path, str) or path not in {MCP_REGISTRY_PATH, LIVE_CONTEXT_PATH}:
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
        validate_metadata_path(path)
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
    return files
