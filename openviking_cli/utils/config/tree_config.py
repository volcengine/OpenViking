# Copyright (c) 2026 Beijing Volcano Engine Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Directory tree engine configuration."""

from typing import Literal

from pydantic import BaseModel, Field


class TreeConfig(BaseModel):
    engine: Literal["fs", "viking"] = Field(default="fs", description="Directory tree engine")
    max_records: int = Field(
        default=10000,
        ge=1,
        description="Maximum number of records to retrieve for one indexed tree",
    )
