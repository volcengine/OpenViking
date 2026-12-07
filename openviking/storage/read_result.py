# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Text content and optional stored modification-time metadata."""

from dataclasses import dataclass


@dataclass(frozen=True)
class ReadResult:
    content: str
    timestamp_version: int | None = None
