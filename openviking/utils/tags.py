# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Utilities for explicit k=v search tags."""

from __future__ import annotations

import logging
from collections import OrderedDict
from decimal import Decimal, DecimalException
from typing import Any, Iterable

from openviking_cli.exceptions import InvalidArgumentError

logger = logging.getLogger(__name__)
FILE_SIZE_TAG = "__file_size"


def validate_user_tags(tags: Iterable[str] | None) -> None:
    """Reserved tags may only be supplied by internal producers."""
    for tag in tags or ():
        if str(tag).strip().lower().split("=", 1)[0].startswith("__"):
            raise InvalidArgumentError("Tags starting with '__' are reserved for internal use")


def file_size_from_tags(tags: Iterable[str] | None) -> int | None:
    for tag in normalize_search_tags(tags, discard_invalid=True):
        key, value = tag.split("=", 1)
        if key == FILE_SIZE_TAG:
            return int(value) if value.isascii() and value.isdecimal() else None
    return None


def preserve_internal_tags(
    existing: Iterable[str] | None, incoming: Iterable[str] | None
) -> list[str]:
    """Keep reserved values across replacement; trusted incoming values take precedence."""
    internal = [
        tag
        for tag in normalize_search_tags(existing, discard_invalid=True)
        if tag.split("=", 1)[0].startswith("__")
    ]
    return normalize_search_tags([*internal, *(incoming or ())], discard_invalid=True)


def normalize_search_tag(tag: str) -> str:
    """Validate and normalize a single k=v search tag."""
    value = str(tag).strip().lower()
    if not value:
        raise InvalidArgumentError("search tag must be a non-empty k=v string")
    if value.count("=") != 1:
        raise InvalidArgumentError(f"invalid search tag '{tag}': expected strict k=v format")

    key, raw_value = value.split("=", 1)
    if not key or not raw_value:
        raise InvalidArgumentError(
            f"invalid search tag '{tag}': key and value must both be non-empty"
        )
    return f"{key}={raw_value}"


def normalize_search_tags(
    tags: Iterable[str] | None,
    *,
    discard_invalid: bool = False,
) -> list[str]:
    """Normalize explicit search tags while preserving stable order."""
    if not tags:
        return []

    values_by_key: OrderedDict[str, str] = OrderedDict()
    invalid_tags: list[str] = []
    for item in tags:
        if item is None:
            continue
        try:
            value = normalize_search_tag(item)
        except InvalidArgumentError:
            if discard_invalid:
                invalid_tags.append(str(item))
                continue
            raise
        key, raw_value = value.split("=", 1)
        values_by_key[key] = raw_value
    if invalid_tags:
        logger.info(
            "invalid search tags discarded skipped=%d",
            len(invalid_tags),
            extra={"skipped": len(invalid_tags), "degraded": True},
        )
    return [f"{key}={value}" for key, value in values_by_key.items()]


def build_search_tags_filter(
    tags: Iterable[str] | None, *, include_item_attrs: bool = False
) -> dict[str, Any] | None:
    """Build a metadata filter that requires every explicit search tag."""
    if not tags:
        return None
    by_key: OrderedDict[str, tuple[str, str]] = OrderedDict()
    for item in tags:
        if item is None:
            continue
        canonical = normalize_search_tag(item)
        by_key[canonical.split("=", 1)[0]] = (canonical, str(item).strip())
    if not by_key:
        return None
    tag_filters = [
        (
            {
                "op": "or",
                "conds": [
                    {"op": "must", "field": "search_tags", "conds": [canonical]},
                    {"op": "must", "field": "item_attrs", "conds": [literal]},
                ],
            }
            if include_item_attrs
            else {"op": "must", "field": "search_tags", "conds": [canonical]}
        )
        for canonical, literal in by_key.values()
    ]
    return tag_filters[0] if len(tag_filters) == 1 else {"op": "and", "conds": tag_filters}


def merge_search_tags(existing: Iterable[str] | None, incoming: Iterable[str] | None) -> list[str]:
    """Merge by key with ordered assignment and finite decimal arithmetic."""
    ordered: OrderedDict[str, str] = OrderedDict()

    for item in normalize_search_tags(existing, discard_invalid=True):
        key, value = item.split("=", 1)
        ordered[key] = value

    invalid_tags: list[str] = []
    for item in incoming or []:
        if item is None:
            continue
        try:
            normalized = normalize_search_tag(item)
        except InvalidArgumentError:
            invalid_tags.append(str(item))
            continue
        key, raw_value = normalized.split("=", 1)
        if not key.endswith(("+", "-")):
            ordered[key] = raw_value
            continue

        operator = key[-1]
        key = key[:-1]
        if not key:
            invalid_tags.append(str(item))
            continue
        try:
            current = Decimal(ordered.get(key, "0"))
            operand = Decimal(raw_value)
        except DecimalException as exc:
            raise InvalidArgumentError(f"invalid numeric value for tag '{key}'") from exc
        if not current.is_finite() or not operand.is_finite():
            raise InvalidArgumentError(f"tag arithmetic requires finite values for '{key}'")
        result = current + operand if operator == "+" else current - operand
        ordered[key] = str(result)

    if invalid_tags:
        logger.info(
            "invalid search tags discarded skipped=%d",
            len(invalid_tags),
            extra={"skipped": len(invalid_tags), "degraded": True},
        )

    return [f"{key}={value}" for key, value in ordered.items()]


def preserve_memory_type_tag(
    existing: Iterable[str] | None,
    incoming: Iterable[str] | None,
) -> list[str]:
    """Preserve the extracted memory type on already resolved search tags."""
    existing_memory_type = next(
        (
            tag
            for tag in normalize_search_tags(existing, discard_invalid=True)
            if tag.startswith("memory_type=")
        ),
        None,
    )
    # Only memory extraction creates or changes this tag. Ordinary writes
    # preserve it, including its absence on legacy memories.
    user_tags = [
        tag
        for tag in normalize_search_tags(incoming, discard_invalid=True)
        if not tag.startswith("memory_type=")
    ]
    return [existing_memory_type, *user_tags] if existing_memory_type is not None else user_tags
