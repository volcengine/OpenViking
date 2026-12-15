# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Structured metadata stored in the vector index's description field."""

import json
from typing import Any

from pydantic import BaseModel, Field, ValidationError, field_validator


class FileInfo(BaseModel):
    size: int | None = None

    @field_validator("size", mode="before")
    @classmethod
    def normalize_size(cls, value: Any) -> int | None:
        return value if type(value) is int and value >= 0 else None


class IndexMetadata(BaseModel):
    file_info: FileInfo = Field(default_factory=FileInfo)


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


def parse_index_metadata(description: str | None) -> IndexMetadata:
    """Parse indexed metadata, using defaults for legacy or invalid descriptions."""
    try:
        return IndexMetadata.model_validate(deserialize_index_metadata(description))
    except ValidationError:
        return IndexMetadata()


def file_size_from_metadata(description: str | None) -> int | None:
    return parse_index_metadata(description).file_info.size
