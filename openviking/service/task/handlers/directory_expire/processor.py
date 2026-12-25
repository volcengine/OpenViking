# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Queue consumer for durable directory maintenance tasks."""

from __future__ import annotations

import asyncio
import json
from typing import TYPE_CHECKING, Any, Optional

from openviking.server.error_mapping import mapped_error_result
from openviking.server.identity import RequestContext, Role
from openviking.service.task.domain import sanitize_error
from openviking.service.task.handlers.directory_expire.calendar import CalendarCleanup
from openviking.service.task.handlers.directory_expire.memory import MemoryBucketCleanup
from openviking.service.task.handlers.directory_expire.message import DirectoryTaskMessage
from openviking.service.task.handlers.directory_expire.sessions import SessionCleanup
from openviking.service.task.handlers.directory_expire.targets import (
    DirectoryTaskTarget,
    TargetStats,
    normalize_target,
    resolve_targets,
)
from openviking.service.task.handlers.directory_expire.temp import TempBucketCleanup
from openviking.service.task.tracker import get_task_tracker
from openviking.service.task.work_index import bind_task_context_from_message
from openviking.storage.queuefs.named_queue import DequeueHandlerBase
from openviking.storage.queuefs.process_result import ProcessResult
from openviking_cli.exceptions import NotInitializedError
from openviking_cli.session.user_id import UserIdentifier

if TYPE_CHECKING:
    from openviking.service.filesystem.service import FSService
    from openviking.service.session.service import SessionService
    from openviking.storage.viking_fs import VikingFS


class DirectoryTaskProcessor(DequeueHandlerBase):
    def __init__(
        self,
        fs: "FSService",
        viking_fs: Optional["VikingFS"] = None,
        sessions: Optional["SessionService"] = None,
    ) -> None:
        self._fs = fs
        self._viking_fs = viking_fs
        self._sessions = sessions

    @staticmethod
    def _parse_message(data: dict[str, Any]) -> DirectoryTaskMessage:
        payload = data.get("data", data)
        if isinstance(payload, str):
            payload = json.loads(payload)
        if not isinstance(payload, dict):
            raise ValueError("Invalid directory task message")
        return DirectoryTaskMessage.from_dict(payload)

    async def execute(self, message: DirectoryTaskMessage) -> dict[str, Any]:
        """Run one queue message without mutating its enqueue-time cutoff."""
        viking_fs = self._viking_fs or self._fs._ensure_initialized()

        requested_target = normalize_target(message.target)
        targets = resolve_targets(requested_target)
        if DirectoryTaskTarget.SESSIONS in targets and self._sessions is None:
            raise NotInitializedError(
                "SessionService",
                details={"target": requested_target.value, "missing": "SessionService"},
            )

        ctx = RequestContext(
            user=UserIdentifier(message.account_id, message.user_id),
            role=Role.USER,
        )
        cleaners = {
            DirectoryTaskTarget.EVENTS: CalendarCleanup(self._fs).clean,
            DirectoryTaskTarget.SESSIONS: SessionCleanup(self._fs, viking_fs, self._sessions).clean,
            DirectoryTaskTarget.TEMP: TempBucketCleanup(viking_fs).clean,
            DirectoryTaskTarget.MEMORY_BUCKET: MemoryBucketCleanup(viking_fs).clean,
        }

        result: dict[str, Any] = {
            "target": requested_target.value,
            "older_than_days": message.older_than_days,
            "cutoff_ms": message.cutoff_ms,
            "targets": {},
        }
        for target in targets:
            stats = TargetStats()
            await cleaners[target](ctx, message.cutoff_ms, stats)
            result["targets"][target.value] = stats.to_dict()
        return result

    async def on_dequeue(self, data: Optional[dict[str, Any]]) -> ProcessResult:
        if not data:
            return ProcessResult.success()
        try:
            message = self._parse_message(data)
        except (json.JSONDecodeError, TypeError, ValueError) as exc:
            return ProcessResult.failed(str(exc))

        tracker = get_task_tracker()
        with bind_task_context_from_message(data):
            try:
                result = await self.execute(message)
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                error = sanitize_error(str(exc) or type(exc).__name__)
                await tracker.fail(
                    message.task_id,
                    error,
                    account_id=message.account_id,
                    user_id=message.user_id,
                    result=mapped_error_result(exc),
                )
                return ProcessResult.failed(error)
            await tracker.complete(
                message.task_id,
                result,
                account_id=message.account_id,
                user_id=message.user_id,
            )
        return ProcessResult.success(result)
