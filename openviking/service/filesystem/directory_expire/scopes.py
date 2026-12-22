# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Scope, cutoff, and calendar-directory primitives for directory maintenance tasks."""

from __future__ import annotations

import re
from dataclasses import dataclass, field
from datetime import date
from enum import Enum
from typing import Any, AsyncIterator, Awaitable, Callable, Optional

from openviking.server.error_mapping import is_not_found_error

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

# Type alias for the pluggable child-directory enumerator accepted by
# :func:`async_iter_expired_calendar_days`.  ``CalendarCleanup`` supplies a
# paged async generator, ``TempBucketCleanup`` supplies a list-returning
# coroutine (wrapped via ``iter`` inside the helper).
IterChildDirs = Callable[
    [str, RequestContext], AsyncIterator[tuple[str, str]]
]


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
    stats: Optional[ScopeStats] = None,
) -> AsyncIterator[tuple[str, date]]:
    """Yield ``(day_uri, day_date)`` for every ``YYYY/MM/DD`` bucket strictly
    earlier than ``cutoff_date``.

    The caller supplies ``iter_child_dirs`` so the same walker can work on
    top of either a paged async generator (calendar events) or a simple
    full-list coroutine (temp bucket).  When ``stats`` is supplied the
    generator updates ``scanned``/``skipped`` counts as it evaluates each
    day; errors during traversal are not surfaced here — the caller
    typically has its own try/except around the per-day action.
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

            async for day_name, day_uri in iter_child_dirs(month_uri, ctx):
                if not DAY_RE.fullmatch(day_name):
                    continue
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


# ---------------------------------------------------------------------------
# Ancestor pruning — remove empty parent chains after day-bucket expiry
# ---------------------------------------------------------------------------


async def prune_empty_ancestors(
    day_uri: str,
    root_uri: str,
    ctx: RequestContext,
    *,
    list_child_dirs: Callable[[str, RequestContext], Awaitable[list[tuple[str, str]]]],
    remove_directory: Callable[[str, RequestContext], Any],
) -> None:
    """Remove ``day_uri``'s ancestor directories up to (but not including)
    ``root_uri`` when they become empty after the day-bucket is deleted.

    Walks upward from the month bucket: if the parent has no remaining child
    directories, deletes it and continues toward the root.  Stops as soon as
    a parent still has children or the root is reached.  Any error during
    the ls/rm is swallowed — pruning is best-effort and must never block
    the actual day-expiry work that already happened.
    """
    from openviking_cli.utils.uri import VikingURI

    current = VikingURI(day_uri).parent
    if current is None:
        return
    root = root_uri.rstrip("/")
    while True:
        current_uri = current.uri.rstrip("/")
        if current_uri == root:
            return
        try:
            children = await list_child_dirs(current_uri, ctx)
        except Exception as exc:
            if is_not_found_error(exc):
                parent = current.parent
                if parent is None:
                    return
                current = parent
                continue
            return
        if children:
            return
        try:
            await remove_directory(current_uri, ctx)
        except Exception:
            return
        parent = current.parent
        if parent is None:
            return
        current = parent
