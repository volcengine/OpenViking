# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Shared helpers for safe user-supplied path handling."""

import re
from collections.abc import Awaitable, Callable
from typing import NamedTuple
from urllib.parse import unquote

from openviking_cli.utils.uri import VikingURI

_UNSAFE_REL_PATH_RE = re.compile(r"(^|[\\/])\.\.($|[\\/])")
_WINDOWS_DRIVE_RE = re.compile(r"^[A-Za-z]:")


def _reject_encoded_path_escape(path: str) -> None:
    # Raw backslashes are accepted as Windows separators and normalized by
    # ``sanitize_relative_viking_path``. Decode only after splitting on both
    # raw separator forms so encoded separators cannot create a new segment.
    for segment in path.replace("\\", "/").split("/"):
        decoded = unquote(segment)
        if decoded != segment and (decoded in {".", ".."} or "/" in decoded or "\\" in decoded):
            raise ValueError(f"Unsafe relative path rejected: {path}")


def sanitize_relative_viking_path(rel_path: str) -> str:
    """Normalize a relative path for use inside Viking URI paths.

    The returned path always uses forward slashes. Absolute paths, Windows
    drive-prefixed paths, and parent-directory traversal are rejected with
    OS-independent checks.
    """
    if not rel_path:
        raise ValueError(f"Unsafe relative path rejected: {rel_path!r}")
    if rel_path.startswith("/") or rel_path.startswith("\\"):
        raise ValueError(f"Unsafe relative path rejected: {rel_path}")
    if _WINDOWS_DRIVE_RE.match(rel_path):
        raise ValueError(f"Unsafe relative path rejected: {rel_path}")
    if _UNSAFE_REL_PATH_RE.search(rel_path):
        raise ValueError(f"Unsafe relative path rejected: {rel_path}")
    _reject_encoded_path_escape(rel_path)
    return rel_path.replace("\\", "/")


def normalize_storage_path_segments(path: str) -> str:
    """Apply storage naming to whitespace-bearing segments of a slash-separated path."""
    return "/".join(
        VikingURI.sanitize_segment(segment)
        if any(character.isspace() for character in segment)
        else segment
        for segment in path.split("/")
    )


def validate_safe_viking_uri_path(uri: str) -> str:
    """Validate a literal storage path, where ``#`` is part of the filename."""
    normalized = VikingURI(uri.strip()).uri.rstrip("/")
    if "?" in normalized:
        raise ValueError(f"Unsafe Viking URI path rejected: {uri}")
    path = normalized[len(f"{VikingURI.SCHEME}://") :]
    if not path:
        return normalized
    safe_path = sanitize_relative_viking_path(path)
    if safe_path != path:
        raise ValueError(f"Unsafe Viking URI path rejected: {uri}")
    return normalized


def normalize_storage_target_uri(uri: str) -> str:
    """Return a safe Viking URI with whitespace-bearing path segments sanitized."""
    normalized = validate_safe_viking_uri_path(uri)
    prefix = f"{VikingURI.SCHEME}://"
    path = normalized[len(prefix) :]
    return f"{prefix}{normalize_storage_path_segments(path)}"


class StorageWriteTarget(NamedTuple):
    """Resolved canonical storage write target plus optional legacy source to rename."""

    target_uri: str
    rename_from_uri: str | None = None


async def resolve_storage_write_target(
    uri: str,
    *,
    exists: Callable[[str], Awaitable[bool]],
) -> StorageWriteTarget:
    """Keep existing parent directories literal and canonicalize leaf filenames on write."""
    validated = validate_safe_viking_uri_path(uri)
    canonical = normalize_storage_target_uri(validated)
    if canonical == validated:
        return StorageWriteTarget(validated)

    prefix = f"{VikingURI.SCHEME}://"
    segments = validated[len(prefix) :].split("/")
    last_index = len(segments) - 1
    resolved: list[str] = []
    creating_new = False
    rename_from_uri: str | None = None

    for index, segment in enumerate(segments):
        canonical_segment = normalize_storage_path_segments(segment)
        if canonical_segment == segment:
            resolved.append(segment)
            continue
        if creating_new:
            resolved.append(canonical_segment)
            continue

        base = "/".join(resolved)
        literal_uri = f"{prefix}{base}/{segment}" if base else f"{prefix}{segment}"
        if index == last_index:
            if await exists(literal_uri):
                rename_from_uri = literal_uri
            resolved.append(canonical_segment)
            continue

        if await exists(literal_uri):
            resolved.append(segment)
            continue

        resolved.append(canonical_segment)
        canonical_uri = (
            f"{prefix}{base}/{canonical_segment}" if base else f"{prefix}{canonical_segment}"
        )
        if not await exists(canonical_uri):
            creating_new = True

    return StorageWriteTarget(f"{prefix}{'/'.join(resolved)}", rename_from_uri)


async def resolve_storage_write_uri(
    uri: str,
    *,
    exists: Callable[[str], Awaitable[bool]],
) -> str:
    """Return the resolved storage target URI for a write."""
    return (await resolve_storage_write_target(uri, exists=exists)).target_uri


def safe_join_viking_uri(base_uri: str, rel_path: str) -> str:
    """Join a Viking URI base with a sanitized relative child path."""
    safe_rel_path = sanitize_relative_viking_path(rel_path)
    return VikingURI(base_uri).join(safe_rel_path).uri
