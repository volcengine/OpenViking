# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Hotness scoring for cold/hot memory lifecycle management (#296).

Provides a pure function to compute a 0.0–1.0 hotness score based on
access frequency (active_count) and recency (updated_at). The memory
health statistics API uses this score to classify cold, warm, and hot memories.
"""

import math
from datetime import datetime, timezone
from typing import Optional

# Default half-life in days for the exponential time-decay component.
DEFAULT_HALF_LIFE_DAYS: float = 7.0

# Offset applied before the sigmoid, in log1p space.
#
# Without it, ``sigmoid(log1p(0)) == 0.5``, so a record that retrieval has
# never served scores exactly the same as one served a handful of times, and
# a fresh, never-served memory scores 0.5 — the middle of the warm band, unable
# to reach either the cold or the hot threshold. Centring the curve on
# ``log1p(FREQ_HALF_COUNT)`` instead puts "never served" at the bottom of the
# band: ``sigmoid(-1.5) ~= 0.18`` (cold), while 10 retrievals reach ~0.71 (hot).
FREQ_HALF_COUNT: float = 3.5
FREQ_LOG_MIDPOINT: float = math.log1p(FREQ_HALF_COUNT)


def hotness_score(
    active_count: int,
    updated_at: Optional[datetime],
    now: Optional[datetime] = None,
    half_life_days: float = DEFAULT_HALF_LIFE_DAYS,
) -> float:
    """Compute a 0.0–1.0 hotness score.

    Formula::

        score = sigmoid(log1p(active_count) - log1p(FREQ_HALF_COUNT))
                * time_decay(updated_at)

    * **sigmoid** maps the offset ``log1p(active_count)`` into (0, 1). The
      offset makes ``active_count == 0`` land in the cold band instead of at
      0.5, so "never served by retrieval" is distinguishable from "served".
    * **time_decay** is an exponential decay with configurable half-life;
      returns 0.0 when *updated_at* is ``None``.

    Args:
        active_count: Number of times this context was retrieved/accessed.
        updated_at: Last update timestamp (preferably UTC). Note this is the
            content write time, not an access time: access frequency is carried
            by *active_count* only.
        now: Current time override (useful for deterministic tests).
        half_life_days: Half-life for the recency decay, in days.

    Returns:
        A float in [0.0, 1.0]. ``active_count == 0`` with a fresh timestamp
        yields ``sigmoid(-log1p(FREQ_HALF_COUNT)) ~= 0.18``.
    """
    if now is None:
        now = datetime.now(timezone.utc)

    # --- frequency component ---
    freq = 1.0 / (1.0 + math.exp(-(math.log1p(active_count) - FREQ_LOG_MIDPOINT)))

    # --- recency component ---
    if updated_at is None:
        return 0.0

    # Normalise to aware UTC so subtraction always works.
    if updated_at.tzinfo is None:
        updated_at = updated_at.replace(tzinfo=timezone.utc)
    if now.tzinfo is None:
        now = now.replace(tzinfo=timezone.utc)

    age_days = max((now - updated_at).total_seconds() / 86400.0, 0.0)
    decay_rate = math.log(2) / half_life_days
    recency = math.exp(-decay_rate * age_days)

    return freq * recency
