# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Shared binary-file detection and strict text decoding for content reads."""

from __future__ import annotations

from pathlib import PurePosixPath

from openviking_cli.exceptions import InvalidArgumentError, OpenVikingError

TYPESCRIPT_MPEG_TS_EXTENSION = ".ts"

MPEG_TS_PACKET_SIZE = 188
MPEG_TS_PROBE_PACKETS = 10
MPEG_TS_PROBE_BYTES = MPEG_TS_PACKET_SIZE * MPEG_TS_PROBE_PACKETS
MPEG_TS_SYNC_BYTE = 0x47

_BINARY_PROBE_BYTES = 8192
_MAX_DISALLOWED_CONTROL_RATIO = 0.05

# Unambiguous binary extensions rejected before reading file bodies.
# Deliberately excludes text-based `.svg` and ambiguous `.ts` (TypeScript vs MPEG-TS).
BINARY_READ_EXTENSIONS: frozenset[str] = frozenset(
    {
        # Images (raster / binary)
        ".png",
        ".jpg",
        ".jpeg",
        ".gif",
        ".bmp",
        ".webp",
        ".avif",
        ".heic",
        ".heif",
        ".ico",
        ".icns",
        ".tif",
        ".tiff",
        ".dib",
        ".sgi",
        ".jp2",
        ".psd",
        # Audio
        ".mp3",
        ".wav",
        ".ogg",
        ".oga",
        ".flac",
        ".aac",
        ".m4a",
        ".opus",
        ".ac3",
        ".wma",
        ".mid",
        ".midi",
        # Video
        ".mp4",
        ".m4v",
        ".avi",
        ".mov",
        ".mkv",
        ".webm",
        ".flv",
        ".wmv",
        ".mpg",
        ".mpeg",
        ".ogv",
        ".3gp",
        # Binary documents & ebooks
        ".pdf",
        ".doc",
        ".docx",
        ".ppt",
        ".pptx",
        ".xls",
        ".xlsx",
        ".odt",
        ".ods",
        ".odp",
        ".epub",
        ".pages",
        ".numbers",
        ".key",
        # Archives & packages
        ".zip",
        ".tar",
        ".gz",
        ".tgz",
        ".bz2",
        ".tbz2",
        ".xz",
        ".txz",
        ".zst",
        ".lz4",
        ".rar",
        ".7z",
        ".ovpack",
        ".dmg",
        ".iso",
        ".img",
        ".deb",
        ".rpm",
        ".apk",
        ".whl",
        # Compiled binaries, libraries, bytecode, databases
        ".exe",
        ".dll",
        ".so",
        ".dylib",
        ".bin",
        ".wasm",
        ".o",
        ".a",
        ".lib",
        ".pyc",
        ".pyo",
        ".pyd",
        ".class",
        ".jar",
        ".war",
        ".ear",
        ".db",
        ".sqlite",
        ".sqlite3",
        # Fonts
        ".ttf",
        ".otf",
        ".woff",
        ".woff2",
        ".eot",
        # Binary data / ML weights
        ".parquet",
        ".avro",
        ".orc",
        ".feather",
        ".arrow",
        ".npy",
        ".npz",
        ".pt",
        ".pth",
        ".onnx",
        ".safetensors",
        ".pkl",
        ".pickle",
        ".h5",
        ".hdf5",
    }
)

_BINARY_MAGIC_PREFIXES: tuple[bytes, ...] = (
    b"\x89PNG\r\n\x1a\n",
    b"\xff\xd8\xff",
    b"GIF87a",
    b"GIF89a",
    b"%PDF-1.",
    b"%PDF-2.",
    b"PK\x03\x04",
    b"PK\x05\x06",
    b"\x1f\x8b\x08",
    b"BZh",
    b"\xfd7zXZ\x00",
    b"7z\xbc\xaf\x27\x1c",
    b"Rar!\x1a\x07",
    b"\x7fELF",
    b"\xfe\xed\xfa\xce",
    b"\xfe\xed\xfa\xcf",
    b"\xce\xfa\xed\xfe",
    b"\xcf\xfa\xed\xfe",
    b"\xca\xfe\xba\xbe",
    b"\x00asm",
    b"SQLite format 3\x00",
    b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1",
    b"fLaC",
    b"OggS",
    b"ID3",
)

_RIFF_BINARY_KINDS: frozenset[bytes] = frozenset({b"WEBP", b"WAVE", b"AVI "})


def uri_suffix(uri: str) -> str:
    """Lowercased file extension of a URI, ignoring any query or fragment."""
    path = uri.split("#", 1)[0].split("?", 1)[0]
    return PurePosixPath(path).suffix.lower()


def uri_filename(uri: str) -> str:
    """Basename of a URI for download hints, falling back to ``download``."""
    path = uri.split("#", 1)[0].split("?", 1)[0]
    return PurePosixPath(path).name or "download"


def is_mpeg_ts(content: bytes) -> bool:
    """Detect MPEG-TS by checking sync bytes at packet boundaries."""
    if len(content) < MPEG_TS_PROBE_BYTES:
        return False
    return all(
        content[index * MPEG_TS_PACKET_SIZE] == MPEG_TS_SYNC_BYTE
        for index in range(MPEG_TS_PROBE_PACKETS)
    )


def is_known_binary_uri(uri: str) -> bool:
    """Return True when ``uri`` has an unambiguous binary file extension."""
    return uri_suffix(uri) in BINARY_READ_EXTENSIONS


def _has_binary_magic(sample: bytes) -> bool:
    if sample.startswith(_BINARY_MAGIC_PREFIXES):
        return True
    if len(sample) >= 12 and sample.startswith(b"RIFF") and sample[8:12] in _RIFF_BINARY_KINDS:
        return True
    if len(sample) >= 12 and sample[4:8] == b"ftyp":
        return True
    return False


def _has_excessive_control_chars(text: str) -> bool:
    sample = text[:_BINARY_PROBE_BYTES]
    if not sample:
        return False
    disallowed = sum(
        1
        for char in sample
        if (ord(char) < 32 and char not in "\t\n\r\f") or 0x7F <= ord(char) <= 0x9F
    )
    return disallowed / len(sample) > _MAX_DISALLOWED_CONTROL_RATIO


def binary_file_read_error(uri: str, *, hint: str | None = None) -> InvalidArgumentError:
    """Build the canonical ``INVALID_ARGUMENT`` error for binary text-read attempts."""
    if hint is None:
        filename = uri_filename(uri)
        hint = (
            "Use GET /api/v1/content/download "
            f'(or `ov get "{uri}" "./{filename}"`) to download the original file.'
        )
    return InvalidArgumentError(
        f"Binary file is not readable as text: {uri}. {hint}",
        details={"resource": uri, "expected": "text", "actual": "binary"},
    )


def is_binary_read_error(exc: OpenVikingError) -> bool:
    """Return True when ``exc`` is the structured binary-file read rejection."""
    return (
        isinstance(exc, InvalidArgumentError)
        and exc.details.get("expected") == "text"
        and exc.details.get("actual") == "binary"
    )


def decode_text_bytes_or_raise(raw: bytes, uri: str) -> str:
    """Decode text bytes for ``read`` or reject binary content with ``InvalidArgumentError``."""
    if not raw:
        return ""

    sample = raw[:_BINARY_PROBE_BYTES]
    if uri_suffix(uri) == TYPESCRIPT_MPEG_TS_EXTENSION and is_mpeg_ts(sample):
        raise binary_file_read_error(uri)
    if b"\x00" in sample or _has_binary_magic(sample):
        raise binary_file_read_error(uri)

    for encoding in ("utf-8", "gbk"):
        try:
            decoded = raw.decode(encoding)
        except UnicodeDecodeError:
            continue
        if _has_excessive_control_chars(decoded):
            raise binary_file_read_error(uri)
        return decoded

    raise binary_file_read_error(uri)
