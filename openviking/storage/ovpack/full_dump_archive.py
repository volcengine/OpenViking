# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Disk-backed ZIP transport for a logical full dump directory."""

import json
import shutil
import stat
import struct
import zipfile
from pathlib import Path

from openviking_cli.exceptions import InvalidArgumentError

MAX_ARCHIVE_ENTRIES = 100_000
MAX_CENTRAL_DIRECTORY_BYTES = 64 * 1024 * 1024
MAX_MANIFEST_BYTES = 32 * 1024 * 1024


def _preflight_archive(source: str) -> None:
    """Bound central-directory allocation before ZipFile creates any ZipInfo objects."""
    with open(source, "rb") as reader:
        reader.seek(0, 2)
        size = reader.tell()
        reader.seek(max(0, size - 65557))
        tail = reader.read()
        position = tail.rfind(b"PK\x05\x06")
        if position < 0 or len(tail) - position < 22:
            raise InvalidArgumentError("Invalid full dump ZIP end record")
        end = struct.unpack("<4s4H2LH", tail[position : position + 22])
        central_end = size - len(tail) + position
        if position + 22 + end[7] != len(tail) or end[1] or end[2]:
            raise InvalidArgumentError("Unsupported full dump ZIP end record")
        count, central_size, offset = end[4:7]
        if count == 0xFFFF or central_size == 0xFFFFFFFF or offset == 0xFFFFFFFF:
            reader.seek(max(0, central_end - 20))
            locator = reader.read(20)
            if len(locator) != 20 or locator[:4] != b"PK\x06\x07":
                raise InvalidArgumentError("Invalid full dump ZIP64 locator")
            _, disk, record_offset, disks = struct.unpack("<4sLQL", locator)
            if disk or disks != 1 or record_offset + 56 > central_end - 20:
                raise InvalidArgumentError("Unsupported full dump ZIP64 locator")
            reader.seek(record_offset)
            record = struct.unpack("<4sQ2H2L4Q", reader.read(56))
            if (
                record[0] != b"PK\x06\x06"
                or record[1] < 44
                or record_offset + 12 + record[1] != central_end - 20
                or record[4]
                or record[5]
                or record[6] != record[7]
            ):
                raise InvalidArgumentError("Unsupported full dump ZIP64 end record")
            count, central_size, offset = record[7:10]
            central_end = record_offset
        elif end[3] != count:
            raise InvalidArgumentError("Unsupported multi-disk full dump ZIP")
        if count > MAX_ARCHIVE_ENTRIES or central_size > MAX_CENTRAL_DIRECTORY_BYTES:
            raise InvalidArgumentError("Full dump ZIP exceeds entry or central-directory limit")
        if offset + central_size != central_end:
            raise InvalidArgumentError("Invalid full dump ZIP central-directory bounds")
        reader.seek(offset)
        actual_count = 0
        while reader.tell() < central_end:
            header = reader.read(46)
            if len(header) != 46 or header[:4] != b"PK\x01\x02":
                raise InvalidArgumentError("Invalid full dump ZIP central-directory entry")
            actual_count += 1
            if actual_count > MAX_ARCHIVE_ENTRIES:
                raise InvalidArgumentError("Full dump ZIP exceeds entry limit")
            reader.seek(sum(struct.unpack("<3H", header[28:34])), 1)
        if reader.tell() != central_end or actual_count != count:
            raise InvalidArgumentError("Invalid full dump ZIP central-directory count")


def write_full_dump_archive(directory: str, destination: str) -> None:
    root = Path(directory)
    if (root / "full-dump.json").stat().st_size > MAX_MANIFEST_BYTES:
        raise InvalidArgumentError("Full dump manifest exceeds size limit")
    count = 0
    with zipfile.ZipFile(destination, "w", compression=zipfile.ZIP_STORED) as archive:
        for path in sorted(root.rglob("*")):
            if path.is_file():
                count += 1
                if count > MAX_ARCHIVE_ENTRIES:
                    raise InvalidArgumentError("Full dump ZIP exceeds entry limit")
                archive.write(path, path.relative_to(root).as_posix())
    _preflight_archive(destination)


def extract_full_dump_archive(source: str, directory: str) -> None:
    """Validate bounded ZIP metadata and the inventory before creating any files."""
    root = Path(directory)
    try:
        _preflight_archive(source)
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
            manifest_entry = archive.getinfo("full-dump.json")
            if manifest_entry.file_size > MAX_MANIFEST_BYTES:
                raise InvalidArgumentError("Full dump manifest exceeds size limit")
            manifest = json.loads(archive.read(manifest_entry))
            inventory = manifest.get("files") if isinstance(manifest, dict) else None
            if not isinstance(inventory, dict) or names != {"full-dump.json", *inventory}:
                raise InvalidArgumentError("Full dump ZIP files do not match manifest inventory")
            for name, expected in inventory.items():
                if (
                    name == "full-dump.json"
                    or not isinstance(expected, dict)
                    or set(expected) != {"size", "sha256"}
                    or type(expected["size"]) is not int
                    or expected["size"] != archive.getinfo(name).file_size
                    or not isinstance(expected["sha256"], str)
                ):
                    raise InvalidArgumentError("Invalid full dump ZIP inventory entry")
            for entry in archive.infolist():
                target = root / entry.filename
                target.parent.mkdir(parents=True, exist_ok=True)
                with archive.open(entry) as reader, target.open("xb") as writer:
                    shutil.copyfileobj(reader, writer, length=1024 * 1024)
    except (
        zipfile.BadZipFile,
        NotImplementedError,
        RuntimeError,
        struct.error,
        ValueError,
        UnicodeError,
    ) as exc:
        raise InvalidArgumentError("Invalid full dump ZIP archive") from exc
