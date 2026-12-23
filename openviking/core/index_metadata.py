# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Structured metadata stored in the vector index's description field."""

from __future__ import annotations

import json
from typing import Any, Mapping
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit

from pydantic import BaseModel, Field, ValidationError, field_validator

from openviking_cli.exceptions import InvalidArgumentError

EXTERNAL_METADATA_MAX_BYTES = 32_768
INDEX_METADATA_MAX_BYTES = 60_000
RESERVED_INTERNAL_KEYS = frozenset({"file_info"})
INTERNAL_KEY_PREFIX = "__"
EXTERNAL_METADATA_MODES = frozenset({"keep", "merge", "replace"})

_SENSITIVE_QUERY_KEYWORDS = ("token", "secret", "password", "passwd", "key", "sig", "auth")


def is_internal_key(key: str) -> bool:
    """Return whether a top-level metadata key is reserved for internal use."""
    return key in RESERVED_INTERNAL_KEYS or key.startswith(INTERNAL_KEY_PREFIX)


def _normalize_optional_str(value: Any) -> str | None:
    if not isinstance(value, str):
        return None
    stripped = value.strip()
    return stripped or None


def _sanitize_source_uri(value: Any) -> str | None:
    uri = _normalize_optional_str(value)
    if uri is None or "://" not in uri:
        return uri
    try:
        parts = urlsplit(uri)
    except ValueError:
        return uri
    netloc = parts.netloc
    if "@" in netloc:
        netloc = netloc.rsplit("@", 1)[-1]
    query = parts.query
    if query:
        filtered = [
            (k, v)
            for k, v in parse_qsl(query, keep_blank_values=True)
            if not any(word in k.lower() for word in _SENSITIVE_QUERY_KEYWORDS)
        ]
        query = urlencode(filtered)
    return urlunsplit((parts.scheme, netloc, parts.path, query, ""))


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

    def to_compact_dict(self) -> dict[str, Any]:
        return self.model_dump(exclude_none=True)


class SourceInfo(BaseModel):
    kind: str | None = None
    uri: str | None = None
    original_name: str | None = None
    format: str | None = None

    @field_validator("kind", "original_name", "format", mode="before")
    @classmethod
    def normalize_text(cls, value: Any) -> str | None:
        return _normalize_optional_str(value)

    @field_validator("uri", mode="before")
    @classmethod
    def normalize_uri(cls, value: Any) -> str | None:
        return _sanitize_source_uri(value)

    def to_compact_dict(self) -> dict[str, Any]:
        return self.model_dump(exclude_none=True)

    @classmethod
    def from_raw(cls, source: "SourceInfo | Mapping[str, Any] | None") -> "SourceInfo | None":
        if source is None:
            return None
        if isinstance(source, cls):
            return source if source.to_compact_dict() else None
        if not isinstance(source, Mapping):
            return None
        info = cls(
            kind=source.get("kind") or source.get("type") or source.get("source_type"),
            uri=source.get("uri") or source.get("source") or source.get("path"),
            original_name=source.get("original_name") or source.get("original_filename"),
            format=source.get("format") or source.get("source_format"),
        )
        return info if info.to_compact_dict() else None


class IndexMetadata(BaseModel):
    file_info: FileInfo = Field(default_factory=FileInfo)


def deserialize_index_metadata(description: str | Mapping[str, Any] | None) -> dict[str, Any]:
    if isinstance(description, Mapping):
        return dict(description)
    if not isinstance(description, str) or not description:
        return {}
    try:
        value = json.loads(description)
    except (ValueError, TypeError):
        return {}
    return value if isinstance(value, dict) else {}


def serialize_index_metadata(data: Mapping[str, Any]) -> str:
    return json.dumps(data, ensure_ascii=False, separators=(",", ":"))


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
                "('file_info' and keys starting with '__' are read-only)"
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
    file_info = FileInfo(size=size, created_by=created_by, updated_by=updated_by).to_compact_dict()
    if file_info:
        payload["file_info"] = file_info
    source_info = SourceInfo.from_raw(source)
    if source_info is not None:
        payload["__source"] = source_info.to_compact_dict()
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


def _merge_external_patch(existing: dict[str, Any], incoming: dict[str, Any]) -> dict[str, Any]:
    """Apply RFC 7396 JSON Merge Patch to external keys (null deletes key)."""
    result = dict(existing)
    for key, value in incoming.items():
        if value is None:
            result.pop(key, None)
        elif isinstance(result.get(key), dict) and isinstance(value, dict):
            result[key] = _merge_external_patch(result[key], value)
        else:
            result[key] = value
    return result


def _merge_file_info(existing: Any, incoming: Any) -> dict[str, Any]:
    existing_dict = dict(existing) if isinstance(existing, Mapping) else {}
    incoming_dict = dict(incoming) if isinstance(incoming, Mapping) else {}
    merged = _merge_dicts(existing_dict, incoming_dict)

    existing_info = FileInfo.model_validate(existing_dict)
    incoming_info = FileInfo.model_validate(incoming_dict)

    size = incoming_info.size if incoming_info.size is not None else existing_info.size
    created_by = existing_info.created_by or incoming_info.created_by
    updated_by = incoming_info.updated_by or existing_info.updated_by

    for field_name, field_value in (
        ("size", size),
        ("created_by", created_by),
        ("updated_by", updated_by),
    ):
        if field_value is None:
            merged.pop(field_name, None)
        else:
            merged[field_name] = field_value
    return merged


def _merge_internal_partition(existing: dict[str, Any], incoming: dict[str, Any]) -> dict[str, Any]:
    result = dict(existing)
    for key, value in incoming.items():
        if key == "file_info":
            merged_fi = _merge_file_info(result.get("file_info"), value)
            if merged_fi:
                result["file_info"] = merged_fi
            else:
                result.pop("file_info", None)
        elif key == "__source":
            source_info = SourceInfo.from_raw(value)
            if source_info is not None:
                result["__source"] = source_info.to_compact_dict()
        elif isinstance(result.get(key), dict) and isinstance(value, dict):
            result[key] = _merge_dicts(result[key], value)
        elif value is not None:
            result[key] = value
    return result


def _split_metadata(data: Mapping[str, Any]) -> tuple[dict[str, Any], dict[str, Any]]:
    internal: dict[str, Any] = {}
    external: dict[str, Any] = {}
    for key, value in data.items():
        if is_internal_key(key):
            internal[key] = value
        else:
            external[key] = value
    return internal, external


def merge_index_metadata(
    existing: str | Mapping[str, Any] | None,
    incoming: str | Mapping[str, Any] | None,
    *,
    external_mode: str = "merge",
) -> str:
    """Merge structured index metadata while isolating internal and external keys."""
    if external_mode not in EXTERNAL_METADATA_MODES:
        raise ValueError(f"invalid external_mode: {external_mode}")

    existing_internal, existing_external = _split_metadata(deserialize_index_metadata(existing))
    incoming_internal, incoming_external = _split_metadata(deserialize_index_metadata(incoming))

    merged_internal = _merge_internal_partition(existing_internal, incoming_internal)
    if external_mode == "keep":
        merged_external = dict(existing_external)
    elif external_mode == "replace":
        merged_external = dict(incoming_external)
    else:
        merged_external = _merge_external_patch(existing_external, incoming_external)

    if external_mode in {"merge", "replace"} and merged_external:
        external_bytes = len(serialize_index_metadata(merged_external).encode("utf-8"))
        if external_bytes > EXTERNAL_METADATA_MAX_BYTES:
            raise InvalidArgumentError(
                f"metadata exceeds maximum size of {EXTERNAL_METADATA_MAX_BYTES} bytes"
            )

    merged = {**merged_internal, **merged_external}
    serialized = serialize_index_metadata(merged)
    if len(serialized.encode("utf-8")) > INDEX_METADATA_MAX_BYTES:
        raise InvalidArgumentError(
            f"index metadata exceeds maximum size of {INDEX_METADATA_MAX_BYTES} bytes"
        )
    return serialized


def combine_description_patches(
    base_value: str | Mapping[str, Any] | None,
    base_mode: str,
    incoming_value: str | Mapping[str, Any] | None,
    incoming_mode: str,
) -> tuple[str, str]:
    """Coalesce two description patches while preserving external replace/merge intent."""
    if base_mode not in EXTERNAL_METADATA_MODES or incoming_mode not in EXTERNAL_METADATA_MODES:
        raise ValueError(f"invalid description patch modes: {base_mode}, {incoming_mode}")
    base_internal, base_external = _split_metadata(deserialize_index_metadata(base_value))
    inc_internal, inc_external = _split_metadata(deserialize_index_metadata(incoming_value))

    merged_internal = _merge_internal_partition(base_internal, inc_internal)
    if incoming_mode == "replace":
        mode = "replace"
        merged_external = dict(inc_external)
    elif incoming_mode == "keep":
        mode = base_mode
        merged_external = dict(base_external)
    elif base_mode == "replace":
        mode = "replace"
        merged_external = _merge_external_patch(base_external, inc_external)
    else:
        mode = "merge"
        merged_external = _merge_external_patch(base_external, inc_external)

    combined = {**merged_internal, **merged_external}
    return serialize_index_metadata(combined), mode


def file_size_from_metadata(description: str | None) -> int | None:
    try:
        return IndexMetadata.model_validate(deserialize_index_metadata(description)).file_info.size
    except ValidationError:
        return None
