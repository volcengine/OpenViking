# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Disk-backed ZIP transport for a logical full dump directory."""

import shutil
import stat
import zipfile
from pathlib import Path

from openviking_cli.exceptions import InvalidArgumentError


def write_full_dump_archive(directory: str, destination: str) -> None:
    root = Path(directory)
    with zipfile.ZipFile(destination, "w", compression=zipfile.ZIP_STORED) as archive:
        for path in sorted(root.rglob("*")):
            if path.is_file():
                archive.write(path, path.relative_to(root).as_posix())


def extract_full_dump_archive(source: str, directory: str) -> None:
    """Accept stored regular files only; validate every name before extracting."""
    root = Path(directory)
    try:
        with zipfile.ZipFile(source) as archive:
            names = set()
            for entry in archive.infolist():
                name = entry.filename
                mode = stat.S_IFMT(entry.external_attr >> 16)
                if (
                    not name
                    or entry.orig_filename != name
                    or "\\" in name
                    or "\x00" in name
                    or name.startswith("/")
                    or any(part in {"", ".", ".."} for part in name.split("/"))
                    or name in names
                    or mode not in {0, stat.S_IFREG}
                    or entry.compress_type != zipfile.ZIP_STORED
                    or entry.file_size != entry.compress_size
                    or entry.flag_bits & 1
                ):
                    raise InvalidArgumentError("Unsafe or unsupported full dump ZIP entry")
                names.add(name)
            if "full-dump.json" not in names:
                raise InvalidArgumentError("Full dump ZIP is missing full-dump.json")
            if any(
                parent.as_posix() in names
                for name in names
                for parent in Path(name).parents
                if parent != Path(".")
            ):
                raise InvalidArgumentError("Full dump ZIP has conflicting file paths")
            for entry in archive.infolist():
                target = root / entry.filename
                target.parent.mkdir(parents=True, exist_ok=True)
                with archive.open(entry) as reader, target.open("xb") as writer:
                    shutil.copyfileobj(reader, writer, length=1024 * 1024)
    except (zipfile.BadZipFile, NotImplementedError, RuntimeError) as exc:
        raise InvalidArgumentError("Invalid full dump ZIP archive") from exc
