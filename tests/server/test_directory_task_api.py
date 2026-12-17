# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

from types import SimpleNamespace
from unittest.mock import AsyncMock

import httpx
import pytest

from openviking.server.identity import ResolvedIdentity, Role
from openviking.server.routers import tasks
from openviking.service.filesystem.directory_expire.scopes import DirectoryTaskScope
from openviking.service.task.domain import TaskRecord
from tests.server.test_auth import ROOT_KEY, _build_auth_http_test_app


def _task_client(role: Role = Role.USER) -> httpx.AsyncClient:
    app = _build_auth_http_test_app(
        ResolvedIdentity(role, account_id="acme", user_id="alice", group_ids=()),
        root_api_key=ROOT_KEY,
    )
    app.include_router(tasks.router)
    return httpx.AsyncClient(
        transport=httpx.ASGITransport(app),
        base_url="http://test",
        headers={"X-API-Key": ROOT_KEY},
    )


@pytest.mark.asyncio
async def test_emit_directory_task_uses_the_task_family(monkeypatch):
    task = TaskRecord(
        task_id="task-emit",
        task_type="directory_expire",
        resource_id="directory_task",
        account_id="acme",
        user_id="alice",
    )
    emitted = AsyncMock(return_value=task)
    service = SimpleNamespace(directory_task=SimpleNamespace(emit=emitted))
    monkeypatch.setattr(tasks, "get_service", lambda: service)

    async with _task_client() as client:
        response = await client.post(
            "/api/v1/tasks/emit",
            json={
                "task_type": "directory_expire",
                "scope": "all",
                "older_than": "1d",
            },
        )

    assert response.status_code == 202
    data = response.json()
    assert data["result"]["task_id"] == "task-emit"
    emitted.assert_awaited_once()
    ctx = emitted.await_args.args[0]
    assert (ctx.account_id, ctx.user.user_id) == ("acme", "alice")
    assert emitted.await_args.kwargs == {
        "scope": DirectoryTaskScope.ALL,
        "older_than": "1d",
    }


@pytest.mark.asyncio
async def test_emit_directory_task_rejects_unknown_scope(monkeypatch):
    emitted = AsyncMock()
    monkeypatch.setattr(
        tasks,
        "get_service",
        lambda: SimpleNamespace(directory_task=SimpleNamespace(emit=emitted)),
    )

    async with _task_client() as client:
        response = await client.post(
            "/api/v1/tasks/emit",
            json={
                "task_type": "directory_expire",
                "scope": "public_ttl",
                "older_than": "1d",
            },
        )

    assert response.status_code == 422
    emitted.assert_not_awaited()
