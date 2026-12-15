# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Carry Skill ownership in index metadata and resolve package roots."""

from openviking.core.index_metadata import (
    IndexMetadata,
    SkillInfo,
    deserialize_index_metadata,
    merge_index_metadata,
)
from openviking.core.namespace import classify_uri, uri_parts


def encode(description: str, skill_root_uri: str, *, existing: str | None = None) -> str:
    encoded = IndexMetadata(
        skill_info=SkillInfo(description=description, root_uri=skill_root_uri)
    ).model_dump_json(exclude_unset=True)
    return merge_index_metadata(existing, encoded) if existing is not None else encoded


def decode(raw: object) -> tuple[str, str | None]:
    text = raw if isinstance(raw, str) else ""
    value = deserialize_index_metadata(text)
    info = value.get("skill_info")
    if info is not None:
        if not isinstance(info, dict):
            return text, None
        description, root = info.get("description", ""), info.get("root_uri")
    else:
        description, root = value.get("description"), value.get("skill_root_uri")
    if isinstance(description, str) and isinstance(root, str) and root:
        return description, root
    if "skill_info" in value or "file_info" in value:
        return description if isinstance(description, str) else "", None
    return text, None


def validated_skill_root(uri: str, root: object) -> str | None:
    if not isinstance(root, str) or not root or root.endswith("/"):
        return None
    try:
        shape = classify_uri(root)
        parts, root_parts = uri_parts(uri), list(shape.parts)
    except (TypeError, ValueError):
        return None
    if (
        not shape.is_skill
        or shape.content_index is None
        or len(root_parts) <= shape.content_index + 1
        or root != "viking://" + "/".join(root_parts)
        or any(part.startswith(".") for part in root_parts)
        or parts[: len(root_parts)] != root_parts
    ):
        return None
    return root


def root_from_record(record: dict) -> str | None:
    if record.get("context_type") != "skill":
        return None
    _, root = decode(record.get("description"))
    return validated_skill_root(record.get("uri", ""), root)


async def is_skill_package(fs, ctx, uri: str) -> bool:
    """Use the definition file as authority; only absence means no package."""
    from openviking.server.error_mapping import is_not_found_error

    try:
        info = await fs.stat(uri.rstrip("/") + "/SKILL.md", ctx=ctx)
    except Exception as exc:
        if is_not_found_error(exc):
            return False
        raise
    return bool(info and not info.get("isDir", info.get("is_dir", False)))


async def resolve_skill_root(fs, ctx, uri: str, root_hint: str | None = None) -> str | None:
    """Resolve at indexing time, never walk ancestors on retrieval's hot path."""
    if root := validated_skill_root(uri, root_hint):
        return root
    shape = classify_uri(uri)
    if not shape.is_skill or shape.content_index is None:
        return None
    for depth in range(shape.content_index + 2, len(shape.parts) + 1):
        root = "viking://" + "/".join(shape.parts[:depth])
        if await is_skill_package(fs, ctx, root):
            return root
    return None
