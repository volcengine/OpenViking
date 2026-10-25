# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

import re
from typing import Optional

_LINE_NUMBER_PREFIX_RE = re.compile(r"^(\d+)\t")
_LINE_NUMBER_PREFIX_WITH_LEADING_SPACE_RE = re.compile(r"^\s*(\d+)\t")
_LINE_SPLIT_RE = re.compile(r"\r?\n")


def split_content_lines(content: str) -> list[str]:
    if content == "":
        return []
    return _LINE_SPLIT_RE.split(content)


def add_line_numbers(content: str, start_line: int = 1) -> str:
    if not content:
        return ""
    return "\n".join(
        f"{index + start_line}\t{line}" for index, line in enumerate(split_content_lines(content))
    )


def slice_content_lines(content: str, offset: int = 0, limit: int = -1) -> str:
    lines = split_content_lines(content)
    if offset >= len(lines):
        return ""
    end = None if limit < 0 else offset + limit
    return "\n".join(lines[offset:end])


def line_count(content: str) -> int:
    return len(split_content_lines(content))


def source_line_offsets(content: str) -> list[int]:
    """LF-based physical line starts plus EOF, in Python character indices."""
    offsets = [0, *(match.end() for match in re.finditer("\n", content))]
    if offsets[-1] != len(content):
        offsets.append(len(content))
    return offsets


def render_source_index(content: str) -> str:
    """Annotate source slices without normalizing or dropping any source character."""
    offsets = source_line_offsets(content)
    rows = []
    for number, (start, end) in enumerate(zip(offsets[:-1], offsets[1:], strict=True), 1):
        line = content[start:end]
        ending = "CRLF" if line.endswith("\r\n") else "LF" if line.endswith("\n") else "NONE"
        rows.append(f"{number}\t[{start},{end})\t{ending}\t{line}")
    return "".join(rows)


def extract_start_line_number(content: str) -> Optional[int]:
    first_line = content.split("\n", 1)[0]
    match = _LINE_NUMBER_PREFIX_WITH_LEADING_SPACE_RE.match(first_line)
    if match is None:
        return None
    return int(match.group(1))


def strip_line_numbers(content: str, aggressive: bool = False) -> str:
    pattern = _LINE_NUMBER_PREFIX_WITH_LEADING_SPACE_RE if aggressive else _LINE_NUMBER_PREFIX_RE
    return "\n".join(pattern.sub("", line) for line in content.split("\n"))


def every_line_has_line_numbers(content: str) -> bool:
    lines = split_content_lines(content)
    if not lines:
        return False
    return all(_LINE_NUMBER_PREFIX_RE.match(line) for line in lines)
