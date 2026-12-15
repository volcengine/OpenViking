# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Structured metadata stored in the vector index's description field."""

import json
from typing import Any

from pydantic import BaseModel, ConfigDict, Field, ValidationError, field_validator


class FileInfo(BaseModel):
    size: int | None = None

    @field_validator("size", mode="before")
    @classmethod
    def normalize_size(cls, value: Any) -> int | None:
        return value if type(value) is int and value >= 0 else None


class SkillInfo(BaseModel):
    description: str = ""
    root_uri: str = ""


class IndexMetadata(BaseModel):
    model_config = ConfigDict(extra="allow")

    file_info: FileInfo = Field(default_factory=FileInfo)
    skill_info: SkillInfo | None = None


def deserialize_index_metadata(description: str | None) -> dict[str, Any]:
    if not isinstance(description, str) or not description:
        return {}
    try:
        value = json.loads(description)
    except (ValueError, TypeError, RecursionError):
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


def _normalize_skill_metadata(metadata: dict[str, Any]) -> dict[str, Any]:
    skill_info = metadata.get("skill_info")
    if (
        (skill_info is None or isinstance(skill_info, dict))
        and isinstance(metadata.get("description"), str)
        and isinstance(metadata.get("skill_root_uri"), str)
    ):
        metadata["skill_info"] = {
            "description": metadata.pop("description"),
            "root_uri": metadata.pop("skill_root_uri"),
            **(skill_info or {}),
        }
    return metadata


def merge_index_metadata(existing: str | None, incoming: str | None) -> str:
    # Normalize each side so queued legacy patches retain incoming precedence.
    metadata = _merge_dicts(
        _normalize_skill_metadata(deserialize_index_metadata(existing)),
        _normalize_skill_metadata(deserialize_index_metadata(incoming)),
    )
    return json.dumps(
        _normalize_skill_metadata(metadata), ensure_ascii=False, separators=(",", ":")
    )


def file_size_from_metadata(description: str | None) -> int | None:
    try:
        return FileInfo.model_validate(
            deserialize_index_metadata(description).get("file_info", {})
        ).size
    except ValidationError:
        return None
