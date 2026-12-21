# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Scope and cutoff primitives for directory maintenance Tasks."""

from __future__ import annotations

import re
from dataclasses import dataclass, field
from enum import Enum
from typing import Any

from openviking.core.namespace import canonical_session_root, canonical_user_root
from openviking.server.identity import RequestContext
from openviking.service.task.domain import sanitize_error
from openviking.utils.time_decay import parse_duration_ms
from openviking_cli.exceptions import InvalidArgumentError

DIRECTORY_EXPIRE_TASK_TYPE = "directory_expire"
DIRECTORY_TASK_RESOURCE_ID = "directory_task"
DAY_MS = 86_400_000
MAX_ERROR_SAMPLES = 20

_OLDER_THAN_RE = re.compile(r"^[1-9]\d*d$")


class DirectoryTaskScope(str, Enum):
    """The caller-owned parts of the directory tree that may be expired."""

    EVENTS = "events"
    SESSIONS = "sessions"
    ALL = "all"


AVAILABLE_SCOPES: tuple[DirectoryTaskScope, ...] = (
    DirectoryTaskScope.EVENTS,
    DirectoryTaskScope.SESSIONS,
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


def directory_task_roots(ctx: RequestContext, scope: DirectoryTaskScope | str) -> list[str]:
    """Roots scanned by the worker, both for submission and persisted task access."""
    scopes = resolve_scopes(scope)
    roots = []
    if DirectoryTaskScope.EVENTS in scopes:
        user = canonical_user_root(ctx)
        roots.extend((f"{user}/memories/events", f"{user}/peers"))
    if DirectoryTaskScope.SESSIONS in scopes:
        roots.append(canonical_session_root(ctx))
    return roots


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
