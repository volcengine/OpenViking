# Copyright (c) 2026 Beijing Volcano Engine Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Directory tree engine configuration."""

from typing import Literal

from pydantic import BaseModel, Field


class TreeConfig(BaseModel):
    """Configure how `ov tree` lists directories."""

    engine: Literal["fs", "auto"] = Field(default="fs", description="Directory tree engine")
