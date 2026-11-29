# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Serialize Simulink and Stateflow pages at stable resource paths."""

from __future__ import annotations

import json
import posixpath
from collections.abc import Iterable, Iterator

from openviking.parse.parsers.matlab.stateflow import STATE_FLOW_SCHEMA

# A normal system page keeps its original representation. Spill its block and
# edge arrays when it would exceed the default per-document Privacy limit.
MAX_SYSTEM_PAGE_BYTES = 16 * 1024 * 1024
_SYSTEM_SCHEMA = "ov.matlab.simulink/1"
_SYSTEM_SECTIONS = ("blocks", "edges")
_STATEFLOW_CONTAINERS = ("charts", "states", "functions")
_STATEFLOW_SECTIONS = (*_STATEFLOW_CONTAINERS, "transitions", "notes", "data", "events", "flow")
_PAGE_SUFFIX = "]}\n"


def _json(document: dict) -> str:
    return json.dumps(document, ensure_ascii=False, indent=2) + "\n"


def _compact_json(value: object) -> str:
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"))


def _record_limit(prefix: str, max_bytes: int) -> int:
    return max_bytes - len(prefix.encode("utf-8")) - len(_PAGE_SUFFIX)


def _section_pages(
    records: Iterable[str | None], prefix: str, max_bytes: int
) -> list[tuple[int, str]] | None:
    """Pack whole records by their serialized UTF-8 size, including JSON framing."""
    available = _record_limit(prefix, max_bytes)
    pages = []
    pending: list[str] = []
    used = 0
    for encoded in records:
        if encoded is None:
            return None
        size = len(encoded.encode("utf-8"))
        if size > available:
            return None
        if pending and used + 1 + size > available:
            pages.append((len(pending), prefix + ",".join(pending) + _PAGE_SUFFIX))
            pending = []
            used = 0
        used += size + (1 if pending else 0)
        pending.append(encoded)
    if pending:
        pages.append((len(pending), prefix + ",".join(pending) + _PAGE_SUFFIX))
    return pages


def _part_name(name: str, section: str, number: int) -> str:
    stamped_stem, extension = posixpath.splitext(name)
    stem, source_suffix = posixpath.splitext(stamped_stem)
    return f"{stem}.{section}-{number:04d}{source_suffix}{extension}"


def _split_page(
    name: str, document: dict, occupied: set[str], max_bytes: int
) -> list[tuple[str, str]] | None:
    index = {key: value for key, value in document.items() if key not in _SYSTEM_SECTIONS}
    index["schema"] = "ov.matlab.simulink-index/1"
    index["parts"] = []
    parts = []
    heading = {
        "schema": "ov.matlab.simulink-part/1",
        "system": document["system"],
        "system_ref": document["system_ref"],
        "system_page": posixpath.basename(name),
    }
    for section in _SYSTEM_SECTIONS:
        prefix = _compact_json(heading)[:-1] + f',"{section}":['
        pages = _section_pages(map(_compact_json, document[section]), prefix, max_bytes)
        if pages is None:
            return None
        number = 1
        for count, content in pages:
            part = _part_name(name, section, number)
            while part in occupied:
                number += 1
                part = _part_name(name, section, number)
            index["parts"].append(
                {"section": section, "path": posixpath.basename(part), "count": count}
            )
            parts.append((part, content))
            number += 1
    header = _json(index)
    if not parts or len(header.encode("utf-8")) > max_bytes:
        return None
    occupied.update(part for part, _ in parts)
    return [(name, header), *parts]


def _split_stateflow_page(
    name: str, document: dict, occupied: set[str], max_bytes: int
) -> list[tuple[str, str]] | None:
    """Keep links at the chart, state, or function that owns the spilled records."""
    parts: dict[str, str] = {}
    number = 0

    def add_part(content: str) -> str:
        nonlocal number
        while True:
            number += 1
            part = _part_name(name, "chart-part", number)
            if part not in occupied:
                parts[part] = content
                return posixpath.basename(part)

    def encode_records(
        records: list, section: str, scope: tuple[str, ...], budget: int
    ) -> Iterator[str | None]:
        for position, record in enumerate(records, 1):
            encoded = _compact_json(record)
            if (
                section in _STATEFLOW_CONTAINERS
                and isinstance(record, dict)
                and len(encoded.encode("utf-8")) > budget
            ):
                label = record.get("name") or record.get("chart") or f"{section} {position}"
                reduced = split_owner(record, (*scope, label), budget)
                yield _compact_json(reduced) if reduced is not None else None
            else:
                yield encoded

    def split_owner(node: dict, scope: tuple[str, ...], budget: int) -> dict | None:
        index = dict(node)
        links = []
        heading = {
            "schema": "ov.matlab.stateflow-part/1",
            "chart_page": posixpath.basename(name),
            "scope": scope,
        }
        for section in _STATEFLOW_SECTIONS:
            records = node.get(section)
            if not isinstance(records, list) or not records:
                continue
            prefix = _compact_json(heading)[:-1] + f',"{section}":['
            encoded = encode_records(records, section, scope, _record_limit(prefix, max_bytes))
            pages = _section_pages(encoded, prefix, max_bytes)
            if pages is None:
                return None
            del index[section]
            for count, content in pages:
                links.append({"section": section, "path": add_part(content), "count": count})
        if not links:
            return None
        index["parts"] = links
        return index if len(_compact_json(index).encode("utf-8")) <= budget else None

    scope = (document.get("chart") or document.get("file") or posixpath.basename(name),)
    index = split_owner(document, scope, max_bytes)
    if index is None:
        return None
    index["schema"] = "ov.matlab.stateflow-index/1"
    header = _json(index)
    if len(header.encode("utf-8")) > max_bytes:
        return None
    occupied.update(parts)
    return [(name, header), *parts.items()]


def system_json_pages(
    documents: dict[str, dict], *, max_bytes: int | None = None
) -> Iterator[tuple[str, str]]:
    """Keep system and Stateflow paths stable while adding bounded search pages.

    Return the original page when an individual record or the index itself
    cannot fit. The import pipeline then applies its existing limit and cleanup.
    """
    limit = MAX_SYSTEM_PAGE_BYTES if max_bytes is None else max_bytes
    occupied = set(documents)
    for name in documents:
        parent = posixpath.dirname(name)
        while parent and parent not in occupied:
            occupied.add(parent)
            parent = posixpath.dirname(parent)
    for name, document in documents.items():
        content = _json(document)
        if len(content.encode("utf-8")) > limit:
            schema = document.get("schema")
            if schema == _SYSTEM_SCHEMA:
                pages = _split_page(name, document, occupied, limit)
            elif schema == STATE_FLOW_SCHEMA:
                pages = _split_stateflow_page(name, document, occupied, limit)
            else:
                pages = None
            if pages is not None:
                yield from pages
                continue
        yield name, content
