# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Session business adapter for distributed expiry scheduling."""

from __future__ import annotations

import asyncio
from datetime import datetime, timezone
from typing import TYPE_CHECKING, Any

from openviking.observability.log_safety import safe_log_fields
from openviking.scheduling.expiry import (
    SESSION_ITEM_TYPE,
    CallbackRequest,
    CallbackResult,
    CallbackStatus,
    ExpiryMode,
    ExpiryRegistration,
    ExpiryScheduler,
    HandlerOptions,
    ItemIdentity,
)
from openviking.server.identity import RequestContext, Role
from openviking.session.auto_commit_policy import AutoCommitPolicy
from openviking.session.session import SessionExpirySnapshot
from openviking_cli.session.user_id import UserIdentifier
from openviking_cli.utils import get_logger

if TYPE_CHECKING:
    from openviking.service.session.service import SessionService

logger = get_logger(__name__)


def install_session_expiry(
    scheduler: ExpiryScheduler,
    sessions: "SessionService",
    *,
    concurrency: int = 8,
) -> None:
    scheduler.register_handler(
        SESSION_ITEM_TYPE,
        SessionTimeoutHandler(sessions),
        options=HandlerOptions(
            concurrency=concurrency,
            max_attempts=3,
            metadata_enabled=False,
        ),
    )
    sessions.set_session_expiry_adapter(SessionExpiryAdapter(scheduler))


def timestamp_ms(value: str) -> int:
    normalized = value[:-1] + "+00:00" if value.endswith("Z") else value
    parsed = datetime.fromisoformat(normalized)
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)
    return int(parsed.astimezone(timezone.utc).timestamp() * 1000)


class SessionExpiryAdapter:
    def __init__(self, scheduler: ExpiryScheduler) -> None:
        self._scheduler = scheduler

    @staticmethod
    def build_report(snapshot: SessionExpirySnapshot) -> ExpiryRegistration | None:
        if snapshot.auto_commit_policy is None:
            return None
        policy = AutoCommitPolicy.from_dict(snapshot.auto_commit_policy)
        timeout = policy.idle_timeout_seconds
        if timeout <= 0:
            return None
        due = timestamp_ms(snapshot.last_message_at) + timeout * 1000
        if snapshot.last_idle_commit_accepted_at:
            due = max(due, timestamp_ms(snapshot.last_idle_commit_accepted_at) + timeout * 1000)
        if policy.min_commit_interval_seconds and snapshot.last_auto_commit_at:
            due = max(
                due,
                timestamp_ms(snapshot.last_auto_commit_at)
                + policy.min_commit_interval_seconds * 1000,
            )
        return ExpiryRegistration(
            identity=ItemIdentity(
                SESSION_ITEM_TYPE,
                snapshot.account_id,
                snapshot.user_id,
                snapshot.session_id,
            ),
            due_at_ms=due,
            timeout_seconds=timeout,
            mode=ExpiryMode.IDLE_ONESHOT,
        )

    async def report_after_append(self, snapshot: SessionExpirySnapshot) -> None:
        try:
            report = self.build_report(snapshot)
            if report is not None:
                await self._scheduler.report(report)
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            self.record_report_failure("report_failed", exc)

    async def unregister_after_delete(self, identity: ItemIdentity) -> None:
        try:
            await self._scheduler.unregister(identity)
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            self.record_report_failure("unregister_failed", exc)

    async def report_policy_change(self, snapshot: SessionExpirySnapshot) -> None:
        report = self.build_report(snapshot) if snapshot.has_pending_content else None
        if report is not None:
            await self._scheduler.report(report)
        else:
            await self._scheduler.unregister(
                ItemIdentity(
                    SESSION_ITEM_TYPE, snapshot.account_id, snapshot.user_id, snapshot.session_id
                )
            )

    async def check_before_commit(self, snapshot: SessionExpirySnapshot) -> dict | None:
        report = self.build_report(snapshot)
        if report is None:
            return {"status": "skipped", "reason": "idle_disabled"}
        if report.due_at_ms > int(datetime.now(timezone.utc).timestamp() * 1000):
            await self._scheduler.report(report)
            return {"status": "deferred", "reason": "idle_rescheduled"}
        return None

    def record_report_failure(self, reason: str, exc: Exception | None = None) -> None:
        error_type = type(exc).__name__ if exc is not None else "unknown"
        error_code = (
            safe_log_fields({"error_code": getattr(exc, "code", None)}).get("error_code") or reason
        )
        (logger.error if reason == "report_failed" else logger.info)(
            "session expiry operation failed reason=%s error_code=%s error_type=%s",
            reason,
            error_code,
            error_type,
            extra={
                "degraded": True,
                "operation": "session.expiry",
                "error_code": error_code,
                "error_type": error_type,
            },
        )


class SessionTimeoutHandler:
    def __init__(self, sessions: "SessionService") -> None:
        self._sessions = sessions

    async def handle(self, request: CallbackRequest) -> CallbackResult:
        result = await self._sessions.commit_on_timeout(
            request.identity.local_id, self._make_context(request.identity)
        )
        if result.get("status") == "deferred" and result.get("reason") == "idle_rescheduled":
            return CallbackResult(CallbackStatus.COMPLETED, "idle_rescheduled")
        return self._to_callback_result(result)

    def _make_context(self, identity: ItemIdentity) -> RequestContext:
        return RequestContext(
            user=UserIdentifier(account_id=identity.account_id, user_id=identity.user_id),
            role=Role.USER,
        )

    def _to_callback_result(self, result: dict[str, Any]) -> CallbackResult:
        status = result.get("status")
        if status == "accepted":
            return CallbackResult(CallbackStatus.COMPLETED, "accepted")
        if status == "skipped" and result.get("reason") in {
            "not_found",
            "idle_disabled",
            "no_messages",
        }:
            return CallbackResult(CallbackStatus.COMPLETED, str(result["reason"]))
        return CallbackResult(CallbackStatus.RETRY, "unexpected_commit_result")
