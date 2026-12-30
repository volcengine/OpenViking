# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Queue consumer for restart-safe Session Phase 2 work."""

import asyncio
import json
from dataclasses import replace
from typing import TYPE_CHECKING, Any, Dict, Optional

from openviking.observability.context import (
    bind_root_observability_context,
    reset_root_observability_context,
)
from openviking.observability.log_safety import short_hash
from openviking.server.error_mapping import mapped_error_result
from openviking.server.identity import RequestContext, Role
from openviking.service.task.tracker import get_task_tracker
from openviking.service.task.work_index import (
    TaskWorkRejected,
    bind_task_context_from_message,
    extract_task_metadata,
)
from openviking.storage.errors import LockAcquisitionError
from openviking.storage.queuefs import QueueManager, get_queue_manager
from openviking.storage.queuefs.named_queue import DequeueHandlerBase
from openviking.storage.queuefs.process_result import ProcessResult
from openviking.storage.queuefs.session_commit_msg import (
    SESSION_COMMIT_LOCK_MAX_RETRIES,
    SessionCommitMsg,
)
from openviking.telemetry.span_models import create_root_span_attributes
from openviking.utils.model_aimd import model_admission_scope
from openviking_cli.session.user_id import UserIdentifier
from openviking_cli.utils import get_logger

if TYPE_CHECKING:
    from openviking.service.session.service import SessionService

logger = get_logger(__name__)

_LOCK_RETRY_BASE_DELAY_SECONDS = 2.0
_LOCK_RETRY_MAX_DELAY_SECONDS = 30.0


def _lock_retry_delay(retry_count: int) -> float:
    """Compute bounded exponential backoff for transient Phase 2 lock retries."""
    return min(
        _LOCK_RETRY_MAX_DELAY_SECONDS,
        _LOCK_RETRY_BASE_DELAY_SECONDS * (2 ** min(max(retry_count, 0), 4)),
    )


class SessionCommitProcessor(DequeueHandlerBase):
    def __init__(
        self,
        session_service: "SessionService",
    ) -> None:
        self._session_service = session_service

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
                return True
            with model_admission_scope():
                return await session.resume_queued_commit(msg)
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

    async def _requeue_after_lock_error(
        self,
        msg: SessionCommitMsg,
        ctx: RequestContext,
        exc: LockAcquisitionError,
    ) -> ProcessResult:
        if msg.lock_retry_count >= SESSION_COMMIT_LOCK_MAX_RETRIES:
            await get_task_tracker().fail(
                msg.task_id,
                str(exc),
                account_id=ctx.account_id,
                user_id=ctx.user.user_id,
                result=mapped_error_result(exc),
            )
            return ProcessResult.failed(str(exc))

        delay = _lock_retry_delay(msg.lock_retry_count)
        next_retry = msg.lock_retry_count + 1
        logger.warning(
            "Session commit hit lock contention; requeuing task_id=%s retry=%d/%d delay_s=%.1f error_type=%s",
            short_hash(str(msg.task_id)),
            next_retry,
            SESSION_COMMIT_LOCK_MAX_RETRIES,
            delay,
            type(exc).__name__,
            extra={"error_type": type(exc).__name__},
        )
        await asyncio.sleep(delay)

        retry_msg = replace(msg, lock_retry_count=next_retry)
        try:
            await get_queue_manager().enqueue(
                QueueManager.SESSION_COMMIT,
                retry_msg.to_dict(),
                group_key=retry_msg.queue_group_key,
            )
        except TaskWorkRejected:
            await self._finalize_cancelled(msg, ctx)
            return ProcessResult.cancelled()
        return ProcessResult.requeued()

    async def on_dequeue(self, data: Optional[Dict[str, Any]]) -> ProcessResult:
        if not data:
            return ProcessResult.success()

        try:
            msg, ctx = self._parse_message(data)
        except (json.JSONDecodeError, KeyError, TypeError, ValueError) as exc:
            return ProcessResult.failed(str(exc))
        metadata = extract_task_metadata(data)
        if metadata is not None and not msg._task_work_id:
            msg._task_work_id = metadata.work_id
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
            except LockAcquisitionError as exc:
                return await self._requeue_after_lock_error(msg, ctx, exc)
            except Exception as exc:
                return ProcessResult.failed(str(exc))
        return ProcessResult.success() if processed else ProcessResult.retry()
