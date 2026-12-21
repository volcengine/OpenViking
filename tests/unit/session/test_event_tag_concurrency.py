# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

import asyncio
import json
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from openviking.message import Message, TextPart
from openviking.scheduling.expiry import ExpiryMode
from openviking.service.session_expiry import SessionExpiryAdapter
from openviking.session.session import Session, SessionMeta


class _PathLock:
    def __init__(self):
        self.acquired = self.released = 0

    async def pathlock_acquire_exact(self, *_args, **_kwargs):
        self.acquired += 1
        return "lease-1"

    async def pathlock_acquire_exact_batch(self, *_args, **_kwargs):
        self.acquired += 1
        return "file-lease"

    async def pathlock_release(self, lease):
        assert lease in {"lease-1", "file-lease"}
        self.released += 1


class _MetaVikingFS:
    def __init__(self, session_uri: str, persisted_meta: SessionMeta):
        self.meta_uri = f"{session_uri}/.meta.json"
        self.files = {self.meta_uri: json.dumps(persisted_meta.to_dict())}
        self._async_agfs = _PathLock()
        self.writes = []

    def _uri_to_path(self, *_args, **_kwargs):
        return "/sessions/session-1"

    async def exists(self, uri, ctx=None):
        return uri in self.files

    async def read_file(self, uri, ctx=None):
        if uri not in self.files:
            raise FileNotFoundError(uri)
        return self.files[uri]

    async def write_file(self, uri, content, ctx=None, lease_ref=None):
        self.files[uri] = content
        self.writes.append((uri, content, lease_ref))


@pytest.mark.asyncio
async def test_commit_uses_event_tags_from_lock_protected_meta_snapshot(monkeypatch):
    session_uri = "viking://user/default/sessions/session-1"
    viking_fs = _MetaVikingFS(
        session_uri, SessionMeta(session_id="session-1", event_search_tags=["channel=app"])
    )
    session = Session(viking_fs=viking_fs, session_id="session-1", session_uri=session_uri)
    session.meta.event_search_tags = ["channel=web"]
    msg = Message(id="message-1", role="user", parts=[TextPart("I want a refund")])
    monkeypatch.setattr(session, "_read_live_messages_strict", AsyncMock(return_value=[msg]))
    monkeypatch.setattr(session._archives, "list_refs", AsyncMock(return_value=[]))

    captured_queue_message = {}

    async def capture_phase1_marker(archive_uri, *, queue_message, **kwargs):
        captured_queue_message.update(queue_message)
        raise RuntimeError("stop after queue snapshot")

    monkeypatch.setattr(session, "_write_phase1_marker", capture_phase1_marker)
    monkeypatch.setattr(session, "_write_failed_marker", AsyncMock())

    with pytest.raises(RuntimeError, match="stop after queue snapshot"):
        await session.commit_async()

    assert captured_queue_message["event_search_tags"] == ["channel=app"]
    assert viking_fs._async_agfs.acquired == viking_fs._async_agfs.released == 1


@pytest.mark.asyncio
async def test_update_config_updates_policy_and_tags_in_one_locked_write():
    session_uri = "viking://user/default/sessions/session-1"
    persisted_meta = SessionMeta(
        session_id="session-1",
        message_count=41,
        pending_tokens=8200,
        last_message_at="2026-12-05T09:00:00+00:00",
        auto_commit_policy={"pending_token_threshold": 8000, "message_count_threshold": 40},
        event_search_tags=["channel=web"],
    )
    viking_fs = _MetaVikingFS(session_uri, persisted_meta)
    reported = []

    async def record_report(reg):
        lock = viking_fs._async_agfs
        reported.append(
            (reg.due_at_ms, reg.timeout_seconds, reg.mode, lock.acquired == lock.released)
        )

    session = Session(
        viking_fs=viking_fs,
        session_id="session-1",
        session_uri=session_uri,
        expiry_reporter=SessionExpiryAdapter(SimpleNamespace(report=record_report)),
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
    assert saved_meta.message_count == 41 and saved_meta.pending_tokens == 8200
    assert len(viking_fs.writes) == 1 and reported == []

    await session.update_config(auto_commit_policy={"idle_timeout_seconds": 1800})
    await session.update_config(auto_commit_policy=None, update_auto_commit_policy=True)
    await session.update_config(auto_commit_policy={"idle_timeout_seconds": 300})
    await session.update_config(event_search_tags=["channel=cli"])

    assert reported == [
        (1796463000000, 1800, ExpiryMode.IDLE_ONESHOT, True),
        (1796461500000, 300, ExpiryMode.IDLE_ONESHOT, True),
    ]
    assert viking_fs._async_agfs.acquired == viking_fs._async_agfs.released


@pytest.mark.asyncio
async def test_late_report_restores_latest_saved_deadline():
    uri = "viking://session/session-1"
    fs = _MetaVikingFS(
        uri,
        SessionMeta(
            session_id="session-1",
            message_count=1,
            last_message_at="2026-12-05T09:00:00+00:00",
            auto_commit_policy={"idle_timeout_seconds": 3600},
        ),
    )
    started, release = asyncio.Event(), asyncio.Event()
    deadlines = []

    async def report(reg):
        assert fs._async_agfs.acquired == fs._async_agfs.released
        if reg.timeout_seconds == 1800:
            started.set()
            await release.wait()
        deadlines.append(reg.due_at_ms)

    async def update(seconds):
        session = Session(
            viking_fs=fs,
            session_id="session-1",
            session_uri=uri,
            expiry_reporter=SessionExpiryAdapter(SimpleNamespace(report=report)),
        )
        await session.update_config(auto_commit_policy={"idle_timeout_seconds": seconds})

    older = asyncio.create_task(update(1800))
    try:
        await asyncio.wait_for(started.wait(), 5)
        await asyncio.wait_for(update(300), 5)
    finally:
        release.set()
        await older
    assert deadlines[-1] == 1796461500000
