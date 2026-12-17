# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Queue consumer for durable directory maintenance tasks."""

from __future__ import annotations

import asyncio
import json
from typing import TYPE_CHECKING, Any, Optional

from openviking.server.error_mapping import mapped_error_result
from openviking.service.filesystem.directory_expire.message import DirectoryTaskMessage
from openviking.service.task.domain import sanitize_error
from openviking.service.task.tracker import get_task_tracker
from openviking.service.task.work_index import bind_task_context_from_message
from openviking.storage.queuefs.named_queue import DequeueHandlerBase
from openviking.storage.queuefs.process_result import ProcessResult

if TYPE_CHECKING:
    from openviking.service.filesystem.directory_expire.service import DirectoryTaskService


class DirectoryTaskProcessor(DequeueHandlerBase):
    def __init__(self, service: "DirectoryTaskService") -> None:
        self._service = service

    @staticmethod
    def _parse_message(data: dict[str, Any]) -> DirectoryTaskMessage:
        payload = data.get("data", data)
        if isinstance(payload, str):
            payload = json.loads(payload)
        if not isinstance(payload, dict):
            raise ValueError("Invalid directory task message")
        return DirectoryTaskMessage.from_dict(payload)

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
                result = await self._service.execute(message)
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
