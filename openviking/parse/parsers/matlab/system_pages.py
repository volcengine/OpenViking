# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Serialize Simulink system pages without flattening their resource paths."""

from __future__ import annotations

import json
import posixpath
from collections.abc import Iterator

# A normal system page keeps its original representation. Spill its block and
# edge arrays when it would exceed the default per-document Privacy limit.
MAX_SYSTEM_PAGE_BYTES = 16 * 1024 * 1024
_SYSTEM_SCHEMA = "ov.matlab.simulink/1"
_SECTIONS = ("blocks", "edges")


def _json(document: dict) -> str:
    return json.dumps(document, ensure_ascii=False, indent=2) + "\n"


def _section_pages(
    document: dict, page: str, section: str, max_bytes: int
) -> list[tuple[int, str]] | None:
    """Pack whole records by their serialized UTF-8 size, including JSON framing."""
    heading = {
        "schema": "ov.matlab.simulink-part/1",
        "system": document["system"],
        "system_ref": document["system_ref"],
        "system_page": posixpath.basename(page),
    }
    prefix = json.dumps(heading, ensure_ascii=False, separators=(",", ":"))[:-1]
    prefix += f',"{section}":['
    suffix = "]}\n"
    available = max_bytes - len(prefix.encode("utf-8")) - len(suffix)
    pages = []
    records: list[str] = []
    used = 0
    for record in document[section]:
        encoded = json.dumps(record, ensure_ascii=False, separators=(",", ":"))
        size = len(encoded.encode("utf-8"))
        if size > available:
            return None
        if records and used + 1 + size > available:
            pages.append((len(records), prefix + ",".join(records) + suffix))
            records = []
            used = 0
        used += size + (1 if records else 0)
        records.append(encoded)
    if records:
        pages.append((len(records), prefix + ",".join(records) + suffix))
    return pages


def _split_page(
    name: str, document: dict, occupied: set[str], max_bytes: int
) -> list[tuple[str, str]] | None:
    index = {key: value for key, value in document.items() if key not in _SECTIONS}
    index["schema"] = "ov.matlab.simulink-index/1"
    index["parts"] = []
    parts = []
    stamped_stem, extension = posixpath.splitext(name)
    stem, source_suffix = posixpath.splitext(stamped_stem)
    for section in _SECTIONS:
        pages = _section_pages(document, name, section, max_bytes)
        if pages is None:
            return None
        number = 1
        for count, content in pages:
            part = f"{stem}.{section}-{number:04d}{source_suffix}{extension}"
            while part in occupied:
                number += 1
                part = f"{stem}.{section}-{number:04d}{source_suffix}{extension}"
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
        if document.get("schema") == _SYSTEM_SCHEMA and len(content.encode("utf-8")) > limit:
            pages = _split_page(name, document, occupied, limit)
            if pages is not None:
                yield from pages
                continue
        yield name, content
