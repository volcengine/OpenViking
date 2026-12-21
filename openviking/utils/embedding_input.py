# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Helpers for bounding text sent to embedding providers."""

from __future__ import annotations

import re

EMBEDDING_TRUNCATION_SUFFIX = "\n...(truncated for embedding)"
_CJK_RUN = re.compile("[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]+")


def truncate_embedding_input(
    text: str,
    max_tokens: int,
    suffix: str = EMBEDDING_TRUNCATION_SUFFIX,
) -> str:
    """Keep the original estimated-token prefix budget, then append the marker."""
    if not text:
        return text
    if max_tokens <= 0:
        return suffix.lstrip()
    if len(text) <= max_tokens:
        return text

    end = _prefix_length(text, max_tokens)
    return text if end == len(text) else text[:end].rstrip() + suffix


def memory_sections(text: str, max_tokens: int):
    """Yield lossless sections using the same budget as the provider input guard."""
    if max_tokens <= 0:
        raise ValueError("max_tokens must be positive")
    offset = 0
    while offset < len(text):
        window = text[offset : offset + 4 * max_tokens]
        size = _prefix_length(window, max_tokens)
        yield window[:size]
        offset += size


def _prefix_length(text: str, max_tokens: int) -> int:
    # Quarter-token units preserve the original estimate without rounding each
    # run. No prefix longer than 4 * max_tokens can fit, even with only ASCII.
    max_units = max_tokens * 4
    if text.isascii():
        return min(len(text), max_units)
    scan_end = min(len(text), max_units + 1)
    units = position = 0
    for match in _CJK_RUN.finditer(text, 0, scan_end):
        start, end = match.span()
        # Ordinary characters preceding the CJK run cost one unit each.
        if units + start - position > max_units:
            prefix_end = position + max_units - units
            return prefix_end
        units += start - position
        if units + (end - start) * 4 > max_units:
            prefix_end = start + (max_units - units) // 4
            return prefix_end
        units += (end - start) * 4
        position = end

    if units + scan_end - position <= max_units:
        return len(text)
    prefix_end = position + max_units - units
    return prefix_end


def resolve_embedding_max_input_tokens(
    config: dict[str, object] | None,
    default: int | None = None,
) -> int | None:
    """Read and normalize max_input_tokens from an embedder config dict."""
    raw_value = (config or {}).get("max_input_tokens", default)
    if raw_value is None:
        return default

    try:
        max_tokens = int(raw_value)
    except (TypeError, ValueError):
        return default

    if max_tokens <= 0:
        return default
    return max_tokens
