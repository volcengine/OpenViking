# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Structured metadata stored in the vector index's description field."""

import json
from typing import Any

from pydantic import BaseModel, Field, ValidationError, field_validator

from openviking.utils.time_utils import parse_iso_datetime


class FileInfo(BaseModel):
    size: int | None = None

    @field_validator("size", mode="before")
    @classmethod
    def normalize_size(cls, value: Any) -> int | None:
        return value if type(value) is int and value >= 0 else None


class IndexMetadata(BaseModel):
    file_info: FileInfo = Field(default_factory=FileInfo)


def tree_node_stat(value: Any, *, is_dir: bool) -> dict[str, Any] | None:
    """Select a complete physical node snapshot, never size/time from the index record."""
    if not isinstance(value, dict) or value.get("isDir") is not is_dir:
        return None
    size, mode, mtime = value.get("size"), value.get("mode"), value.get("modTime")
    if type(size) is not int or size < 0 or type(mode) is not int or mode < 0:
        return None
    if not isinstance(mtime, str):
        return None
    try:
        parse_iso_datetime(mtime)
    except ValueError:
        return None
    return {"size": size, "mode": mode, "modTime": mtime, "isDir": is_dir}


def deserialize_index_metadata(description: str | None) -> dict[str, Any]:
    if not isinstance(description, str) or not description:
        return {}
    try:
        value = json.loads(description)
    except (ValueError, TypeError):
        return {}
    return value if isinstance(value, dict) else {}


def _merge_dicts(existing: dict[str, Any], incoming: dict[str, Any]) -> dict[str, Any]:
    result = dict(existing)
    for key, value in incoming.items():
        previous = result.get(key)
        if isinstance(previous, dict) and isinstance(value, dict):
            result[key] = _merge_dicts(previous, value)
        else:
            result[key] = value
    return result


def merge_index_metadata(existing: str | None, incoming: str | None) -> str:
    metadata = _merge_dicts(
        deserialize_index_metadata(existing),
        deserialize_index_metadata(incoming),
    )
    return json.dumps(metadata, ensure_ascii=False, separators=(",", ":"))


def file_size_from_metadata(description: str | None) -> int | None:
    try:
        return IndexMetadata.model_validate(deserialize_index_metadata(description)).file_info.size
    except ValidationError:
        return None
