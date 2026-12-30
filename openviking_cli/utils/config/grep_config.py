# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

from typing import Literal

from pydantic import BaseModel, Field

# Grep engine mode type alias — import this instead of repeating the literals.
GrepEngine = Literal["auto", "fs", "fulltext"]


class GrepConfig(BaseModel):
    """Configuration for grep engine behavior."""

    engine: GrepEngine = Field(
        default="auto",
        description=(
            "Search engine mode: 'auto' uses available full-text recall at or above the record-count "
            "threshold, 'fulltext' skips that threshold, and 'fs' forces filesystem search. "
            "Both 'auto' and 'fulltext' fall back to filesystem search when recall is unavailable."
        ),
    )

    switch_to_remote_threshold: int = Field(
        default=10000,
        ge=0,
        description=(
            "Record-count threshold under the search URI in 'auto' mode; "
            "0 skips the count check. Ignored in 'fs' and 'fulltext' modes."
        ),
    )

    fallback_on_empty: bool = Field(
        default=False,
        description="In 'auto' mode, scan files when full-text recall returns no candidates.",
    )
