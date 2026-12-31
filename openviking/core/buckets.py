# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Bucket URI classification and construction helpers.

Every bucket under ``viking://buckets`` is described by a declarative layout in
:data:`_BUCKET_KIND_SPECS`.  Layout tokens are literal path segments plus
``{owner}`` and ``{bucket_id}`` placeholders.  Item buckets are the ``items``
bucket kind; ``bucket_id`` is the Item UUID.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any, Literal, Sequence

from openviking.core.identifiers import validate_user_id
from openviking.core.namespace import uri_parts
from openviking.storage.internal_names import is_storage_internal_name
from openviking.utils.path_safety import (
    is_safe_viking_uri_component,
    validate_safe_viking_uri_path,
)

BucketScope = Literal["shared", "private"]


@dataclass(frozen=True)
class _BucketKindSpec:
    kind: str
    layout: tuple[str, ...]
    scope: BucketScope


_BUCKET_KIND_SPECS: tuple[_BucketKindSpec, ...] = (
    _BucketKindSpec("items", ("items", "{bucket_id}"), "shared"),
    _BucketKindSpec("items", ("user", "{owner}", "items", "{bucket_id}"), "private"),
    _BucketKindSpec("memory", ("user", "{owner}", "memory"), "private"),
    _BucketKindSpec("temp", ("temp", "{owner}"), "private"),
    _BucketKindSpec("resources", ("resources",), "shared"),
    _BucketKindSpec("public_ttl", ("public_ttl",), "shared"),
)


@dataclass(frozen=True)
class BucketUri:
    """Classified URI inside the buckets namespace."""

    kind: str
    scope: BucketScope
    owner_user_id: str | None
    bucket_id: str | None
    relative_path: str
    bucket_root: str


def is_safe_bucket_component(part: str) -> bool:
    """Return whether one path segment is safe inside a bucket URI."""
    return is_safe_viking_uri_component(part) and not is_storage_internal_name(part)


def _are_safe_bucket_components(parts: Sequence[str]) -> bool:
    return bool(parts) and all(is_safe_bucket_component(part) for part in parts)


def _match_bucket_layout(
    parts: Sequence[str],
) -> tuple[_BucketKindSpec, str | None, str | None, list[str]] | None:
    if not parts or parts[0] != "buckets":
        return None
    path = parts[1:]
    for spec in _BUCKET_KIND_SPECS:
        owner_user_id: str | None = None
        bucket_id: str | None = None
        index = 0
        matched = True
        for token in spec.layout:
            if index >= len(path):
                if not token.startswith("{"):
                    matched = False
                    break
                continue
            part = path[index]
            index += 1
            if token == "{owner}":
                if validate_user_id(part):
                    matched = False
                    break
                owner_user_id = part
            elif token == "{bucket_id}":
                if not is_safe_bucket_component(part):
                    matched = False
                    break
                bucket_id = part
            elif part != token:
                matched = False
                break
        if not matched:
            continue
        relative = list(path[index:])
        return spec, owner_user_id, bucket_id, relative
    return None


def classify_bucket_uri(uri: str) -> BucketUri | None:
    """Classify any URI inside a declared bucket layout, including its root."""
    if not isinstance(uri, str) or "?" in uri:
        return None
    try:
        parts = uri_parts(uri)
    except ValueError:
        return None
    matched = _match_bucket_layout(parts)
    if matched is None:
        return None
    spec, owner_user_id, bucket_id, relative = matched
    if relative and not _are_safe_bucket_components(relative):
        return None
    return BucketUri(
        kind=spec.kind,
        scope=spec.scope,
        owner_user_id=owner_user_id,
        bucket_id=bucket_id,
        relative_path="/".join(relative),
        bucket_root=f"viking://buckets/{'/'.join(parts[1 : 1 + len(spec.layout)])}",
    )


def parse_bucket_uri(uri: str) -> BucketUri | None:
    """Parse an exact file URI under a declared bucket layout."""
    ref = classify_bucket_uri(uri)
    if ref is None or not ref.relative_path:
        return None
    return ref


def bucket_root_uri(
    kind: str,
    *,
    owner_user_id: str | None = None,
    bucket_id: str | None = None,
) -> str:
    """Build a validated bucket root URI for the given kind and scope."""
    for spec in _BUCKET_KIND_SPECS:
        if spec.kind != kind:
            continue
        if ("{owner}" in spec.layout) != (owner_user_id is not None):
            continue
        if ("{bucket_id}" in spec.layout) != (bucket_id is not None):
            continue
        segments: list[str] = []
        for token in spec.layout:
            if token == "{owner}":
                if owner_user_id is None:
                    raise ValueError("Bucket layout requires an owner user id")
                validation_error = validate_user_id(owner_user_id)
                if validation_error:
                    raise ValueError(f"Invalid bucket owner user id: {validation_error}")
                segments.append(owner_user_id)
            elif token == "{bucket_id}":
                if bucket_id is None:
                    raise ValueError("Bucket layout requires a bucket id")
                if not is_safe_bucket_component(bucket_id):
                    raise ValueError("Bucket id is not a safe path component")
                segments.append(bucket_id)
            else:
                segments.append(token)
        return f"viking://buckets/{'/'.join(segments)}"
    raise ValueError(f"Unsupported bucket kind or scope: {kind}")


def bucket_file_uri(bucket_root: str, relative_path: str) -> str:
    """Build a safe exact file URI inside a bucket root."""
    if not isinstance(bucket_root, str) or not bucket_root:
        raise ValueError("Bucket root must not be empty")
    try:
        root_parts = uri_parts(bucket_root)
    except ValueError as exc:
        raise ValueError("Bucket root must be a viking://buckets URI") from exc
    if len(root_parts) < 2 or root_parts[0] != "buckets":
        raise ValueError("Bucket root must be a viking://buckets URI")
    if not isinstance(relative_path, str) or not relative_path:
        raise ValueError("Bucket file path must not be empty")
    if not _are_safe_bucket_components(relative_path.split("/")):
        raise ValueError("Unsafe bucket file path")
    candidate = f"{bucket_root.rstrip('/')}/{relative_path}"
    if validate_safe_viking_uri_path(candidate) != candidate:
        raise ValueError("Unsafe bucket file path")
    return candidate


def is_valid_bucket_file_uri(uri: Any) -> bool:
    """Return whether ``uri`` is a safe exact file URI under buckets."""
    if not isinstance(uri, str) or parse_bucket_uri(uri) is None:
        return False
    try:
        return validate_safe_viking_uri_path(uri) == uri
    except ValueError:
        return False
