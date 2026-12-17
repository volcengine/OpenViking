# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Directory maintenance tasks and their queue execution."""

from __future__ import annotations

import time
from typing import TYPE_CHECKING, Any, Optional

from openviking.server.identity import RequestContext, Role
from openviking.service.filesystem.directory_expire.calendar import CalendarCleanup
from openviking.service.filesystem.directory_expire.message import DirectoryTaskMessage
from openviking.service.filesystem.directory_expire.scopes import (
    DIRECTORY_EXPIRE_TASK_TYPE,
    DIRECTORY_TASK_RESOURCE_ID,
    DirectoryTaskScope,
    ScopeStats,
    compute_cutoff_ms,
    normalize_scope,
    parse_older_than_days,
    resolve_scopes,
)
from openviking.service.filesystem.directory_expire.sessions import SessionCleanup
from openviking.service.task.tracker import (
    TaskAlreadyActive,
    TaskRecord,
    get_task_tracker,
)
from openviking.service.task.work_index import bind_task_context
from openviking_cli.exceptions import (
    ConflictError,
    NotInitializedError,
)
from openviking_cli.session.user_id import UserIdentifier
from openviking_cli.utils import get_logger

if TYPE_CHECKING:
    from openviking.service.filesystem.service import FSService
    from openviking.service.session.service import SessionService
    from openviking.storage.queuefs.queue_manager import QueueManager
    from openviking.storage.viking_fs import VikingFS

logger = get_logger(__name__)


class DirectoryTaskService:
    """Submit and execute single-run directory maintenance tasks."""

    def __init__(self) -> None:
        self._viking_fs: Optional["VikingFS"] = None
        self._fs: Optional["FSService"] = None
        self._sessions: Optional["SessionService"] = None
        self._queue_manager: Optional["QueueManager"] = None

    def set_dependencies(
        self,
        *,
        viking_fs: "VikingFS",
        fs: "FSService",
        sessions: "SessionService",
        queue_manager: Optional["QueueManager"],
    ) -> None:
        self._viking_fs = viking_fs
        self._fs = fs
        self._sessions = sessions
        self._queue_manager = queue_manager

    def _ensure_initialized(
        self,
    ) -> tuple["VikingFS", "FSService", "SessionService", "QueueManager"]:
        if (
            self._viking_fs is None
            or self._fs is None
            or self._sessions is None
            or self._queue_manager is None
        ):
            raise NotInitializedError("DirectoryTaskService")
        return self._viking_fs, self._fs, self._sessions, self._queue_manager

    async def emit(
        self,
        ctx: RequestContext,
        *,
        scope: DirectoryTaskScope | str,
        older_than: str,
    ) -> TaskRecord:
        """Create one durable task and enqueue its single Work item."""

        _viking_fs, _fs, _sessions, queue_manager = self._ensure_initialized()
        selected_scope = normalize_scope(scope)
        days = parse_older_than_days(older_than)
        cutoff_ms = compute_cutoff_ms(int(time.time() * 1000), days)
        tracker = get_task_tracker()

        try:
            task = await tracker.create(
                DIRECTORY_EXPIRE_TASK_TYPE,
                DIRECTORY_TASK_RESOURCE_ID,
                account_id=ctx.account_id,
                user_id=ctx.user.user_id,
                meta={
                    "scope": selected_scope.value,
                    "older_than": older_than,
                    "older_than_days": days,
                    "cutoff_ms": cutoff_ms,
                },
                reject_if_active=True,
            )
        except TaskAlreadyActive as exc:
            raise ConflictError(
                "A directory task is already active",
                details={"task_type": DIRECTORY_EXPIRE_TASK_TYPE},
            ) from exc

        message = DirectoryTaskMessage(
            task_id=task.task_id,
            scope=selected_scope.value,
            older_than_days=days,
            cutoff_ms=cutoff_ms,
            account_id=ctx.account_id,
            user_id=ctx.user.user_id,
        )
        try:
            with bind_task_context(
                task.task_id,
                ctx.account_id,
                ctx.user.user_id,
                task_type=DIRECTORY_EXPIRE_TASK_TYPE,
            ):
                await queue_manager.enqueue(
                    queue_manager.DIRECTORY_TASK,
                    message.to_dict(),
                )
        except BaseException:
            if not await tracker.has_work(
                task.task_id,
                account_id=ctx.account_id,
                user_id=ctx.user.user_id,
            ):
                await tracker.fail(
                    task.task_id,
                    "Failed to enqueue directory task",
                    account_id=ctx.account_id,
                    user_id=ctx.user.user_id,
                )
            raise

        return (
            await tracker.get(
                task.task_id,
                account_id=ctx.account_id,
                user_id=ctx.user.user_id,
            )
            or task
        )

    async def execute(self, message: DirectoryTaskMessage) -> dict[str, Any]:
        """Run one queue message without mutating its enqueue-time cutoff."""

        viking_fs, fs, sessions, _queue_manager = self._ensure_initialized()
        ctx = RequestContext(
            user=UserIdentifier(message.account_id, message.user_id),
            role=Role.USER,
        )
        calendar = CalendarCleanup(fs)
        session_cleanup = SessionCleanup(fs, viking_fs, sessions)

        requested_scope = normalize_scope(message.scope)
        result: dict[str, Any] = {
            "scope": requested_scope.value,
            "older_than_days": message.older_than_days,
            "cutoff_ms": message.cutoff_ms,
            "scopes": {},
        }
        for scope in resolve_scopes(requested_scope):
            stats = ScopeStats()
            if scope is DirectoryTaskScope.EVENTS:
                await calendar.clean(ctx, message.cutoff_ms, stats)
            elif scope is DirectoryTaskScope.SESSIONS:
                await session_cleanup.clean(ctx, message.cutoff_ms, stats)
            else:  # pragma: no cover - resolve_scopes rejects additions first
                raise NotInitializedError(f"DirectoryTaskScope:{scope.value}")
            result["scopes"][scope.value] = stats.to_dict()
        return result
