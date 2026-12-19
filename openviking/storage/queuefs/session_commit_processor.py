# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Queue consumer for restart-safe Session Phase 2 work."""

import asyncio
import json
from typing import TYPE_CHECKING, Any, Dict, Optional, Tuple

from openviking.observability.context import (
    bind_root_observability_context,
    reset_root_observability_context,
)
from openviking.server.identity import RequestContext, Role
from openviking.service.task.tracker import get_task_tracker
from openviking.service.task.work_index import bind_task_context_from_message
from openviking.storage.queuefs.named_queue import DequeueHandlerBase
from openviking.storage.queuefs.process_result import ProcessResult
from openviking.storage.queuefs.session_commit_msg import SessionCommitMsg
from openviking.telemetry.span_models import create_root_span_attributes
from openviking_cli.session.user_id import UserIdentifier

if TYPE_CHECKING:
    from openviking.service.session.service import SessionService


class SessionCommitProcessor(DequeueHandlerBase):
    DEPENDENCY_WAIT_BASE_SECONDS = 1.0
    DEPENDENCY_WAIT_MAX_SECONDS = 30.0

    def __init__(
        self,
        session_service: "SessionService",
    ) -> None:
        self._session_service = session_service
        self._dependency_wait_attempts: Dict[Tuple[str, str], int] = {}

    @staticmethod
    def _dependency_wait_key(msg: SessionCommitMsg) -> Tuple[str, str]:
        return msg.session_id, msg.archive_uri

    @classmethod
    def _dependency_wait_delay(cls, attempt: int) -> float:
        return min(
            cls.DEPENDENCY_WAIT_BASE_SECONDS * (2 ** min(attempt, 5)),
            cls.DEPENDENCY_WAIT_MAX_SECONDS,
        )

    async def _defer_dependency_wait(self, msg: SessionCommitMsg) -> None:
        key = self._dependency_wait_key(msg)
        attempt = self._dependency_wait_attempts.get(key, 0)
        delay = self._dependency_wait_delay(attempt)
        await asyncio.sleep(delay)
        self._dependency_wait_attempts[key] = attempt + 1

    @staticmethod
    def _parse_message(data: Dict[str, Any]) -> tuple[SessionCommitMsg, RequestContext]:
        payload = data.get("data", data)
        if isinstance(payload, str):
            payload = json.loads(payload)
        msg = SessionCommitMsg.from_dict(payload)
        ctx = RequestContext(
            user=UserIdentifier.from_dict(msg.user),
            role=Role.USER,
        )
        return msg, ctx

    async def _process(self, msg: SessionCommitMsg, ctx: RequestContext) -> bool:
        # Bind a root observability context so Phase-2 extraction VLM/embedding
        # token events are attributed to the committing account/user rather than
        # "__unknown__" (mirrors SemanticProcessor.on_dequeue). Restore the
        # worker's previous context when processing finishes.
        with bind_task_context_from_message(msg.to_dict()):
            return await self._process_bound(msg, ctx)

    async def _process_bound(self, msg: SessionCommitMsg, ctx: RequestContext) -> bool:
        root_attrs = create_root_span_attributes(
            http_method="QUEUE",
            http_route="/queuefs/session_commit",
            request_id=msg.task_id,
            url_path=msg.session_uri,
        )
        root_attrs.account_id = ctx.account_id
        root_attrs.user_id = ctx.user.user_id
        root_context_token = bind_root_observability_context(root_attrs)
        try:
            session = self._session_service.session(
                ctx,
                msg.session_id,
                session_uri=msg.session_uri,
            )
            if not await session.exists():
                error = f"Session '{msg.session_id}' no longer exists"
                tracker = get_task_tracker()
                await tracker.fail(
                    msg.task_id,
                    error,
                    account_id=ctx.account_id,
                    user_id=ctx.user.user_id,
                )
                self._dependency_wait_attempts.pop(self._dependency_wait_key(msg), None)
                return True
            processed = await session.resume_queued_commit(msg)
            key = self._dependency_wait_key(msg)
            if processed:
                self._dependency_wait_attempts.pop(key, None)
                return True
            await self._defer_dependency_wait(msg)
            return False
        finally:
            reset_root_observability_context(root_context_token)

    async def _finalize_cancelled(self, msg: SessionCommitMsg, ctx: RequestContext) -> None:
        session = self._session_service.session(
            ctx,
            msg.session_id,
            session_uri=msg.session_uri,
        )
        if await session.exists():
            await session.finalize_cancelled_commit(msg.archive_uri)

    async def on_cancelled(self, data: Optional[Dict[str, Any]]) -> ProcessResult:
        if not data:
            return ProcessResult.cancelled()

        try:
            msg, ctx = self._parse_message(data)
        except (json.JSONDecodeError, KeyError, TypeError, ValueError) as exc:
            return ProcessResult.failed(str(exc))

        await self._finalize_cancelled(msg, ctx)
        return ProcessResult.cancelled()

    async def on_dequeue(self, data: Optional[Dict[str, Any]]) -> ProcessResult:
        if not data:
            return ProcessResult.success()

        try:
            msg, ctx = self._parse_message(data)
        except (json.JSONDecodeError, KeyError, TypeError, ValueError) as exc:
            return ProcessResult.failed(str(exc))
        # Failed registration must retain queue work; processing errors remain terminal.
        await get_task_tracker().create(
            "session_commit",
            resource_id=msg.session_id,
            account_id=ctx.account_id,
            user_id=ctx.user.user_id,
            task_id=msg.task_id,
        )
        with bind_task_context_from_message(data):
            try:
                processed = await self._process(msg, ctx)
            except Exception as exc:
                return ProcessResult.failed(str(exc))
        return ProcessResult.success() if processed else ProcessResult.retry()
