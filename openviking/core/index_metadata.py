# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Structured metadata stored in the vector index's JSON ``metadata`` field."""

from __future__ import annotations

import json
import re
from typing import Any, Mapping, Sequence
from urllib.parse import urlsplit, urlunsplit

from pydantic import BaseModel, field_validator

from openviking_cli.exceptions import InvalidArgumentError

EXTERNAL_METADATA_MAX_BYTES = 32_768
INDEX_METADATA_MAX_BYTES = 60_000
INTERNAL_KEY_PREFIX = "__"
FILE_INFO_KEY = "__file_info"
SOURCE_KEY = "__source"
LEGACY_FILE_INFO_KEY = "file_info"
EXTERNAL_METADATA_MODES = frozenset({"merge", "replace"})
REQUEST_METADATA_MODES = frozenset({"merge", "replace", "clear"})


def is_internal_key(key: str) -> bool:
    """Return whether a top-level metadata key is reserved for internal use."""
    return key.startswith(INTERNAL_KEY_PREFIX)


def validate_metadata_mode(mode: str) -> str:
    """Validate an external request metadata_mode ('merge' | 'replace' | 'clear')."""
    if mode not in REQUEST_METADATA_MODES:
        raise InvalidArgumentError(
            f"Invalid metadata mode: {mode}. Supported: merge, replace, clear"
        )
    return mode


def _normalize_optional_str(value: Any) -> str | None:
    if not isinstance(value, str):
        return None
    stripped = value.strip()
    return stripped or None


_SCP_GIT_URI_RE = re.compile(r"^[A-Za-z0-9._-]+@[A-Za-z0-9._-]+:[^\\].*")


def _sanitize_source_uri(value: Any) -> str | None:
    uri = _normalize_optional_str(value)
    if uri is None:
        return None
    if "://" in uri:
        try:
            parts = urlsplit(uri)
        except ValueError:
            return None
        if not parts.scheme or parts.scheme.lower() == "file":
            return None
        netloc = parts.netloc.rsplit("@", 1)[-1] if "@" in parts.netloc else parts.netloc
        return urlunsplit((parts.scheme, netloc, parts.path, "", ""))
    if _SCP_GIT_URI_RE.match(uri):
        return uri.split("#", 1)[0].split("?", 1)[0]
    return None


class FileInfo(BaseModel):
    size: int | None = None
    created_by: str | None = None
    updated_by: str | None = None

    @field_validator("size", mode="before")
    @classmethod
    def normalize_size(cls, value: Any) -> int | None:
        return value if type(value) is int and value >= 0 else None

    @field_validator("created_by", "updated_by", mode="before")
    @classmethod
    def normalize_actor(cls, value: Any) -> str | None:
        return _normalize_optional_str(value)


class GitSourceInfo(BaseModel):
    branch: str | None = None
    commit: str | None = None

    @field_validator("branch", "commit", mode="before")
    @classmethod
    def normalize_text(cls, value: Any) -> str | None:
        return _normalize_optional_str(value)


class SourceInfo(BaseModel):
    kind: str | None = None
    uri: str | None = None
    original_name: str | None = None
    format: str | None = None
    git: GitSourceInfo | None = None

    @field_validator("kind", "original_name", "format", mode="before")
    @classmethod
    def normalize_text(cls, value: Any) -> str | None:
        return _normalize_optional_str(value)

    @field_validator("uri", mode="before")
    @classmethod
    def normalize_uri(cls, value: Any) -> str | None:
        return _sanitize_source_uri(value)

    @field_validator("git", mode="before")
    @classmethod
    def normalize_git(cls, value: Any) -> GitSourceInfo | None:
        if value is None:
            return None
        parsed = (
            value
            if isinstance(value, GitSourceInfo)
            else GitSourceInfo(branch=value.get("branch"), commit=value.get("commit"))
            if isinstance(value, Mapping)
            else None
        )
        return parsed if parsed is not None and parsed.model_dump(exclude_none=True) else None

    @classmethod
    def from_raw(cls, source: "SourceInfo | Mapping[str, Any] | None") -> "SourceInfo | None":
        if source is None:
            return None
        if isinstance(source, cls):
            return source if source.model_dump(exclude_none=True) else None
        if not isinstance(source, Mapping):
            return None
        info = cls(
            kind=source.get("kind") or source.get("type") or source.get("source_type"),
            uri=source.get("uri") or source.get("source") or source.get("path"),
            original_name=source.get("original_name") or source.get("original_filename"),
            format=source.get("format") or source.get("source_format"),
            git=source.get("git"),
        )
        return info if info.model_dump(exclude_none=True) else None


def deserialize_index_metadata(raw: str | Mapping[str, Any] | None) -> dict[str, Any]:
    if isinstance(raw, Mapping):
        return dict(raw)
    if not isinstance(raw, str) or not raw:
        return {}
    try:
        value = json.loads(raw)
    except (ValueError, TypeError):
        return {}
    return value if isinstance(value, dict) else {}


def _json_byte_len(data: Mapping[str, Any]) -> int:
    return len(json.dumps(data, ensure_ascii=False, separators=(",", ":")).encode("utf-8"))


def _extract_size(file_info: Any) -> int | None:
    if not isinstance(file_info, Mapping):
        return None
    return FileInfo(size=file_info.get("size")).size


def _legacy_file_size(description: Any) -> int | None:
    if not isinstance(description, str) or not description:
        return None
    legacy = deserialize_index_metadata(description)
    return _extract_size(legacy.get(LEGACY_FILE_INFO_KEY))


def read_record_metadata(record: Mapping[str, Any] | None) -> dict[str, Any]:
    """Read structured metadata from ``metadata`` with legacy ``description`` size fallback."""
    if not isinstance(record, Mapping):
        return {}
    data = deserialize_index_metadata(record.get("metadata"))
    if _extract_size(data.get(FILE_INFO_KEY)) is None:
        legacy_size = _legacy_file_size(record.get("description"))
        if legacy_size is not None:
            existing_fi = data.get(FILE_INFO_KEY)
            merged_fi = dict(existing_fi) if isinstance(existing_fi, Mapping) else {}
            merged_fi["size"] = legacy_size
            data[FILE_INFO_KEY] = merged_fi
    return data


def validate_external_metadata(metadata: Any) -> dict[str, Any]:
    """Validate user-supplied top-level metadata at the API boundary."""
    if not isinstance(metadata, dict):
        raise InvalidArgumentError("metadata must be a JSON object")
    for key in metadata:
        if not isinstance(key, str) or not key or "\0" in key:
            raise InvalidArgumentError("metadata keys must be non-empty strings without NUL")
        if is_internal_key(key):
            raise InvalidArgumentError(
                f"metadata key '{key}' is reserved for internal use "
                "(keys starting with '__' are read-only)"
            )
    try:
        serialized = json.dumps(
            metadata,
            ensure_ascii=False,
            separators=(",", ":"),
            allow_nan=False,
        )
    except (TypeError, ValueError) as exc:
        raise InvalidArgumentError(f"metadata must be valid JSON: {exc}") from exc
    if len(serialized.encode("utf-8")) > EXTERNAL_METADATA_MAX_BYTES:
        raise InvalidArgumentError(
            f"metadata exceeds maximum size of {EXTERNAL_METADATA_MAX_BYTES} bytes"
        )
    return json.loads(serialized)


def build_internal_metadata(
    *,
    size: Any = None,
    created_by: str | None = None,
    updated_by: str | None = None,
    source: SourceInfo | Mapping[str, Any] | None = None,
) -> dict[str, Any]:
    """Build a compact internal metadata dict containing only populated fields."""
    payload: dict[str, Any] = {}
    file_info = FileInfo(size=size, created_by=created_by, updated_by=updated_by).model_dump(
        exclude_none=True
    )
    if file_info:
        payload[FILE_INFO_KEY] = file_info
    source_info = SourceInfo.from_raw(source)
    if source_info is not None:
        payload[SOURCE_KEY] = source_info.model_dump(exclude_none=True)
    return payload


def _merge_dicts(existing: dict[str, Any], incoming: dict[str, Any]) -> dict[str, Any]:
    result = dict(existing)
    for key, value in incoming.items():
        previous = result.get(key)
        if isinstance(previous, dict) and isinstance(value, dict):
            result[key] = _merge_dicts(previous, value)
        else:
            result[key] = value
    return result


def _merge_external_patch(
    existing: dict[str, Any],
    incoming: dict[str, Any],
    *,
    preserve_nulls: bool = False,
) -> dict[str, Any]:
    """Apply RFC 7396 JSON Merge Patch to external keys (null deletes key)."""
    result = dict(existing)
    for key, value in incoming.items():
        if value is None:
            if preserve_nulls:
                result[key] = None
            else:
                result.pop(key, None)
        elif isinstance(value, dict):
            base = result.get(key)
            result[key] = _merge_external_patch(
                base if isinstance(base, dict) else {},
                value,
                preserve_nulls=preserve_nulls,
            )
        else:
            result[key] = value
    return result


def _merge_file_info(existing: Any, incoming: Any) -> dict[str, Any]:
    existing_dict = dict(existing) if isinstance(existing, Mapping) else {}
    incoming_dict = dict(incoming) if isinstance(incoming, Mapping) else {}
    merged = _merge_dicts(existing_dict, incoming_dict)

    existing_info = FileInfo.model_validate(existing_dict)
    incoming_info = FileInfo.model_validate(incoming_dict)

    for field_name, field_value in (
        ("size", incoming_info.size if incoming_info.size is not None else existing_info.size),
        ("created_by", existing_info.created_by or incoming_info.created_by),
        ("updated_by", incoming_info.updated_by or existing_info.updated_by),
    ):
        if field_value is None:
            merged.pop(field_name, None)
        else:
            merged[field_name] = field_value
    return merged


def _merge_internal_partition(existing: dict[str, Any], incoming: dict[str, Any]) -> dict[str, Any]:
    result = dict(existing)
    for key, value in incoming.items():
        if key == FILE_INFO_KEY:
            merged_fi = _merge_file_info(result.get(FILE_INFO_KEY), value)
            if merged_fi:
                result[FILE_INFO_KEY] = merged_fi
            else:
                result.pop(FILE_INFO_KEY, None)
        elif key == SOURCE_KEY:
            source_info = SourceInfo.from_raw(value)
            if source_info is not None:
                result[SOURCE_KEY] = source_info.model_dump(exclude_none=True)
        elif isinstance(result.get(key), dict) and isinstance(value, dict):
            result[key] = _merge_dicts(result[key], value)
        elif value is not None:
            result[key] = value
    return result


def _split_metadata(data: Mapping[str, Any]) -> tuple[dict[str, Any], dict[str, Any]]:
    internal: dict[str, Any] = {}
    external: dict[str, Any] = {}
    for key, value in data.items():
        (internal if is_internal_key(key) else external)[key] = value
    return internal, external


def merge_index_metadata(
    existing: str | Mapping[str, Any] | None,
    incoming: str | Mapping[str, Any] | None,
    *,
    external_mode: str = "merge",
    preserve_nulls: bool = False,
) -> dict[str, Any]:
    """Merge structured index metadata while isolating ``__*`` internal and external keys."""
    if external_mode not in EXTERNAL_METADATA_MODES:
        raise ValueError(f"invalid external_mode: {external_mode}")

    existing_internal, existing_external = _split_metadata(deserialize_index_metadata(existing))
    incoming_internal, incoming_external = _split_metadata(deserialize_index_metadata(incoming))

    merged_internal = _merge_internal_partition(existing_internal, incoming_internal)
    merged_external = (
        dict(incoming_external)
        if external_mode == "replace"
        else _merge_external_patch(
            existing_external, incoming_external, preserve_nulls=preserve_nulls
        )
    )

    if merged_external and _json_byte_len(merged_external) > EXTERNAL_METADATA_MAX_BYTES:
        raise InvalidArgumentError(
            f"metadata exceeds maximum size of {EXTERNAL_METADATA_MAX_BYTES} bytes"
        )

    merged = {**merged_internal, **merged_external}
    if merged and _json_byte_len(merged) > INDEX_METADATA_MAX_BYTES:
        raise InvalidArgumentError(
            f"index metadata exceeds maximum size of {INDEX_METADATA_MAX_BYTES} bytes"
        )
    return merged


def file_size_from_metadata(
    metadata: str | Mapping[str, Any] | None,
    *,
    fallback_description: str | None = None,
) -> int | None:
    data = deserialize_index_metadata(metadata)
    size = _extract_size(data.get(FILE_INFO_KEY))
    if size is not None:
        return size
    return _legacy_file_size(fallback_description)


def extract_entry_metadata(records: Sequence[Mapping[str, Any]], *, is_dir: bool) -> dict[str, Any]:
    """Extract structured index metadata for a node (L0 preferred over L1 for directories)."""
    levels = (0, 1) if is_dir else (2,)
    by_level: dict[int, dict[str, Any]] = {}
    for record in records:
        level = record.get("level")
        if level in levels and level not in by_level:
            meta = read_record_metadata(record)
            if meta:
                by_level[level] = meta
    for level in levels:
        if level in by_level:
            return by_level[level]
    return {}
