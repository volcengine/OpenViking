# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Text content and optional stored modification-time metadata."""

from dataclasses import dataclass
from typing import Literal, TypedDict

ReadField = Literal["content", "abstract"]


class ReadMeta(TypedDict):
    timestamp_version: int | None


@dataclass(frozen=True)
class ReadResult:
    content: str
    meta: ReadMeta | None = None
