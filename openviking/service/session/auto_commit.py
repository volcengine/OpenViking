# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Runtime helpers for server-side automatic session commits."""

from __future__ import annotations

from datetime import datetime, timedelta
from typing import Any, Dict, Optional

from openviking.session.auto_commit_policy import AutoCommitPolicy
from openviking.utils.time_utils import parse_iso_datetime


def resolve_policy(policy: Optional[Dict[str, Any]]) -> AutoCommitPolicy:
    """Resolve a stored policy dict into an effective policy (defaults filled)."""
    return AutoCommitPolicy.from_dict(policy if isinstance(policy, dict) else None)


def get_idle_timeout_seconds(policy: Optional[Dict[str, Any]]) -> Optional[int]:
    if policy is None:
        return None
    seconds = resolve_policy(policy).idle_timeout_seconds
    return seconds if seconds > 0 else None


def get_token_threshold(policy: Optional[Dict[str, Any]]) -> Optional[int]:
    if policy is None:
        return None
    threshold = resolve_policy(policy).pending_token_threshold
    return threshold if threshold > 0 else None


def get_message_count_threshold(policy: Optional[Dict[str, Any]]) -> Optional[int]:
    if policy is None:
        return None
    threshold = resolve_policy(policy).message_count_threshold
    return threshold if threshold > 0 else None


def get_min_commit_interval_seconds(policy: Optional[Dict[str, Any]]) -> int:
    if policy is None:
        return 0
    return max(0, resolve_policy(policy).min_commit_interval_seconds)


def get_keep_recent_count(policy: Optional[Dict[str, Any]]) -> int:
    if policy is None:
        return 0
    return max(0, resolve_policy(policy).keep_recent_count)


def compute_next_check_at(last_message_at: str, idle_timeout_seconds: int) -> Optional[str]:
    if not last_message_at:
        return None
    try:
        base = parse_iso_datetime(last_message_at)
    except Exception:
        return None
    return (base + timedelta(seconds=idle_timeout_seconds)).isoformat()


def is_next_check_due(next_check_at: str, now: datetime) -> Optional[bool]:
    try:
        next_dt = parse_iso_datetime(next_check_at)
    except Exception:
        return None

    compare_now = now
    if next_dt.tzinfo is not None:
        if compare_now.tzinfo is None:
            compare_now = datetime.fromtimestamp(compare_now.timestamp(), tz=next_dt.tzinfo)
        else:
            compare_now = compare_now.astimezone(next_dt.tzinfo)
    elif compare_now.tzinfo is not None:
        compare_now = compare_now.replace(tzinfo=None)

    return next_dt <= compare_now


def has_uncommitted_content(meta: Dict[str, Any]) -> bool:
    keep_recent_count = _coerce_non_negative_int(meta.get("keep_recent_count", 0))
    return bool(
        _coerce_non_negative_int(meta.get("pending_tokens", 0)) > 0
        or _coerce_non_negative_int(meta.get("message_count", 0)) > keep_recent_count
    )


def has_idle_uncommitted_content(meta: Dict[str, Any]) -> bool:
    return bool(
        _coerce_non_negative_int(meta.get("pending_tokens", 0)) > 0
        or _coerce_non_negative_int(meta.get("message_count", 0)) > 0
    )


def _coerce_non_negative_int(value: Any) -> int:
    parsed = int(value or 0)
    return max(0, parsed)
