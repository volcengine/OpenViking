# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

from __future__ import annotations

from datetime import datetime, timedelta, timezone

import pytest

import openviking.service.session.auto_commit as auto_commit_module
import openviking.service.session.service as session_service_module
from openviking.server.identity import RequestContext
from openviking.service.session.auto_commit import compute_next_check_at
from openviking.service.session.service import SessionService
from openviking_cli.session.user_id import UserIdentifier
from openviking_cli.utils.config.memory_config import SessionAutoCommitConfig

_REAL_DATETIME = datetime


class _Python310LikeDateTime:
    @classmethod
    def fromisoformat(cls, value: str):
        if isinstance(value, str) and value.endswith("Z"):
            raise ValueError("Invalid isoformat string")
        return _REAL_DATETIME.fromisoformat(value)

    @classmethod
    def now(cls):
        return _REAL_DATETIME.now()

    @classmethod
    def fromtimestamp(cls, timestamp: float, tz=None):
        return _REAL_DATETIME.fromtimestamp(timestamp, tz=tz)


class _FakeSessionMeta:
    def __init__(
        self,
        *,
        auto_commit_policy: dict | None,
        pending_tokens: int = 0,
        message_count: int = 0,
        keep_recent_count: int = 0,
        last_message_at: str = "",
        last_auto_commit_at: str = "",
    ) -> None:
        self.auto_commit_policy = auto_commit_policy
        self.pending_tokens = pending_tokens
        self.message_count = message_count
        self.keep_recent_count = keep_recent_count
        self.last_message_at = last_message_at
        self.last_auto_commit_at = last_auto_commit_at

    def to_dict(self) -> dict:
        return {
            "auto_commit_policy": self.auto_commit_policy,
            "pending_tokens": self.pending_tokens,
            "message_count": self.message_count,
            "keep_recent_count": self.keep_recent_count,
            "last_message_at": self.last_message_at,
            "last_auto_commit_at": self.last_auto_commit_at,
        }


class _FakeAutoCommitSession:
    def __init__(self, meta: _FakeSessionMeta) -> None:
        self.meta = meta
        self.commit_calls: list[tuple[int, bool, bool]] = []
        self.save_calls = 0

    async def commit_async(
        self,
        *,
        keep_recent_count: int = 0,
        persist_keep_recent_count: bool = True,
        record_auto_commit_success: bool = False,
    ):
        self.commit_calls.append(
            (keep_recent_count, persist_keep_recent_count, record_auto_commit_success)
        )
        return {"archived": True}

    async def _save_meta(self):
        self.save_calls += 1


class _FakeTaskTracker:
    async def has_running(self, *args, **kwargs) -> bool:
        return False


def _auto_commit_ctx() -> RequestContext:
    return RequestContext(
        user=UserIdentifier(account_id="acct_a", user_id="user_b"),
        role="user",
    )


def _session_service_for_auto_commit_test(
    monkeypatch: pytest.MonkeyPatch,
    session: _FakeAutoCommitSession,
) -> SessionService:
    service = SessionService()
    service.set_session_auto_commit_config(SessionAutoCommitConfig(enabled=True))

    async def fake_get(session_id, ctx, auto_create=False):
        return session

    monkeypatch.setattr(service, "get", fake_get)
    monkeypatch.setattr(session_service_module, "get_task_tracker", lambda: _FakeTaskTracker())
    return service


def test_compute_next_check_at_parses_utc_z_timestamps_on_python310(monkeypatch):
    monkeypatch.setattr(auto_commit_module, "datetime", _Python310LikeDateTime)

    assert compute_next_check_at("2026-06-20T10:00:00.000Z", 60) == "2026-06-20T10:01:00+00:00"


@pytest.mark.asyncio
async def test_run_auto_commit_skips_when_below_token_threshold(monkeypatch):
    session = _FakeAutoCommitSession(
        _FakeSessionMeta(
            auto_commit_policy={
                "pending_token_threshold": 100,
                "message_count_threshold": 50,
                "keep_recent_count": 0,
                "min_commit_interval_seconds": 0,
            },
            pending_tokens=10,
            message_count=1,
        )
    )
    service = _session_service_for_auto_commit_test(monkeypatch, session)

    await service.run_auto_commit("session_a", _auto_commit_ctx(), reason="message_write")

    assert session.commit_calls == []
    assert session.save_calls == 0


@pytest.mark.asyncio
async def test_run_auto_commit_skips_when_policy_is_disabled(monkeypatch):
    session = _FakeAutoCommitSession(
        _FakeSessionMeta(
            auto_commit_policy=None,
            pending_tokens=10_000,
            message_count=1_000,
        )
    )
    service = _session_service_for_auto_commit_test(monkeypatch, session)

    await service.run_auto_commit("session_a", _auto_commit_ctx(), reason="message_write")

    assert session.commit_calls == []
    assert session.save_calls == 0


@pytest.mark.asyncio
async def test_maybe_schedule_auto_commit_reuses_loaded_session(monkeypatch):
    session = _FakeAutoCommitSession(
        _FakeSessionMeta(
            auto_commit_policy=None,
            pending_tokens=10_000,
            message_count=1_000,
        )
    )
    service = SessionService()

    async def fail_get(*args, **kwargs):
        raise AssertionError("session should be reused instead of reloaded")

    monkeypatch.setattr(service, "get", fail_get)

    did_schedule = await service.maybe_schedule_auto_commit(
        "session_a",
        _auto_commit_ctx(),
        reason_hint="message_write",
        session=session,
    )

    assert did_schedule is False


@pytest.mark.asyncio
async def test_maybe_schedule_auto_commit_swallows_scheduling_errors(monkeypatch):
    session = _FakeAutoCommitSession(
        _FakeSessionMeta(
            auto_commit_policy={
                "pending_token_threshold": 100,
                "message_count_threshold": 500,
            },
            pending_tokens=101,
            message_count=5,
        )
    )
    service = SessionService()
    service.set_session_auto_commit_config(SessionAutoCommitConfig())

    class _FailingTaskTracker:
        async def has_running(self, *args, **kwargs) -> bool:
            raise RuntimeError("task store unavailable")

    monkeypatch.setattr(session_service_module, "get_task_tracker", lambda: _FailingTaskTracker())

    did_schedule = await service.maybe_schedule_auto_commit(
        "session_a",
        _auto_commit_ctx(),
        reason_hint="message_write",
        session=session,
    )

    assert did_schedule is False
    assert session.commit_calls == []
    session = _FakeAutoCommitSession(
        _FakeSessionMeta(
            auto_commit_policy={
                "pending_token_threshold": 100,
                "message_count_threshold": 500,
                "keep_recent_count": 3,
                "min_commit_interval_seconds": 0,
            },
            pending_tokens=101,
            message_count=5,
        )
    )
    service = _session_service_for_auto_commit_test(monkeypatch, session)

    await service.run_auto_commit("session_a", _auto_commit_ctx(), reason="message_write")

    # message_write reserves the configured keep_recent tail and persists it.
    assert session.commit_calls == [(3, True, True)]
    assert session.save_calls == 0
    assert session.meta.last_auto_commit_at == ""


@pytest.mark.asyncio
async def test_run_auto_commit_throttles_with_utc_z_last_auto_commit_at_on_python310(monkeypatch):
    monkeypatch.setattr(session_service_module, "datetime", _Python310LikeDateTime)
    session = _FakeAutoCommitSession(
        _FakeSessionMeta(
            auto_commit_policy={
                "pending_token_threshold": 100,
                "message_count_threshold": 500,
                "keep_recent_count": 0,
                "min_commit_interval_seconds": 60,
            },
            pending_tokens=101,
            message_count=5,
            last_auto_commit_at="2099-01-01T00:00:00.000Z",
        )
    )
    service = _session_service_for_auto_commit_test(monkeypatch, session)

    await service.run_auto_commit("session_a", _auto_commit_ctx(), reason="message_write")

    assert session.commit_calls == []
    assert session.save_calls == 0


@pytest.mark.asyncio
async def test_run_auto_commit_rechecks_idle_timeout_before_committing(monkeypatch):
    session = _FakeAutoCommitSession(
        _FakeSessionMeta(
            auto_commit_policy={
                "idle_timeout_seconds": 300,
                "keep_recent_count": 0,
            },
            pending_tokens=1,
            message_count=1,
            last_message_at=datetime.now(timezone.utc).isoformat(),
        )
    )
    service = _session_service_for_auto_commit_test(monkeypatch, session)

    await service.run_auto_commit("session_a", _auto_commit_ctx(), reason="idle_timeout")

    assert session.commit_calls == []
    assert session.save_calls == 0


@pytest.mark.asyncio
async def test_run_auto_commit_idle_commits_full_backlog_without_persisting_keep_recent(
    monkeypatch,
):
    session = _FakeAutoCommitSession(
        _FakeSessionMeta(
            auto_commit_policy={
                "idle_timeout_seconds": 60,
                "keep_recent_count": 5,
            },
            pending_tokens=10,
            message_count=8,
            last_message_at=(datetime.now(timezone.utc) - timedelta(minutes=5)).isoformat(),
        )
    )
    service = _session_service_for_auto_commit_test(monkeypatch, session)

    await service.run_auto_commit("session_a", _auto_commit_ctx(), reason="idle_timeout")

    # Idle commits the full backlog and must not overwrite the stored keep pref.
    assert session.commit_calls == [(0, False, True)]
    assert session.save_calls == 0
