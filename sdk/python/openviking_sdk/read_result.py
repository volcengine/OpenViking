# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: Apache-2.0

from dataclasses import dataclass
from typing import Optional, TypedDict


class ReadMeta(TypedDict):
    timestamp_version: Optional[int]


@dataclass(frozen=True)
class ReadResult:
    """Text and stored metadata, including its timestamp version or None when unavailable."""

    content: str
    meta: ReadMeta
