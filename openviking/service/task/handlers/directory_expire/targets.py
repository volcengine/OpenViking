# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Target, cutoff, and calendar-directory primitives for directory maintenance tasks."""

from __future__ import annotations

import re
from dataclasses import dataclass, field
from datetime import date
from enum import Enum
from typing import Any, AsyncIterator, Callable, Optional

from openviking.core.namespace import (
    BUCKET_TEMP_ROOT,
    BUCKET_USER_ROOT,
    canonical_session_root,
    canonical_user_root,
)
from openviking.observability.log_safety import safe_uri_for_log
from openviking.server.identity import RequestContext
from openviking.service.task.domain import sanitize_error
from openviking.utils.time_decay import parse_duration_ms
from openviking_cli.exceptions import InvalidArgumentError
from openviking_cli.utils import get_logger

DIRECTORY_EXPIRE_TASK_TYPE = "directory_expire"
DIRECTORY_TASK_RESOURCE_ID = "directory_task"
DIRECTORY_TASK_ACCOUNT_RESOURCE_ID = "directory_task:account"
DAY_MS = 86_400_000
MAX_ERROR_SAMPLES = 20

# Shared calendar-directory regexes used by calendar and bucket cleanup
# handlers when walking ``YYYY/MM/DD`` day buckets.
YEAR_RE = re.compile(r"^\d{4}$")
MONTH_RE = re.compile(r"^\d{2}$")
DAY_RE = re.compile(r"^\d{2}$")

_OLDER_THAN_RE = re.compile(r"^[1-9]\d*d$")

logger = get_logger(__name__)

IterChildDirs = Callable[[str, RequestContext], AsyncIterator[tuple[str, str]]]


class DirectoryTaskScope(str, Enum):
    """Ownership scope targeted by a directory maintenance task."""

    USER = "user"
    ACCOUNT = "account"


class DirectoryTaskTarget(str, Enum):
    """Data targets in the directory tree that may be expired."""

    EVENTS = "events"
    SESSIONS = "sessions"
    TEMP = "temp"
    MEMORY_BUCKET = "memory_bucket"
    ALL = "all"


# Workers and access checks both read these scan roots. A target missing here is unavailable.
_SCAN_ROOTS: dict[DirectoryTaskTarget, Callable[[RequestContext], tuple[str, ...]]] = {
    DirectoryTaskTarget.EVENTS: lambda ctx: (
        f"{canonical_user_root(ctx)}/memories/events",
        f"{canonical_user_root(ctx)}/peers",
    ),
    DirectoryTaskTarget.SESSIONS: lambda ctx: (canonical_session_root(ctx),),
    DirectoryTaskTarget.TEMP: lambda ctx: (f"{BUCKET_TEMP_ROOT}/{ctx.user.user_id}",),
    DirectoryTaskTarget.MEMORY_BUCKET: lambda ctx: (
        f"{BUCKET_USER_ROOT}/{ctx.user.user_id}/memory",
    ),
}
AVAILABLE_TARGETS: tuple[DirectoryTaskTarget, ...] = tuple(_SCAN_ROOTS)


@dataclass
class TargetStats:
    """Counts and bounded error samples for one requested target."""

    scanned: int = 0
    deleted: int = 0
    skipped: int = 0
    failed: int = 0
    errors: list[dict[str, str]] = field(default_factory=list)

    def add_error(self, uri: str, message: str) -> None:
        self.failed += 1
        if len(self.errors) < MAX_ERROR_SAMPLES:
            self.errors.append(
                {
                    "uri": uri,
                    "message": sanitize_error(str(message) or "Directory cleanup failed"),
                }
            )

    def to_dict(self) -> dict[str, Any]:
        result: dict[str, Any] = {
            "scanned": self.scanned,
            "deleted": self.deleted,
            "skipped": self.skipped,
            "failed": self.failed,
        }
        if self.errors:
            result["errors"] = self.errors
        return result


# ---------------------------------------------------------------------------
# Calendar-directory walk
# ---------------------------------------------------------------------------


async def async_iter_expired_calendar_days(
    root_uri: str,
    ctx: RequestContext,
    cutoff_date: date,
    iter_child_dirs: IterChildDirs,
    *,
    stats: Optional[TargetStats] = None,
) -> AsyncIterator[tuple[str, date]]:
    """Yield ``(day_uri, day_date)`` for every ``YYYY/MM/DD`` bucket strictly
    earlier than ``cutoff_date``.

    Snapshot each month's day entries before yielding them so that deleting
    days cannot cause offset pagination to skip other days.
    """
    async for year_name, year_uri in iter_child_dirs(root_uri, ctx):
        if not YEAR_RE.fullmatch(year_name):
            continue
        year = int(year_name)
        if year < 1 or year > cutoff_date.year:
            continue

        async for month_name, month_uri in iter_child_dirs(year_uri, ctx):
            if not MONTH_RE.fullmatch(month_name):
                continue
            month = int(month_name)
            if not 1 <= month <= 12:
                continue
            if year == cutoff_date.year and month > cutoff_date.month:
                continue

            days = [
                (name, uri)
                async for name, uri in iter_child_dirs(month_uri, ctx)
                if DAY_RE.fullmatch(name)
            ]
            for day_name, day_uri in days:
                try:
                    day = date(year, month, int(day_name))
                except ValueError:
                    continue
                if stats is not None:
                    stats.scanned += 1
                # A day directory is a whole-day unit.  The cutoff day may
                # still contain records newer than the exact cutoff
                # timestamp, so only strictly earlier days are fully old.
                if day >= cutoff_date:
                    if stats is not None:
                        stats.skipped += 1
                    continue
                yield day_uri, day


# ---------------------------------------------------------------------------
# Error recording / logging
# ---------------------------------------------------------------------------


def record_cleanup_failure(
    stats: TargetStats,
    uri: str,
    exc: Exception,
    *,
    scope_label: str,
    kind: str = "target",
) -> None:
    """Record one expiry failure on ``stats`` and emit a structured log line.

    ``scope_label`` is a short, capitalised prefix used by the message so
    that all handlers share one log template, for example ``"Calendar"``,
    ``"Temp bucket"``, or ``"Session"``.  ``kind`` distinguishes the
    high-level failure site in plain English: ``"root"``, ``"target"``, or
    ``"lock"`` (temp-specific).
    """

    stats.add_error(uri, str(exc) or type(exc).__name__)
    logger.info(
        "%s expiry %s failed uri=%s error_type=%s",
        scope_label,
        kind,
        safe_uri_for_log(uri),
        type(exc).__name__,
    )


# ---------------------------------------------------------------------------
# Old helpers kept for parity
# ---------------------------------------------------------------------------


def normalize_scope(scope: DirectoryTaskScope | str) -> DirectoryTaskScope:
    if isinstance(scope, DirectoryTaskScope):
        return scope
    try:
        return DirectoryTaskScope(scope)
    except (TypeError, ValueError) as exc:
        allowed = ", ".join(item.value for item in DirectoryTaskScope)
        raise InvalidArgumentError(
            f"scope must be one of: {allowed}",
            details={"scope": str(scope)},
        ) from exc


def normalize_target(target: DirectoryTaskTarget | str) -> DirectoryTaskTarget:
    if isinstance(target, DirectoryTaskTarget):
        return target
    try:
        return DirectoryTaskTarget(target)
    except (TypeError, ValueError) as exc:
        allowed = ", ".join(item.value for item in DirectoryTaskTarget)
        raise InvalidArgumentError(
            f"target must be one of: {allowed}",
            details={"target": str(target)},
        ) from exc


def resolve_targets(target: DirectoryTaskTarget | str) -> tuple[DirectoryTaskTarget, ...]:
    normalized = normalize_target(target)
    if normalized is DirectoryTaskTarget.ALL:
        return AVAILABLE_TARGETS
    if normalized not in AVAILABLE_TARGETS:
        raise InvalidArgumentError(
            "target is not implemented",
            details={"target": normalized.value},
        )
    return (normalized,)


def directory_task_roots(
    ctx: RequestContext,
    target: DirectoryTaskTarget | str,
    scope: DirectoryTaskScope | str = DirectoryTaskScope.USER,
) -> list[str]:
    """Roots scanned by the worker, both for submission and persisted task access."""
    if normalize_scope(scope) is DirectoryTaskScope.ACCOUNT:
        return ["viking://"]
    return [root for item in resolve_targets(target) for root in _SCAN_ROOTS[item](ctx)]


def parse_older_than_days(value: str) -> int:
    """Parse the current day-granular threshold syntax, for example ``1d``."""

    if not isinstance(value, str) or not _OLDER_THAN_RE.fullmatch(value):
        raise InvalidArgumentError(
            "older_than must be a positive whole number of days, for example '1d'",
            details={"older_than": value},
        )
    try:
        parse_duration_ms(value, parameter_name="older_than")
    except ValueError as exc:
        raise InvalidArgumentError(str(exc), details={"older_than": value}) from exc
    return int(value[:-1])


def compute_cutoff_ms(now_ms: int, older_than_days: int) -> int:
    return now_ms - older_than_days * DAY_MS
