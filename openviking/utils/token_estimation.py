# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

"""Shared conservative token estimation helpers."""

from __future__ import annotations


def _build_token_unit_table() -> bytes:
    """Map each Unicode code point to its weight in quarter-token units."""
    units = bytearray(b"\x01") * 0x10000
    units.extend(b"\x08" * (0x110000 - 0x10000))
    for start, end in (
        (0x1100, 0x11FF),
        (0x3000, 0x30FF),
        (0x3130, 0x318F),
        (0x31F0, 0x31FF),
        (0x3400, 0x4DBF),
        (0x4E00, 0x9FFF),
        (0xAC00, 0xD7AF),
        (0xF900, 0xFAFF),
        (0xFF00, 0xFFEF),
        (0x20000, 0x2EBEF),
    ):
        units[start : end + 1] = b"\x06" * (end - start + 1)
    return bytes(units)


_TOKEN_UNIT_TABLE = _build_token_unit_table()


def estimate_text_token_units(text: str | None) -> int:
    """Return additive quarter-token units for ``text``."""
    if not text:
        return 0
    if text.isascii():
        return len(text)
    # Translation maps each character to a code point equal to its weight.
    return sum(map(ord, text.translate(_TOKEN_UNIT_TABLE)))


def estimate_text_tokens(text: str | None) -> int:
    """Estimate tokens with a CJK-aware fallback."""
    return (estimate_text_token_units(text) + 3) // 4


def fit_prefix_length(text: str, max_tokens: int, *, reverse: bool = False) -> int:
    """Return the longest prefix (or suffix when reverse=True) fitting ``max_tokens``."""
    if max_tokens <= 0 or not text:
        return 0
    max_units = max_tokens * 4
    segment = text[-max_units:] if reverse else text[:max_units]
    if segment.isascii():
        return len(segment)
    units = count = 0
    for char in reversed(segment) if reverse else segment:
        weight = _TOKEN_UNIT_TABLE[ord(char)]
        if units + weight > max_units:
            break
        units += weight
        count += 1
    return count


def truncate_text_to_token_budget(
    text: str,
    max_tokens: int,
    *,
    marker: str = "\n…\n",
    head_ratio: float = 0.75,
) -> str:
    """Fit text to a conservative token budget while retaining its head and tail."""
    if not text or (len(text) <= max_tokens * 4 and estimate_text_tokens(text) <= max_tokens):
        return text
    if max_tokens <= 0:
        return ""
    marker_tokens = estimate_text_tokens(marker)
    if marker_tokens >= max_tokens:
        marker, marker_tokens = "", 0
    content_tokens = max_tokens - marker_tokens
    head_tokens = int(content_tokens * min(max(head_ratio, 0.0), 1.0))
    tail_tokens = content_tokens - head_tokens
    head_end = fit_prefix_length(text, head_tokens)
    tail_window = min(len(text) - head_end, tail_tokens * 4)
    tail_len = (
        fit_prefix_length(text[len(text) - tail_window :], tail_tokens, reverse=True)
        if tail_window > 0
        else 0
    )
    tail = text[len(text) - tail_len :] if tail_len else ""
    return text[:head_end].rstrip() + marker + tail.lstrip()
