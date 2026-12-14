# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Structured metadata stored in the vector index's description field."""

import json
from typing import Any


def deserialize_index_metadata(description: Any) -> dict:
    if not isinstance(description, str) or not description:
        return {}
    try:
        value = json.loads(description)
    except (ValueError, TypeError):
        return {}
    return value if isinstance(value, dict) else {}


def merge_index_metadata(existing: Any, incoming: Any) -> str:
    metadata = deserialize_index_metadata(existing)
    updates = deserialize_index_metadata(incoming)
    file_info = updates.get("file_info")
    if isinstance(file_info, dict):
        previous = metadata.get("file_info")
        updates["file_info"] = {
            **(previous if isinstance(previous, dict) else {}),
            **file_info,
        }
    return json.dumps({**metadata, **updates}, ensure_ascii=False, separators=(",", ":"))


def file_size_from_metadata(description: Any) -> int | None:
    file_info = deserialize_index_metadata(description).get("file_info")
    size = file_info.get("file_size") if isinstance(file_info, dict) else None
    return size if type(size) is int and size >= 0 else None


def serialize_file_info(size: Any) -> str:
    return json.dumps(
        {"file_info": {"file_size": size if type(size) is int and size >= 0 else None}},
        separators=(",", ":"),
    )
