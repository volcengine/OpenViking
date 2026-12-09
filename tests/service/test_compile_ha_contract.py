# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Compile Runtime identity, restart and shutdown contracts."""

from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import httpx
import pytest
from fastapi import FastAPI

from openviking.server.auth import get_request_context
from openviking.server.auth.plugins import TrustedAuthPlugin
from openviking.server.bootstrap import BotProcess, _stop_vikingbot_gateway
from openviking.server.config import ServerConfig
from openviking.server.identity import RequestContext, Role
from openviking.server.routers import bot, bot_runtime
from openviking.service.compile_service import CompileService, CompileSessionStatus
from openviking.service.compile_targets import CompileLifecycle
from openviking.service.shutdown_budget import managed_bot_shutdown_budget
from openviking.service.task_execution import StaleTaskExecution, WorkExecution, bind_work_execution
from openviking.service.task_tracker import TaskTracker
from openviking_cli.session.user_id import UserIdentifier
from openviking_cli.utils.config.open_viking_config import CompileApiConfig


@pytest.mark.parametrize(
    "http,drain,expected", [(None, 5, 355), (300, 30, 380), (0, 0, 50), (60, 100, 210)]
)
def test_parent_budget_covers_sequential_child_stages(http, drain, expected):
    budget = managed_bot_shutdown_budget(
        {
            "server": {"timeout_graceful_shutdown": http},
            "queue_workers": {"drain_timeout_seconds": drain},
        }
    )
    assert budget.parent_seconds == expected
    process = Mock()
    _stop_vikingbot_gateway(BotProcess(process, shutdown_timeout_seconds=budget.parent_seconds))
    process.wait.assert_called_once_with(timeout=expected)
    process.kill.assert_not_called()


@pytest.mark.parametrize("managed", [False, True])
def test_bot_loader_uses_same_budget_only_when_managed(tmp_path, monkeypatch, managed):
    import json

    from vikingbot.config import loader

    path = tmp_path / "ov.conf"
    path.write_text(
        json.dumps(
            {
                "server": {"timeout_graceful_shutdown": 71},
                "queue_workers": {"drain_timeout_seconds": 19},
                "storage": {"workspace": str(tmp_path)},
            }
        )
    )
    monkeypatch.setattr(loader, "CONFIG_PATH", path)
    monkeypatch.setenv("VIKINGBOT_WITH_OPENVIKING_SERVER", "1" if managed else "0")
    config = loader.load_config()
    assert config._managed_http_timeout == (71 if managed else None)
    assert config._compile_drain_seconds == (19 if managed else 5)
    assert "_managed_http_timeout" not in config.model_dump()


@pytest.mark.parametrize(
    "code,resume",
    [("BOT_RESTARTED", True), ("BUSINESS_FAILURE", False), ("RECOVERY_EXHAUSTED", False)],
)
async def test_compile_poll_resumes_only_interruption_with_same_id(code, resume):
    provider = CompileService(CompileApiConfig(), Mock(), Mock())
    client = SimpleNamespace(
        get=AsyncMock(
            return_value=CompileSessionStatus(
                session_id="cmp_same",
                status="failed",
                stage="agent",
                error={"code": code, "message": "test"},
            )
        )
    )
    provider._client = lambda: client
    provider.submit = AsyncMock(return_value="cmp_same")
    payload = {
        "from": ["viking://resources/frozen"],
        "to": "viking://resources/output",
        "skill": "viking://agent/skills/wiki",
    }
    result = await provider.get("cmp_same", {"account_id": "account"}, payload=payload)
    if resume:
        provider.submit.assert_awaited_once_with("cmp_same", payload, {}, {"account_id": "account"})
        assert result.status == "running"
    else:
        provider.submit.assert_not_awaited()
        assert result.status == "failed"


async def test_compile_output_lock_rejects_old_execution_before_side_effect(monkeypatch):
    from openviking.service import task_tracker

    old = WorkExecution("task", "work", "account", "user", 1, "old")
    current = SimpleNamespace(
        task_id="task",
        work_id="work",
        account_id="account",
        user_id="user",
        delivery_generation=2,
        delivery_token="new",
    )
    tracker = TaskTracker(Mock())
    tracker._store.get_work = AsyncMock(return_value=current)
    monkeypatch.setattr(task_tracker, "get_task_tracker", lambda: tracker)
    fs = Mock()
    fs._async_agfs.pathlock_acquire_tree = AsyncMock(return_value="lease")
    fs._async_agfs.pathlock_release = AsyncMock()
    lifecycle = CompileLifecycle(Mock(), fs)
    side_effect = Mock()
    with bind_work_execution(old):
        with pytest.raises(StaleTaskExecution):
            async with lifecycle._locked_output("viking://resources/output", Mock()):
                side_effect()
    side_effect.assert_not_called()
    fs._async_agfs.pathlock_release.assert_awaited_once_with("lease")


@pytest.mark.parametrize("action", ["", "/status", "/cancel", "/archive"])
async def test_stable_api_runtime_forwards_authenticated_identity(monkeypatch, action):
    forwarded = {}

    class Client:
        async def __aenter__(self):
            return self

        async def __aexit__(self, *args):
            return None

        async def post(self, url, **kwargs):
            forwarded.update(url=url, **kwargs)
            return httpx.Response(202, json={"session_id": "cmp_same"})

    ctx = RequestContext(
        user=UserIdentifier(account_id="account", user_id="user"),
        role=Role.ROOT,
    )
    app = FastAPI()
    app.state.config = ServerConfig(auth_mode="trusted")
    app.state.auth_plugin = TrustedAuthPlugin()
    app.dependency_overrides[get_request_context] = lambda: ctx
    app.include_router(bot_runtime.router)
    monkeypatch.setattr(bot, "BOT_API_URL", "http://local-bot")
    monkeypatch.setattr(bot, "BOT_API_KEY", "test-gateway-token")
    monkeypatch.setattr(bot, "_create_bot_proxy_client", lambda: Client())
    body = (
        {"session_id": "cmp_same"}
        if action
        else {
            "task_type": "compile",
            "payload": {"openviking_connection": {"account_id": "forged"}},
        }
    )
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://api"
    ) as client:
        response = await client.post(
            "/runtime/v1/tasks" + action,
            json=body,
            headers={"X-API-Key": "test-api-key", "Idempotency-Key": "cmp_same"},
        )
    assert response.status_code == 202
    assert forwarded["url"] == "http://local-bot/runtime/v1/tasks" + action
    assert forwarded["headers"]["X-OpenViking-Account"] == "account"
    assert forwarded["headers"]["X-OpenViking-User"] == "user"
    assert forwarded["headers"]["Idempotency-Key"] == "cmp_same"
    if not action:
        assert forwarded["json"]["payload"]["openviking_connection"]["account_id"] == "account"
