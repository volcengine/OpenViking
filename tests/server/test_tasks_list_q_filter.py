# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

from __future__ import annotations

from types import SimpleNamespace

from openviking.server.routers.tasks import list_tasks


class _RecordingTracker:
    def __init__(self) -> None:
        self.calls: list[dict[str, object]] = []

    async def list_tasks(self, **kwargs: object) -> list[object]:
        self.calls.append(kwargs)
        return []


def _ctx(role: str) -> SimpleNamespace:
    return SimpleNamespace(
        account_id="acct-1",
        user=SimpleNamespace(user_id="user-1"),
        role=role,
    )


async def test_list_tasks_forwards_q_without_cursor_pagination(monkeypatch):
    tracker = _RecordingTracker()
    monkeypatch.setattr("openviking.server.routers.tasks.get_task_tracker", lambda: tracker)

    await list_tasks(
        task_type=None,
        status=None,
        resource_id=None,
        include_internal=False,
        limit=50,
        pagination=None,
        cursor=None,
        q="foo",
        _ctx=_ctx("user"),
    )

    assert len(tracker.calls) == 1
    assert tracker.calls[0]["q"] == "foo"


async def test_list_tasks_root_forwards_q_without_cursor_pagination(monkeypatch):
    tracker = _RecordingTracker()
    monkeypatch.setattr("openviking.server.routers.tasks.get_task_tracker", lambda: tracker)

    await list_tasks(
        task_type=None,
        status=None,
        resource_id=None,
        include_internal=False,
        limit=50,
        pagination=None,
        cursor=None,
        q="foo",
        _ctx=_ctx("root"),
    )

    assert len(tracker.calls) == 2
    assert all(call["q"] == "foo" for call in tracker.calls)
