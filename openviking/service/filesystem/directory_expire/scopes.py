# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Scope, cutoff, and calendar-directory primitives for directory maintenance tasks."""

from __future__ import annotations

import re
from dataclasses import dataclass, field
from datetime import date
from enum import Enum
from typing import Any, AsyncIterator, Awaitable, Callable, Optional

from openviking.observability.log_safety import safe_uri_for_log
from openviking.server.identity import RequestContext
from openviking.service.task.domain import sanitize_error
from openviking.utils.time_decay import parse_duration_ms
from openviking_cli.exceptions import InvalidArgumentError
from openviking_cli.utils import get_logger

DIRECTORY_EXPIRE_TASK_TYPE = "directory_expire"
DIRECTORY_TASK_RESOURCE_ID = "directory_task"
DAY_MS = 86_400_000
MAX_ERROR_SAMPLES = 20

# Shared calendar-directory regexes used by both CalendarCleanup and
# TempBucketCleanup when walking ``YYYY/MM/DD`` day buckets.
YEAR_RE = re.compile(r"^\d{4}$")
MONTH_RE = re.compile(r"^\d{2}$")
DAY_RE = re.compile(r"^\d{2}$")

_OLDER_THAN_RE = re.compile(r"^[1-9]\d*d$")

logger = get_logger(__name__)

IterChildDirs = Callable[[str, RequestContext], AsyncIterator[tuple[str, str]]]


class DirectoryTaskScope(str, Enum):
    """The caller-owned parts of the directory tree that may be expired."""

    EVENTS = "events"
    SESSIONS = "sessions"
    TEMP = "temp"
    ALL = "all"


AVAILABLE_SCOPES: tuple[DirectoryTaskScope, ...] = (
    DirectoryTaskScope.EVENTS,
    DirectoryTaskScope.SESSIONS,
    DirectoryTaskScope.TEMP,
)


@dataclass
class ScopeStats:
    """Counts and bounded error samples for one requested scope."""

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
    prune_directory: Callable[[str, RequestContext], Awaitable[None]],
    stats: Optional[ScopeStats] = None,
) -> AsyncIterator[tuple[str, date]]:
    """Yield ``(day_uri, day_date)`` for every ``YYYY/MM/DD`` bucket strictly
    earlier than ``cutoff_date``.

    After visiting each eligible month or year, try to remove it if empty.
    Snapshot the date entries at each level before deleting anything from
    that level, so offset pagination cannot skip entries as a page shrinks.
    """
    years = [
        (name, uri) async for name, uri in iter_child_dirs(root_uri, ctx) if YEAR_RE.fullmatch(name)
    ]
    for year_name, year_uri in years:
        year = int(year_name)
        if year < 1 or year > cutoff_date.year:
            continue

        months = [
            (name, uri)
            async for name, uri in iter_child_dirs(year_uri, ctx)
            if MONTH_RE.fullmatch(name)
        ]
        for month_name, month_uri in months:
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
            await _prune_empty_directory(month_uri, ctx, prune_directory)
        await _prune_empty_directory(year_uri, ctx, prune_directory)


async def _prune_empty_directory(
    uri: str,
    ctx: RequestContext,
    prune_directory: Callable[[str, RequestContext], Awaitable[None]],
) -> None:
    try:
        await prune_directory(uri, ctx)
    except Exception:
        # Non-empty, missing, and busy directories can be retried on a later scan.
        pass


# ---------------------------------------------------------------------------
# Error recording / logging
# ---------------------------------------------------------------------------


def record_cleanup_failure(
    stats: ScopeStats,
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


def resolve_scopes(scope: DirectoryTaskScope | str) -> tuple[DirectoryTaskScope, ...]:
    normalized = normalize_scope(scope)
    if normalized is DirectoryTaskScope.ALL:
        return AVAILABLE_SCOPES
    if normalized not in AVAILABLE_SCOPES:
        raise InvalidArgumentError(
            "scope is not implemented",
            details={"scope": normalized.value},
        )
    return (normalized,)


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
