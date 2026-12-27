# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

import json
from typing import cast
from unittest.mock import AsyncMock, MagicMock

import pytest

from openviking.message import Message, TextPart
from openviking.scheduling.expiry import (
    ExpiryMode,
    ExpiryRegistration,
    ExpiryScheduler,
    ItemIdentity,
)
from openviking.service.session.expiry import SessionExpiryAdapter
from openviking.session.session import Session, SessionMeta
from openviking.storage.viking_fs import VikingFS


class _PathLock:
    def __init__(self):
        self.acquired = 0
        self.released = 0

    async def pathlock_acquire_exact(self, path, timeout_secs):
        del path, timeout_secs
        self.acquired += 1
        return "lease-1"

    async def pathlock_acquire_exact_batch(self, paths, timeout_secs, owner_lease_ref=None):
        self.acquired += 1
        return "file-lease"

    async def pathlock_release(self, lease):
        assert lease in {"lease-1", "file-lease"}
        self.released += 1


class _MetaVikingFS:
    def __init__(
        self,
        session_uri: str,
        persisted_meta: SessionMeta,
    ):
        self.meta_uri = f"{session_uri}/.meta.json"
        self.files = {self.meta_uri: json.dumps(persisted_meta.to_dict())}
        self._async_agfs = _PathLock()
        self.writes = []

    def _uri_to_path(self, uri, ctx=None):
        del uri, ctx
        return "/sessions/session-1"

    async def exists(self, uri, ctx=None):
        return uri in self.files

    async def read_file(self, uri, ctx=None):
        del ctx
        if uri not in self.files:
            raise FileNotFoundError(uri)
        return self.files[uri]

    async def write_file(self, uri, content, ctx=None, lease_ref=None, *, auto_pathlock=True):
        del ctx
        self.files[uri] = content
        self.writes.append((uri, content, lease_ref))


@pytest.mark.asyncio
async def test_commit_uses_event_tags_from_lock_protected_meta_snapshot(monkeypatch):
    session_uri = "viking://user/default/sessions/session-1"
    persisted_meta = SessionMeta(
        session_id="session-1",
        event_search_tags=["channel=app"],
    )
    viking_fs = _MetaVikingFS(session_uri, persisted_meta)
    session = Session(
        viking_fs=viking_fs,
        session_id="session-1",
        session_uri=session_uri,
    )
    session.meta.event_search_tags = ["channel=web"]
    archived_message = Message(
        id="message-1",
        role="user",
        parts=[TextPart("I want a refund")],
    )
    monkeypatch.setattr(
        session,
        "_read_live_messages_strict",
        AsyncMock(return_value=[archived_message]),
    )
    monkeypatch.setattr(session._archives, "list_refs", AsyncMock(return_value=[]))

    captured_queue_message = {}

    async def capture_phase1_marker(archive_uri, *, queue_message, **kwargs):
        del archive_uri, kwargs
        captured_queue_message.update(queue_message)
        raise RuntimeError("stop after queue snapshot")

    monkeypatch.setattr(session, "_write_phase1_marker", capture_phase1_marker)
    monkeypatch.setattr(session, "_write_failed_marker", AsyncMock())

    with pytest.raises(RuntimeError, match="stop after queue snapshot"):
        await session.commit_async()

    assert captured_queue_message["event_search_tags"] == ["channel=app"]
    assert viking_fs._async_agfs.acquired == 1
    assert viking_fs._async_agfs.released == 1


@pytest.mark.asyncio
async def test_update_config_updates_policy_and_tags_in_one_locked_write():
    session_uri = "viking://user/default/sessions/session-1"
    persisted_meta = SessionMeta(
        session_id="session-1",
        message_count=41,
        pending_tokens=8200,
        auto_commit_policy={
            "pending_token_threshold": 8000,
            "message_count_threshold": 40,
        },
        event_search_tags=["channel=web"],
    )
    viking_fs = _MetaVikingFS(session_uri, persisted_meta)
    session = Session(
        viking_fs=viking_fs,
        session_id="session-1",
        session_uri=session_uri,
    )

    await session.update_config(
        event_search_tags=["channel=app"],
        auto_commit_policy={
            "pending_token_threshold": 8000,
            "message_count_threshold": 25,
            "idle_timeout_seconds": 86400,
            "keep_recent_count": 2,
            "min_commit_interval_seconds": 0,
        },
    )

    saved_meta = SessionMeta.from_dict(json.loads(viking_fs.files[viking_fs.meta_uri]))
    assert saved_meta.event_search_tags == ["channel=app"]
    assert saved_meta.auto_commit_policy["message_count_threshold"] == 25
    assert saved_meta.message_count == 41
    assert saved_meta.pending_tokens == 8200
    assert len(viking_fs.writes) == 1
    assert viking_fs._async_agfs.acquired == viking_fs._async_agfs.released


@pytest.mark.asyncio
@pytest.mark.parametrize("original_policy", [None, {"idle_timeout_seconds": 0}])
async def test_enabling_idle_policy_registers_deadline_for_saved_messages(original_policy):
    session_uri = "viking://user/default/sessions/session-1"
    viking_fs = _MetaVikingFS(
        session_uri,
        SessionMeta(
            session_id="session-1",
            message_count=1,
            last_message_at="2026-12-05T09:00:00+00:00",
            auto_commit_policy=original_policy,
        ),
    )
    scheduler = MagicMock(spec=ExpiryScheduler)
    session = Session(
        viking_fs=cast(VikingFS, viking_fs),
        session_id="session-1",
        session_uri=session_uri,
        expiry_reporter=SessionExpiryAdapter(scheduler),
    )

    state_at_report: list[tuple[int, int]] = []

    async def record_report(_registration):
        saved_meta = json.loads(viking_fs.files[viking_fs.meta_uri])
        state_at_report.append(
            (
                saved_meta["auto_commit_policy"]["idle_timeout_seconds"],
                viking_fs._async_agfs.released,
            )
        )

    scheduler.report.side_effect = record_report
    await session.update_config(auto_commit_policy={"idle_timeout_seconds": 300})

    assert state_at_report == [(300, 0)]
    scheduler.report.assert_awaited_once_with(
        ExpiryRegistration(
            identity=ItemIdentity(
                "session", session.ctx.account_id, session.ctx.user.user_id, "session-1"
            ),
            due_at_ms=1796461500000,
            timeout_seconds=300,
            mode=ExpiryMode.IDLE_ONESHOT,
        )
    )
    await session.update_config(event_search_tags=["channel=app"])
    await session.update_config(auto_commit_policy={"pending_token_threshold": 0})
    assert scheduler.report.await_count == 1


@pytest.mark.asyncio
@pytest.mark.parametrize("message_count", [0, 1])
async def test_enabling_idle_policy_saves_config_when_no_report_can_complete(message_count):
    session_uri = "viking://user/default/sessions/session-1"
    viking_fs = _MetaVikingFS(
        session_uri,
        SessionMeta(
            session_id="session-1",
            message_count=message_count,
            last_message_at="2026-12-05T09:00:00+00:00",
        ),
    )
    scheduler = MagicMock(spec=ExpiryScheduler)
    scheduler.report.side_effect = RuntimeError("expiry unavailable")
    session = Session(
        viking_fs=cast(VikingFS, viking_fs),
        session_id="session-1",
        session_uri=session_uri,
        expiry_reporter=SessionExpiryAdapter(scheduler),
    )

    await session.update_config(auto_commit_policy={"idle_timeout_seconds": 300})

    saved_meta = json.loads(viking_fs.files[viking_fs.meta_uri])
    assert saved_meta["auto_commit_policy"]["idle_timeout_seconds"] == 300
    assert scheduler.report.await_count == message_count
