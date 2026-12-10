# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Text content and optional stored modification-time metadata."""

from dataclasses import dataclass
from typing import Literal, TypedDict

from openviking_cli.exceptions import InvalidArgumentError

ReadField = Literal["content", "abstract"]


def validate_read_field(
    field: ReadField, *, offset: int = 0, limit: int = -1, with_meta: bool = False
) -> None:
    """Index abstracts are read in full, without file modification metadata."""
    if field not in ("content", "abstract"):
        raise InvalidArgumentError(f"Unsupported read field: {field}")
    if field == "abstract" and (offset != 0 or limit != -1 or with_meta):
        raise InvalidArgumentError(
            "Reading an index abstract requires offset=0, limit=-1, and with_meta=false"
        )


class ReadMeta(TypedDict):
    timestamp_version: int | None


@dataclass(frozen=True)
class ReadResult:
    content: str
    meta: ReadMeta | None = None
