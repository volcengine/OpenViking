# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

"""Regression tests for bot proxy endpoint auth enforcement."""

import asyncio
import json
from types import SimpleNamespace
from unittest.mock import AsyncMock

import httpx
import pytest
from fastapi import FastAPI, Request

import openviking.server.routers.bot as bot_router_module
import openviking.server.routers.compile as compile_router_module
import openviking.server.routers.tasks as tasks_router_module
import openviking.service.compile.service as compile_service_module
import openviking.service.external_task.service as external_task_service_module
from openviking.server.auth.plugins import DevAuthPlugin, TrustedAuthPlugin
from openviking.server.config import ServerConfig
from openviking.server.identity import AuthMode, RequestContext, Role
from openviking.service.compile.service import CompileService
from openviking.service.external_task.service import ExternalTaskService
from openviking.service.task.domain import TaskPatch
from openviking.service.task.store_file import FileTaskWorkStore
from openviking.service.task.tracker import TaskRecord, TaskStatus, TaskTracker
from openviking.storage.queuefs import QueueManager
from openviking.storage.queuefs.external_task_processor import ExternalTaskProcessor
from openviking_cli.session.user_id import UserIdentifier
from openviking_cli.utils.config.open_viking_config import CompileApiConfig
from tests.utils.mock_agfs import MockLocalAGFS


async def test_create_bot_proxy_client_disables_env_proxy():
    async with bot_router_module._create_bot_proxy_client() as client:
        assert isinstance(client, httpx.AsyncClient)
        assert client._trust_env is False


async def test_feedback_proxy_forwards_request(monkeypatch):
    forwarded = {}

    class FakeResponse:
        def __init__(self):
            self.status_code = 200
            self.text = '{"accepted": true}'

        def raise_for_status(self):
            return None

        def json(self):
            return {"accepted": True, "response_id": "resp-123"}

    class FakeClient:
        async def __aenter__(self):
            return self

        async def __aexit__(self, exc_type, exc, tb):
            return None

        async def post(self, url, json, headers, timeout):
            forwarded["url"] = url
            forwarded["json"] = json
            forwarded["headers"] = headers
            forwarded["timeout"] = timeout
            return FakeResponse()

    monkeypatch.setattr(bot_router_module, "BOT_API_URL", "http://127.0.0.1:18790")
    monkeypatch.setattr(bot_router_module, "BOT_API_KEY", "")
    bot_router_module.set_bot_api_key("gateway-secret")
    monkeypatch.setattr(bot_router_module, "_create_bot_proxy_client", lambda: FakeClient())

    app = FastAPI()
    app.state.config = SimpleNamespace(get_effective_auth_mode=lambda: AuthMode.DEV)
    app.state.auth_plugin = DevAuthPlugin()
    app.include_router(bot_router_module.router, prefix="/bot/v1")
    transport = httpx.ASGITransport(app=app)

    async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
        payload = {
            "session_id": "session-1",
            "response_id": "resp-123",
            "feedback_type": "thumb_up",
        }
        response = await client.post("/bot/v1/feedback", json=payload)
        assert response.status_code == 200
        assert response.json() == {"accepted": True, "response_id": "resp-123"}
        assert forwarded["url"] == "http://127.0.0.1:18790/bot/v1/feedback"
        assert forwarded["json"]["response_id"] == "resp-123"
        assert forwarded["headers"]["X-Gateway-Token"] == "gateway-secret"
        assert forwarded["timeout"] == 30.0

        bot_router_module.set_bot_api_key("")
        response = await client.post("/bot/v1/feedback", json=payload)
        assert response.status_code == 200
        assert "X-Gateway-Token" not in forwarded["headers"]


async def test_interrupt_proxy_forwards_session_interrupt(monkeypatch):
    forwarded = {}

    class FakeResponse:
        status_code = 200
        text = '{"interrupted": true}'

        def raise_for_status(self):
            return None

        def json(self):
            return {"interrupted": True}

    class FakeClient:
        async def __aenter__(self):
            return self

        async def __aexit__(self, exc_type, exc, tb):
            return None

        async def post(self, url, headers, timeout):
            forwarded["url"] = url
            forwarded["headers"] = headers
            forwarded["timeout"] = timeout
            return FakeResponse()

    monkeypatch.setattr(bot_router_module, "BOT_API_URL", "http://127.0.0.1:18790")
    monkeypatch.setattr(bot_router_module, "BOT_API_KEY", "gateway-secret")
    monkeypatch.setattr(bot_router_module, "_create_bot_proxy_client", lambda: FakeClient())

    app = FastAPI()
    app.state.config = SimpleNamespace(get_effective_auth_mode=lambda: AuthMode.DEV)
    app.state.auth_plugin = DevAuthPlugin()
    app.include_router(bot_router_module.router, prefix="/bot/v1")
    transport = httpx.ASGITransport(app=app)

    async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
        response = await client.post("/bot/v1/sessions/session%201/interrupt")

    assert response.status_code == 200
    assert response.json() == {"interrupted": True}
    assert forwarded["url"] == "http://127.0.0.1:18790/bot/v1/sessions/session%201/interrupt"
    assert forwarded["headers"]["X-Gateway-Token"] == "gateway-secret"
    assert forwarded["timeout"] == 30.0


async def test_steer_proxy_forwards_message_body(monkeypatch):
    forwarded = {}

    class FakeResponse:
        status_code = 200
        text = '{"accepted": true}'

        def raise_for_status(self):
            return None

        def json(self):
            return {"accepted": True}

    class FakeClient:
        async def __aenter__(self):
            return self

        async def __aexit__(self, exc_type, exc, tb):
            return None

        async def post(self, url, json, headers, timeout):
            forwarded["url"] = url
            forwarded["json"] = json
            forwarded["headers"] = headers
            forwarded["timeout"] = timeout
            return FakeResponse()

    monkeypatch.setattr(bot_router_module, "BOT_API_URL", "http://127.0.0.1:18790")
    monkeypatch.setattr(bot_router_module, "BOT_API_KEY", "gateway-secret")
    monkeypatch.setattr(bot_router_module, "_create_bot_proxy_client", lambda: FakeClient())

    app = FastAPI()
    app.state.config = ServerConfig(
        auth_mode="trusted",
        host="127.0.0.1",
        port=1944,
        root_api_key="active-user-key",
    )
    app.state.auth_plugin = TrustedAuthPlugin()
    app.include_router(bot_router_module.router, prefix="/bot/v1")
    transport = httpx.ASGITransport(app=app)

    async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
        response = await client.post(
            "/bot/v1/sessions/session%201/steer",
            headers={
                "X-API-Key": "active-user-key",
                "X-OpenViking-Account": "acct",
                "X-OpenViking-User": "alice",
            },
            json={"message": "follow up", "user_id": "ignored"},
        )

    assert response.status_code == 200
    assert response.json() == {"accepted": True}
    assert forwarded["url"] == "http://127.0.0.1:18790/bot/v1/sessions/session%201/steer"
    assert forwarded["json"]["message"] == "follow up"
    assert forwarded["json"]["openviking_connection"]["api_key"] == "active-user-key"
    assert forwarded["json"]["openviking_connection"]["user_id"] == "alice"
    assert forwarded["headers"]["X-Gateway-Token"] == "gateway-secret"
    assert forwarded["timeout"] == 30.0


async def test_chat_proxy_attaches_authenticated_openviking_connection(monkeypatch):
    forwarded = {}

    class FakeResponse:
        status_code = 200
        text = '{"session_id": "session-1", "message": "ok"}'

        def raise_for_status(self):
            return None

        def json(self):
            return {"session_id": "session-1", "message": "ok"}

    class FakeClient:
        async def __aenter__(self):
            return self

        async def __aexit__(self, exc_type, exc, tb):
            return None

        async def post(self, url, json, headers, timeout):
            forwarded["url"] = url
            forwarded["json"] = json
            forwarded["headers"] = headers
            forwarded["timeout"] = timeout
            return FakeResponse()

    monkeypatch.setattr(bot_router_module, "BOT_API_URL", "http://127.0.0.1:18790")
    monkeypatch.setattr(bot_router_module, "BOT_API_KEY", "gateway-secret")
    monkeypatch.setattr(bot_router_module, "_create_bot_proxy_client", lambda: FakeClient())

    app = FastAPI()
    app.state.config = ServerConfig(
        auth_mode="trusted", root_api_key="active-root-key", host="127.0.0.1", port=1944
    )
    app.state.auth_plugin = TrustedAuthPlugin()
    app.include_router(bot_router_module.router, prefix="/bot/v1")
    transport = httpx.ASGITransport(app=app)

    connection = {
        "api_key": "active-root-key",
        "account_id": "acct",
        "user_id": "alice",
        "agent_id": "web-playground",
        "role": "user",
        "api_key_type": "root",
        "server_url": "http://127.0.0.1:1944",
    }
    async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
        for actor in (" peer-a ", " "):
            response = await client.post(
                "/bot/v1/chat",
                headers={
                    "X-API-Key": "active-root-key",
                    "X-OpenViking-Account": "acct",
                    "X-OpenViking-User": "alice",
                    "X-OpenViking-Actor-Peer": actor,
                },
                json={"message": "hello", "user_id": "ignored-by-proxy-identity"},
            )

            assert response.status_code == 200
            assert forwarded["url"] == "http://127.0.0.1:18790/bot/v1/chat"
            expected = {**connection, "actor_peer_id": "peer-a"} if actor.strip() else connection
            assert forwarded["json"]["openviking_connection"] == expected
            assert forwarded["headers"]["X-Gateway-Token"] == "gateway-secret"
    assert forwarded["timeout"] == 300.0


@pytest.mark.parametrize("request_id", [None, "compile-request-123"])
async def test_compile_route_uses_ov_owned_task_and_rejects_legacy_routes(monkeypatch, request_id):
    calls = {}

    class FakeCompileService:
        async def create(self, body, *, connection, ctx):
            calls["request"] = body.model_dump(mode="json", by_alias=True)
            calls["connection"] = connection
            calls["owner"] = (ctx.account_id, ctx.user.user_id)
            return TaskRecord(
                task_id="cmp_1",
                task_type="compile",
                status=TaskStatus.PENDING,
                stage="queued",
                resource_id="viking://resources/source",
                account_id="acct",
                user_id="alice",
                meta={"request": {"to": "viking://resources/wiki"}},
            )

    service = SimpleNamespace(compile=FakeCompileService())
    monkeypatch.setattr(compile_router_module, "get_service", lambda: service)

    app = FastAPI()
    app.state.config = ServerConfig(
        auth_mode="trusted", root_api_key="active-root-key", host="127.0.0.1", port=1944
    )
    app.state.auth_plugin = TrustedAuthPlugin()
    app.include_router(compile_router_module.router)
    app.include_router(bot_router_module.router, prefix="/bot/v1")
    transport = httpx.ASGITransport(app=app)
    headers = {
        "X-API-Key": "active-root-key",
        "X-OpenViking-Account": "acct",
        "X-OpenViking-User": "alice",
    }
    async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
        memory = {"skill": "memory", "to": "viking://~/memories"}
        response = await client.post("/api/v1/compile", headers=headers, json=memory)
        assert response.status_code == 202 and {"deprecation", "link"}.isdisjoint(response.headers)
        created = await client.post(
            "/api/v1/compile",
            headers={**headers, **({"X-Request-ID": request_id} if request_id else {})},
            json={
                "from": ["viking://resources/source"],
                "to": "viking://resources/wiki",
                "skill": "viking://agent/skills/wiki",
                "instruction": "  Keep supporting evidence.  ",
            },
        )
        assert calls["request"]["instruction"] == "Keep supporting evidence."
        legacy_created = await client.post("/bot/v1/compile", headers=headers, json={})
        legacy_status = await client.get("/bot/v1/compile/cmp_1", headers=headers)
        legacy_cancel = await client.post(
            "/bot/v1/compile/cmp_1/cancel",
            headers=headers,
        )

    assert created.headers["deprecation"] == "@1794009600"
    guide = "https://docs.openviking.ai/en/api/23-agent-runtime#execute-compile"
    assert created.links["deprecation"]["url"] == guide
    assert created.status_code == 202
    assert created.json()["result"]["task_id"] == "cmp_1"
    assert legacy_created.status_code == 400
    assert "POST /api/v1/compile" in legacy_created.json()["detail"]
    assert "GET /api/v1/tasks/{task_id}" in legacy_created.json()["detail"]
    assert legacy_status.status_code == 400
    assert "GET /api/v1/tasks/{task_id}" in legacy_status.json()["detail"]
    assert legacy_cancel.status_code == 400
    assert "POST /api/v1/tasks/{task_id}/cancel" in legacy_cancel.json()["detail"]
    assert calls["connection"] == {
        "api_key": "active-root-key",
        "account_id": "acct",
        "user_id": "alice",
        **({"request_id": request_id} if request_id else {}),
    }
    assert calls["owner"] == ("acct", "alice")


_COMPILE_RUNTIME_ARGS = {
    "model_name": "model-1",
    "user_key": "model-user-key",
    "api_key": "compile-api-key",
    "options": {"temperature": 0.2, "tags": ["wiki", "source"]},
}


# Credentials and identity are serialized independently. The failure variants keep
# the full request so recovery must retain its private arguments.
@pytest.mark.parametrize(
    "finish,args,identity",
    [
        pytest.param("complete", None, {}, id="complete-None-identity0"),
        pytest.param(
            "complete",
            {},
            {"account_id": "acct", "user_id": "alice"},
            id="complete-args3-identity3",
        ),
        pytest.param(
            "complete",
            {"user_key": ""},
            {"account_id": "acct", "user_id": "alice"},
            id="complete-args5-identity5",
        ),
        pytest.param("complete", {"user_key": "model-user-key"}, {}, id="complete-args6-identity6"),
        pytest.param(
            "complete",
            _COMPILE_RUNTIME_ARGS,
            {"account_id": "acct", "user_id": "alice"},
            id="complete-args9-identity9",
        ),
    ]
    + [
        pytest.param(
            finish,
            _COMPILE_RUNTIME_ARGS,
            {"account_id": "acct", "user_id": "alice"},
            id=f"{finish}-args{index}-identity{index}",
        )
        for index, finish in enumerate(
            (
                "archive_failure",
                "cancel",
                "cancel_immediate",
                "poll_failure",
                "connect_timeout",
                "read_timeout",
                "restart",
                "restart_cancel",
                "conflict",
                "recovered_conflict",
            ),
            10,
        )
    ],
)
async def test_compile_api_client_session_protocol_retry_and_cancellation(
    monkeypatch, tmp_path, caplog, finish, args, identity
):
    """Runtime calls retain args, identity, and request ID through polling, cancellation, and recovery."""
    forwarded = []

    class FakeResponse:
        def __init__(self, body, status_code=202):
            self._body = body
            self.status_code = status_code
            self.is_success = status_code < 400

        def json(self):
            return self._body

    class FakeClient:
        def __init__(self, **kwargs):
            self.kwargs = kwargs

        async def __aenter__(self):
            return self

        async def __aexit__(self, exc_type, exc, tb):
            return None

        async def request(self, method, url, headers, json):
            forwarded.append({"method": method, "url": url, "body": json, "headers": headers})
            if url.endswith("/runtime/v1/tasks"):
                return FakeResponse({"session_id": "ma-session-1"})
            status = "cancelled" if url.endswith("/runtime/v1/tasks/cancel") else "running"
            return FakeResponse(
                {
                    "status": status,
                    "stage": f"compile: {status}",
                    "error": None,
                    "meta": {"token_usage": {"total_tokens": 12}},
                }
            )

    monkeypatch.setattr(compile_service_module.httpx, "AsyncClient", FakeClient)
    tasks = ExternalTaskService()
    service = CompileService(
        CompileApiConfig(
            base_url="https://compile.example.com",
        ),
        tasks,
        SimpleNamespace(ensure_compile_target=AsyncMock()),
    )
    tasks.register(service)
    request = compile_service_module.CompileRequest.model_validate(
        {
            "from": ["viking://resources/source"],
            "to": "viking://resources/wiki",
            "skill": "viking://agent/skills/wiki",
            "instruction": "Keep supporting evidence.",
            "args": args,
        }
    )
    monkeypatch.setattr(service, "_normalize_request", AsyncMock(return_value=request))
    store = FileTaskWorkStore(MockLocalAGFS(root_path=tmp_path))
    tracker = TaskTracker(store)
    monkeypatch.setattr(external_task_service_module, "get_task_tracker", lambda: tracker)
    monkeypatch.setattr(tasks_router_module, "get_task_tracker", lambda: tracker)
    monkeypatch.setattr(
        "openviking.storage.queuefs.get_queue_manager",
        lambda: SimpleNamespace(enqueue=AsyncMock()),
    )
    connection = {"api_key": "active-user-key", "request_id": "compile-request-123", **identity}
    owner = {"account_id": "acct", "user_id": "alice"}
    ctx = RequestContext(user=UserIdentifier("acct", "alice"), role=Role.USER)
    task = await service.create(
        request,
        connection=connection,
        ctx=ctx,
    )
    public_args = {
        key: value for key, value in (args or {}).items() if key not in {"user_key", "api_key"}
    }
    private_args = {
        key: value for key, value in (args or {}).items() if key in {"user_key", "api_key"}
    }
    private_payload = {"args": private_args} if private_args else {}
    assert task.to_dict()["meta"]["request"].get("args", {}) == public_args
    stored = await store.get_task(task.task_id, **owner)
    assert stored is not None
    assert stored.meta["request"].get("args", {}) == public_args

    tracker = TaskTracker(store)
    restored = await tracker.get(task.task_id, **owner)
    assert restored is not None
    listed = (await tracker.list_tasks(**owner))[0]
    assert restored.to_dict() == listed.to_dict() == task.to_dict()
    stored_auth = await tracker.get_task_auth(task.task_id, **owner)
    assert "active-user-key" not in json.dumps(stored_auth)
    auth = await tasks._task_auth(task.task_id, **owner)
    assert auth["external_request_private"] == private_payload
    assert auth["openviking_connection"] == {**connection, "role": "user", "group_ids": []}
    external_task_id = await service.submit(
        task.task_id,
        restored.meta["request"],
        auth["external_request_private"],
        auth["openviking_connection"],
    )
    status_snapshot = await service.get(
        external_task_id,
        auth["openviking_connection"],
        payload=restored.meta["request"],
        private_payload=auth["external_request_private"],
    )
    cancel_snapshot = await service.cancel(
        external_task_id,
        auth["openviking_connection"],
        payload=restored.meta["request"],
        private_payload=auth["external_request_private"],
    )

    assert external_task_id == "ma-session-1"
    assert [request["url"] for request in forwarded] == [
        "https://compile.example.com/runtime/v1/tasks",
        "https://compile.example.com/runtime/v1/tasks/status",
        "https://compile.example.com/runtime/v1/tasks/cancel",
    ]
    assert all(request["method"] == "POST" for request in forwarded)
    assert all(
        request["headers"]["X-Tt-Logid"] == connection["request_id"] for request in forwarded
    )
    assert "X-Gateway-Token" not in forwarded[0]["headers"]
    assert forwarded[0]["headers"]["Idempotency-Key"] == task.task_id
    assert forwarded[0]["headers"]["X-API-Key"] == "active-user-key"
    for request in forwarded:
        assert request["headers"].get("X-OpenViking-Account") == identity.get("account_id")
        assert request["headers"].get("X-OpenViking-User") == identity.get("user_id")
    assert forwarded[0]["body"] == {
        "task_type": "compile",
        "payload": {
            "from": ["viking://resources/source"],
            "to": "viking://resources/wiki",
            "skill": "viking://agent/skills/wiki",
            "instruction": "Keep supporting evidence.",
            **({"args": args} if args else {}),
        },
    }
    callback_body = {"session_id": "ma-session-1", **({"args": args} if args else {})}
    assert forwarded[1]["body"] == forwarded[2]["body"] == callback_body
    assert restored.meta["request"].get("args", {}) == public_args
    assert status_snapshot.meta == {"token_usage": {"total_tokens": 12}}
    assert cancel_snapshot.status == "cancelled"
    if not args:
        legacy_connection = {"api_key": "active-user-key"}
        await service.get(external_task_id, legacy_connection)
        await service.cancel(external_task_id, legacy_connection)
        assert forwarded[-1]["body"] == forwarded[-2]["body"] == callback_body
        assert all("X-Tt-Logid" not in call["headers"] for call in forwarded[-2:])
    await tracker.complete(task.task_id, {"output": "wiki"}, **owner)
    assert await tracker.get_task_auth(task.task_id, **owner) == {}

    # Exercise the real kernel, task store, Work index and final ACK lifecycle.
    import ragfs_python

    backend = ragfs_python.RAGFSBindingClient()
    queue_config = {"backend": "sqlite", "db_path": str(tmp_path / "queue.sqlite")}
    backend.mount("queuefs", "/queue", queue_config)
    manager = QueueManager(agfs=backend)
    queue = manager.get_queue(
        QueueManager.EXTERNAL_TASK,
        dequeue_handler=ExternalTaskProcessor(tasks),
        allow_create=True,
    )
    store = FileTaskWorkStore(MockLocalAGFS(root_path=tmp_path))
    tracker = TaskTracker(store)
    monkeypatch.setattr("openviking.service.task.tracker._instance", tracker)
    monkeypatch.setattr(external_task_service_module, "get_task_tracker", lambda: tracker)
    monkeypatch.setattr("openviking.storage.queuefs.get_queue_manager", lambda: manager)
    await manager.prepare_task_tracking(tracker)
    real_sleep = asyncio.sleep

    async def yield_to_workers(_delay):
        await real_sleep(0)

    monkeypatch.setattr(external_task_service_module.asyncio, "sleep", yield_to_workers)
    entered = asyncio.Event()
    cancel_entered = asyncio.Event()
    release = asyncio.Event()
    submitted = []
    archived = []
    polls = 0
    rejected_id = None
    rejected_submissions = []
    rejection_code = "OperationConflict" if "conflict" in finish else "INVALID_ARGUMENT"
    submit_timeout = {
        "connect_timeout": httpx.ConnectTimeout,
        "read_timeout": httpx.ReadTimeout,
    }.get(finish)

    async def runtime_request(_client, method, url, headers, json):
        nonlocal polls
        assert headers["X-Tt-Logid"] == connection["request_id"]
        if url.endswith("/runtime/v1/tasks"):
            assert json["payload"].get("args") == (args or None)
            task_id = headers["Idempotency-Key"]
            if task_id == rejected_id:
                rejected_submissions.append(task_id)
                if submit_timeout is not None:
                    assert len(rejected_submissions) <= 3
                    raise submit_timeout("")
                return FakeResponse(
                    {"error": {"code": rejection_code, "message": "submission rejected"}},
                    status_code=409 if "conflict" in finish else 422,
                )
            submitted.append(task_id)
            return FakeResponse({"session_id": task_id})
        task_id = json["session_id"]
        assert not (submit_timeout is not None and task_id == rejected_id)
        assert json == {"session_id": task_id, **({"args": args} if args else {})}
        if url.endswith("/runtime/v1/tasks/archive"):
            archived.append(task_id)
            return FakeResponse({}, status_code=503 if finish == "archive_failure" else 200)
        if task_id != first.task_id:
            return FakeResponse({"status": "completed", "stage": "done", "result": {"ok": True}})
        if url.endswith("/cancel"):
            cancel_entered.set()
            await release.wait()
            if finish == "cancel_immediate":
                return FakeResponse({"status": "cancelled", "stage": "cancelled"})
            return FakeResponse({"status": "cancelling", "stage": "cancelling"})
        if cancel_entered.is_set():
            return FakeResponse({"status": "cancelled", "stage": "cancelled"})
        polls += 1
        if polls == 1:
            # Runtime queueing is already submitted work, unlike OV queueing.
            return FakeResponse({"status": "pending", "stage": "queued"})
        entered.set()
        await release.wait()
        if finish == "poll_failure":
            return FakeResponse({"detail": "status unavailable"}, status_code=503)
        return FakeResponse({"status": "completed", "stage": "done", "result": {"ok": True}})

    monkeypatch.setattr(FakeClient, "request", runtime_request)

    async def create(user="alice", target="viking://resources/wiki", account="acct"):
        return await tasks.create(
            "compile",
            resource_id="viking://resources/source",
            payload={**restored.meta["request"], "to": target},
            private_payload=private_payload,
            connection=connection,
            ctx=RequestContext(user=UserIdentifier(account, user), role=Role.USER),
        )

    async def state(task):
        return await tracker.get(task.task_id, account_id=task.account_id, user_id=task.user_id)

    first = await create()
    waiting = await create(user="bob")
    independent = await create(target="viking://resources/other")
    cancelled = await create()
    other_account = await create(account="other-account")
    worker = asyncio.create_task(queue.dequeue())
    await asyncio.wait_for(entered.wait(), timeout=5)
    assert not archived
    queried = await tasks_router_module.get_task(
        first.task_id,
        request=Request({"type": "http"}),
        include_events=False,
        _ctx=ctx,
    )
    queried_task = dict(queried.result)
    current_task = (await state(first)).to_dict()
    assert queried_task.pop("processing_seconds") >= 0
    assert current_task.pop("processing_seconds") >= 0
    assert queried_task == current_task
    assert queried.result["meta"]["request"].get("args", {}) == public_args

    await queue.dequeue()  # Kernel skips the blocked target and admits independent work.
    assert (await state(waiting)).status == TaskStatus.PENDING
    assert waiting.task_id not in submitted
    assert await tracker.has_work(
        waiting.task_id,
        account_id=waiting.account_id,
        user_id=waiting.user_id,
    )
    assert (await state(independent)).status == TaskStatus.COMPLETED
    await tracker.cancel(cancelled.task_id, account_id="acct", user_id="alice")
    await queue.dequeue()
    assert (await state(cancelled)).status == TaskStatus.CANCELLED
    assert cancelled.task_id not in submitted
    assert (await state(other_account)).status == TaskStatus.COMPLETED
    assert await queue.dequeue_raw() is None

    if finish in {"cancel", "cancel_immediate"}:
        await tracker.cancel(first.task_id, account_id="acct", user_id="alice")
        await asyncio.wait_for(cancel_entered.wait(), timeout=5)
        assert (await state(first)).status == TaskStatus.CANCELLING
    elif finish in {"restart", "restart_cancel"}:
        worker.cancel()  # Process stops without requesting cancellation of the OV task.
        with pytest.raises(asyncio.CancelledError):
            await worker
        tracker = TaskTracker(store)
        monkeypatch.setattr("openviking.service.task.tracker._instance", tracker)
        tasks = ExternalTaskService()
        tasks.register(CompileService(service._config, tasks, SimpleNamespace()))
        queue.set_dequeue_handler(ExternalTaskProcessor(tasks))
        backend.unmount("/queue")
        backend.mount("queuefs", "/queue", queue_config)
        await manager.prepare_task_tracking(tracker)
        recovered = await queue.dequeue_raw()
        assert json.loads(recovered["data"])["task_id"] == first.task_id
        worker = asyncio.create_task(queue.process_dequeued(recovered))

    assert await queue.dequeue_raw() is None
    assert waiting.task_id not in submitted
    assert (await state(waiting)).status == TaskStatus.PENDING
    if finish == "restart_cancel":
        await tracker.cancel(first.task_id, account_id="acct", user_id="alice")
    release.set()
    await asyncio.wait_for(worker, timeout=5)
    if finish in {"restart", "restart_cancel"}:
        await queue.ack(recovered["id"], recovered)
    expected = {
        "cancel": TaskStatus.CANCELLED,
        "cancel_immediate": TaskStatus.CANCELLED,
        "restart_cancel": TaskStatus.CANCELLED,
        "poll_failure": TaskStatus.FAILED,
    }.get(finish, TaskStatus.COMPLETED)
    assert (await state(first)).status == expected
    assert first.task_id in archived
    assert cancelled.task_id not in archived
    if expected == TaskStatus.CANCELLED:
        # Recovery may replay a cancellation whose final ACK was lost.
        await tasks.cancel_recovered(first.task_id, "acct", "alice")
    if expected == TaskStatus.FAILED:
        assert "UNAVAILABLE" in (await state(first)).error
        assert cancel_entered.is_set()
    await queue.dequeue()
    assert (await state(waiting)).status == TaskStatus.COMPLETED
    await queue.dequeue()
    assert (await state(cancelled)).status == TaskStatus.CANCELLED
    assert submitted.count(first.task_id) == 1
    assert not await queue.snapshot()

    # Submission failure also releases the target for the next task.
    rejected = await create()
    rejected_id = rejected.task_id
    if finish == "recovered_conflict":
        await tracker.start(rejected_id, stage="submitting", **owner)
        await tracker.patch_task(
            rejected_id,
            TaskPatch(
                auth={"external_cleanup_failure": {"code": rejection_code, "message": "conflict"}}
            ),
            **owner,
        )
        tracker = TaskTracker(store)
    await queue.dequeue()
    failed = await state(rejected)
    assert failed.status == TaskStatus.FAILED
    assert failed.error.startswith(("UNAVAILABLE" if submit_timeout else rejection_code) + ":")
    assert "cleanup_error" not in failed.meta
    expected_submissions = 0 if finish == "recovered_conflict" else 1
    assert len(rejected_submissions) == (3 if submit_timeout else expected_submissions)
    assert not await queue.snapshot()
    after_rejection = await create()
    await queue.dequeue()
    assert (await state(after_rejection)).status == TaskStatus.COMPLETED
    for secret in private_args.values():
        if secret:
            assert secret not in caplog.text
    backend.close()


async def test_chat_proxy_strips_client_openviking_connection_in_dev_mode(monkeypatch):
    """Dev/no-API-key proxy must not forward a browser-supplied connection.

    The Bot gateway trusts loopback openviking_connection from this proxy, so
    leaving a client-claimed identity intact would let Studio forge account/user
    /actor_peer on the --with-bot path (#4650 trust-model follow-up).
    """
    forwarded = {}

    class FakeResponse:
        status_code = 200
        text = '{"session_id": "session-1", "message": "ok"}'

        def raise_for_status(self):
            return None

        def json(self):
            return {"session_id": "session-1", "message": "ok"}

    class FakeClient:
        async def __aenter__(self):
            return self

        async def __aexit__(self, exc_type, exc, tb):
            return None

        async def post(self, url, json, headers, timeout):
            forwarded["json"] = json
            return FakeResponse()

    monkeypatch.setattr(bot_router_module, "BOT_API_URL", "http://127.0.0.1:18790")
    monkeypatch.setattr(bot_router_module, "BOT_API_KEY", "")
    monkeypatch.setattr(bot_router_module, "_create_bot_proxy_client", lambda: FakeClient())

    app = FastAPI()
    app.state.config = SimpleNamespace(get_effective_auth_mode=lambda: AuthMode.DEV)
    app.state.auth_plugin = DevAuthPlugin()
    app.include_router(bot_router_module.router, prefix="/bot/v1")
    transport = httpx.ASGITransport(app=app)

    async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
        response = await client.post(
            "/bot/v1/chat",
            json={
                "message": "hello",
                "openviking_connection": {
                    "account_id": "forged-acct",
                    "user_id": "forged-user",
                    "actor_peer_id": "forged-peer",
                    "agent_id": "forged-agent",
                    "role": "root",
                    "api_key_type": "root",
                    "server_url": "http://evil.example",
                },
            },
        )

    assert response.status_code == 200
    assert "openviking_connection" not in forwarded["json"]
    assert forwarded["json"].get("user_id") == "default"


async def test_chat_stream_proxy_preserves_sse_event_boundaries(monkeypatch):
    payload = (
        'data: {"event":"reasoning_delta","data":"thinking"}\n\n'
        'data: {"event":"response","data":{"content":"done"}}\n\n'
    )

    class FakeResponse:
        async def __aenter__(self):
            return self

        async def __aexit__(self, exc_type, exc, tb):
            return None

        def raise_for_status(self):
            return None

        async def aiter_text(self):
            yield payload[:30]
            yield payload[30:]

    class FakeClient:
        async def __aenter__(self):
            return self

        async def __aexit__(self, exc_type, exc, tb):
            return None

        def stream(self, *args, **kwargs):
            return FakeResponse()

    monkeypatch.setattr(bot_router_module, "BOT_API_URL", "http://127.0.0.1:18790")
    monkeypatch.setattr(bot_router_module, "_create_bot_proxy_client", lambda: FakeClient())

    app = FastAPI()
    app.state.config = SimpleNamespace(get_effective_auth_mode=lambda: AuthMode.DEV)
    app.state.auth_plugin = DevAuthPlugin()
    app.include_router(bot_router_module.router, prefix="/bot/v1")

    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app),
        base_url="http://testserver",
    ) as client:
        response = await client.post(
            "/bot/v1/chat/stream",
            json={"message": "hello"},
        )

    assert response.status_code == 200
    assert response.text == payload
