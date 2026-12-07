"""Studio task pagination and submission retry contracts."""

import asyncio
import json
import time
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from openviking.server.identity import RequestContext, Role
from openviking.service.external_task_service import ExternalTaskService
from openviking.service.task_domain import TaskPatch
from openviking.service.task_pagination import decode_cursor, encode_cursor, page_scope
from openviking.service.task_store import PersistentTaskStore
from openviking.service.task_tracker import TaskStatus, TaskTracker
from openviking_cli.exceptions import ConflictError, InvalidArgumentError
from openviking_cli.session.user_id import UserIdentifier
from tests.test_task_tracker import _FakeAgfs
from tests.utils.mock_agfs import MockLocalAGFS


@pytest.mark.parametrize(
    "skill,valid",
    [
        ("viking://system/compile/example-skills/llm-wiki/SKILL.md", True),
        ("viking://system/compile/example-skills", False),
        ("viking://system/compile/example-skills/llm-wiki/references", False),
        ("viking://system/memory/memory_templates/builtin", False),
    ],
)
def test_compile_builtin_skill_uri(skill, valid):
    """Compile accepts system Skill roots and rejects other system directories."""
    from openviking.service.compile_service import CompileRequest, CompileService
    from openviking_cli.utils.config.open_viking_config import CompileApiConfig

    service = CompileService(CompileApiConfig(), ExternalTaskService(), SimpleNamespace())
    ctx = RequestContext(user=UserIdentifier("acme", "alice"), role=Role.USER)
    request = CompileRequest.model_validate(
        {"from": ["viking://resources/source"], "to": "viking://resources/wiki", "skill": skill}
    )
    if valid:
        assert service._normalize_request_uris(request, ctx).skill == skill.removesuffix(
            "/SKILL.md"
        )
    else:
        with pytest.raises(InvalidArgumentError, match="skill must resolve"):
            service._normalize_request_uris(request, ctx)


@pytest.mark.parametrize(
    "target",
    [
        "viking://system",
        "viking://system/compile",
        "viking://system/compile/example-skills",
        "viking://system/resources/wiki",
    ],
)
def test_compile_rejects_system_target(target):
    from openviking.service.compile_service import CompileService

    CompileService._validate_target("viking://user/alice/skills")
    CompileService._validate_target("viking://agent/skills")

    with pytest.raises(InvalidArgumentError, match="system namespace"):
        CompileService._validate_target(target)


@pytest.mark.parametrize(
    "source",
    [
        "viking://system/compile/example-skills/llm-wiki",
        "viking://system/memory/memory_templates/custom/qa/input",
    ],
)
def test_compile_rejects_system_source(source):
    from openviking.service.compile_service import CompileRequest, CompileService
    from openviking_cli.utils.config.open_viking_config import CompileApiConfig

    service = CompileService(CompileApiConfig(), ExternalTaskService(), SimpleNamespace())
    ctx = RequestContext(user=UserIdentifier("acme", "alice"), role=Role.ADMIN)
    request = CompileRequest.model_validate(
        {
            "from": [source],
            "to": "viking://resources/wiki",
            "skill": "viking://system/compile/example-skills/llm-wiki",
        }
    )

    with pytest.raises(InvalidArgumentError, match="Compile source.*system namespace"):
        service._normalize_request_uris(request, ctx)


@pytest.mark.asyncio
async def test_compile_api_rejects_system_target_without_creating_task(service, app, client):
    from openviking.server.auth import get_request_context
    from openviking.service.task_tracker import get_task_tracker

    ctx = RequestContext(user=service.user, role=Role.USER, api_key="test-compile-key")
    app.dependency_overrides[get_request_context] = lambda: ctx
    owner = {"account_id": ctx.account_id, "user_id": ctx.user.user_id}
    tracker = get_task_tracker()
    before = {
        task.task_id for task in await tracker.list_tasks(task_type="compile", limit=None, **owner)
    }

    response = await client.post(
        "/api/v1/compile",
        json={
            "from": ["viking://resources/source"],
            "to": "viking://system/compile-output",
            "skill": "viking://system/compile/example-skills/llm-wiki",
        },
    )

    assert response.status_code == 400, response.text
    assert "system namespace" in response.text
    after = {
        task.task_id for task in await tracker.list_tasks(task_type="compile", limit=None, **owner)
    }
    assert after == before


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "source",
    [
        "viking://system/compile/example-skills/llm-wiki",
        "viking://system/memory/memory_templates/custom/qa/input",
    ],
)
async def test_compile_api_rejects_system_source_without_creating_task(
    source, service, app, client
):
    from openviking.server.auth import get_request_context
    from openviking.service.task_tracker import get_task_tracker

    ctx = RequestContext(user=service.user, role=Role.ADMIN, api_key="test-compile-key")
    app.dependency_overrides[get_request_context] = lambda: ctx
    owner = {"account_id": ctx.account_id, "user_id": ctx.user.user_id}
    tracker = get_task_tracker()
    before = {
        task.task_id for task in await tracker.list_tasks(task_type="compile", limit=None, **owner)
    }

    response = await client.post(
        "/api/v1/compile",
        json={
            "from": [source],
            "to": "viking://resources/wiki",
            "skill": "viking://system/compile/example-skills/llm-wiki",
        },
    )

    assert response.status_code == 400, response.text
    assert "Compile source must not be in the system namespace" in response.text
    after = {
        task.task_id for task in await tracker.list_tasks(task_type="compile", limit=None, **owner)
    }
    assert after == before


@pytest.mark.asyncio
async def test_page_reads_past_200_and_isolates_owner():
    agfs = _FakeAgfs()
    store = PersistentTaskStore(agfs)
    tracker = TaskTracker(store)
    owner = {"account_id": "acme", "user_id": "alice"}
    for index in range(205):
        await tracker.create(
            "compile",
            task_id=f"cmp_{index:03}",
            meta={"request": {"to": "viking://resources/wiki"}},
            **owner,
        )
    await tracker.create("compile", task_id="foreign", account_id="acme", user_id="bob")
    # Empty cache: pagination must read durable records without repopulating all tasks.
    store = PersistentTaskStore(agfs)
    tracker = TaskTracker(store)
    filters = {
        "task_type": "compile",
        "status": None,
        "resource_id": None,
        "include_internal": False,
        "q": "wiki",
    }
    seen = []
    before = None
    while True:
        page = await tracker.list_tasks(**owner, limit=30, before=before, **filters)
        if not page:
            break
        seen.extend(task.task_id for task in page)
        before = (page[-1].created_at, page[-1].task_id)
    assert len(seen) == len(set(seen)) == 205
    assert seen[0] == "cmp_204"
    assert "foreign" not in seen


def test_cursor_is_bound_to_identity_and_filters():
    scope = page_scope(account="a", user="u", status="running")
    cursor = encode_cursor({"created_at": 123.4, "task_id": "cmp_a"}, scope)
    assert decode_cursor(cursor, scope) == (123.4, "cmp_a")
    with pytest.raises(InvalidArgumentError):
        decode_cursor(cursor, page_scope(account="a", user="other", status="running"))
    with pytest.raises(InvalidArgumentError):
        decode_cursor("broken", scope)


@pytest.mark.asyncio
async def test_concurrent_submission_retry_and_restart(monkeypatch):
    import ragfs_python

    import openviking.service.external_task_service as module
    from openviking.service.external_task_service import ExternalTaskSnapshot
    from openviking.storage.queuefs.queue_manager import QueueManager

    agfs = _FakeAgfs()
    store = PersistentTaskStore(agfs)
    tracker = TaskTracker(store)
    monkeypatch.setattr(module, "get_task_tracker", lambda: tracker)
    monkeypatch.setattr("openviking.service.task_tracker.get_task_tracker", lambda: tracker)
    transport = ragfs_python.RAGFSBindingClient()
    transport.mount("queuefs", "/queue", {"backend": "memory"})
    manager = QueueManager(transport)
    manager.get_queue(manager.EXTERNAL_TASK, allow_create=True)
    monkeypatch.setattr(module, "get_queue_manager", lambda: manager)
    provider = SimpleNamespace(
        task_type="compile",
        task_id_prefix="cmp_",
        serialization_key=lambda payload: payload["to"],
        poll_interval_seconds=0.001,
        poll_max_attempts=1,
        submit=AsyncMock(return_value="external-task"),
        get=AsyncMock(return_value=ExternalTaskSnapshot(status="completed", result={"done": True})),
    )
    service = ExternalTaskService()
    service.register(provider)
    ctx = RequestContext(user=UserIdentifier("acme", "alice"), role=Role.USER)
    params = {
        "resource_id": None,
        "payload": {"from": ["viking://resources/a"], "to": "viking://resources/b"},
        "connection": {},
        "ctx": ctx,
        "idempotency_key": "test-submission-123",
    }
    try:
        results = await asyncio.gather(*(service.create("compile", **params) for _ in range(5)))
        assert len({t.task_id for t in results}) == 1
        tracker = TaskTracker(PersistentTaskStore(agfs))
        again = await service.create("compile", **params)
        assert again.task_id == results[0].task_id
        with pytest.raises(ConflictError):
            await service.create("compile", **{**params, "payload": {"to": "different"}})
        other = RequestContext(user=UserIdentifier("acme", "bob"), role=Role.USER)
        waiting = await service.create("compile", **{**params, "ctx": other})
        assert waiting.task_id != again.task_id

        owner = {"account_id": ctx.account_id, "user_id": ctx.user.user_id}
        await tracker.start(again.task_id, stage="polling", **owner)
        await tracker.patch_task(
            again.task_id,
            TaskPatch(auth={"external_task_id": "submitted"}),
            **owner,
        )
        tracker = TaskTracker(PersistentTaskStore(agfs))
        service = ExternalTaskService()
        service.register(provider)
        await manager.prepare_task_tracking(tracker)
        recovered = await manager.get_queued_tasks(tracker, manager.EXTERNAL_TASK)
        assert {task.task_id for task in recovered} == {again.task_id, waiting.task_id}
        await service.restore_tasks(recovered)

        assert not await service.execute(waiting.task_id, other.account_id, other.user.user_id)
        provider.submit.assert_not_awaited()
        assert await service.execute(again.task_id, ctx.account_id, ctx.user.user_id)
        assert await service.execute(waiting.task_id, other.account_id, other.user.user_id)
        assert (await tracker.get(waiting.task_id, account_id="acme", user_id="bob")).result == {
            "done": True
        }
    finally:
        transport.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("builtin_skill", [False, True])
async def test_http_contract_preserves_legacy_list_and_retries(
    monkeypatch, builtin_skill, tmp_path
):
    import httpx
    from fastapi import FastAPI
    from fastapi.responses import JSONResponse

    import openviking.server.routers.compile as compile_router
    import openviking.server.routers.tasks as task_router
    import openviking.service.external_task_service as external
    import openviking.service.task_tracker as tracker_module
    from openviking.server.auth import get_request_context
    from openviking.service.compile_service import (
        CompileService,
        CompileSessionAccepted,
        CompileSessionStatus,
    )
    from openviking.storage.viking_fs import VikingFS
    from openviking_cli.exceptions import OpenVikingError
    from openviking_cli.utils.config.open_viking_config import CompileApiConfig
    from tests.utils.mock_agfs import MockLocalAGFS

    agfs = _FakeAgfs()
    store = PersistentTaskStore(agfs)
    tracker = TaskTracker(store)
    monkeypatch.setattr(external, "get_task_tracker", lambda: tracker)
    monkeypatch.setattr(task_router, "get_task_tracker", lambda: tracker)
    monkeypatch.setattr(tracker_module, "get_task_tracker", lambda: tracker)
    monkeypatch.setattr(external, "get_queue_manager", lambda: SimpleNamespace(enqueue=AsyncMock()))
    tasks = ExternalTaskService()
    fs = SimpleNamespace(
        stat=AsyncMock(
            side_effect=lambda uri, ctx: {"uri": uri, "isDir": not uri.endswith("SKILL.md")}
        ),
        ensure_write_access=AsyncMock(),
        _ensure_initialized=lambda: VikingFS(agfs=MockLocalAGFS(root_path=tmp_path)),
    )
    compile_service = CompileService(CompileApiConfig(), tasks, fs)
    compile_service.configure_local_backend("http://localhost:1", "")
    tasks.register(compile_service)
    monkeypatch.setattr(
        compile_router, "get_service", lambda: SimpleNamespace(compile=compile_service)
    )
    ctx = RequestContext(user=UserIdentifier("acme", "alice"), role=Role.USER)
    app = FastAPI()
    app.include_router(compile_router.router)
    app.include_router(task_router.router)
    app.dependency_overrides[get_request_context] = lambda: ctx

    @app.exception_handler(OpenVikingError)
    async def on_error(request, error):
        return JSONResponse(
            status_code=409 if error.code == "CONFLICT" else 400, content={"error": error.code}
        )

    payload = {
        "from": ["viking://resources/source"],
        "to": "viking://resources/wiki",
        "skill": (
            "viking://system/compile/example-skills/llm-wiki"
            if builtin_skill
            else "viking://agent/skills/wiki"
        ),
        "args": {"api_key": "synthetic-private-key", "mode": "summary"},
    }
    headers = {"Idempotency-Key": "http-retry-key-123", "X-Request-ID": "original-request-id"}
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://test"
    ) as client:
        empty_page = await client.get(
            "/api/v1/tasks", params={"pagination": "cursor", "task_type": "compile", "limit": 30}
        )
        assert empty_page.status_code == 200, empty_page.text
        assert empty_page.json()["result"] == {
            "items": [],
            "has_more": False,
            "next_cursor": None,
        }
        first = await client.post("/api/v1/compile", json=payload, headers=headers)
        assert first.status_code == 202, first.text
        second = await client.post(
            "/api/v1/compile",
            json=payload,
            headers={**headers, "X-Request-ID": "retry-request-id"},
        )
        task_id = first.json()["result"]["task_id"]
        assert second.json()["result"]["task_id"] == task_id
        auth = await tracker.get_task_auth(task_id, account_id="acme", user_id="alice")
        assert auth["openviking_connection"]["request_id"] == "original-request-id"
        recovery = await client.get("/api/v1/compile/submissions/http-retry-key-123")
        assert recovery.json()["result"]["task_id"] == task_id
        assert isinstance((await client.get("/api/v1/tasks")).json()["result"], list)
        paged = await client.get(
            "/api/v1/tasks", params={"pagination": "cursor", "task_type": "compile"}
        )
        assert paged.json()["result"]["items"][0]["task_id"] == task_id
        assert (await client.get("/api/v1/tasks", params={"limit": 0})).status_code == 422
        conflict = await client.post(
            "/api/v1/compile", json={**payload, "instruction": "changed"}, headers=headers
        )
        assert conflict.status_code == 409
        stopped = await client.post(f"/api/v1/tasks/{task_id}/cancel")
        assert stopped.status_code == 200
        assert stopped.json()["result"]["status"] in {"cancelled", "cancelling"}
        retry_after_cancel = await client.post("/api/v1/compile", json=payload, headers=headers)
        assert retry_after_cancel.json()["result"]["task_id"] == task_id
        assert "submission_hash" not in retry_after_cancel.json()["result"]["meta"]
        ctx = RequestContext(user=UserIdentifier("acme", "alice"), role=Role.ROOT)
        store = PersistentTaskStore(agfs)
        tracker = TaskTracker(store)
        root_page = await client.get(
            "/api/v1/tasks", params={"pagination": "cursor", "task_type": "compile"}
        )
        assert root_page.json()["result"]["items"][0]["task_id"] == task_id
        assert tracker.count() == 0
        detail = await client.get(f"/api/v1/tasks/{task_id}")
        assert detail.status_code == 200
        assert detail.json()["result"]["task_id"] == task_id

        # Ordinary Compile still reaches the Runtime and exposes its completed result.
        runtime = SimpleNamespace(
            create=AsyncMock(return_value=CompileSessionAccepted(session_id="runtime-task")),
            get=AsyncMock(
                return_value=CompileSessionStatus(
                    status="completed", stage="completed", result={"files_written": 1}
                )
            ),
        )
        monkeypatch.setattr(compile_service, "_client", lambda: runtime)
        accepted = await client.post(
            "/api/v1/compile", json=payload, headers={"Idempotency-Key": "compile-execution-key"}
        )
        assert accepted.status_code == 202, accepted.text
        execution_id = accepted.json()["result"]["task_id"]
        await tasks.execute(execution_id, ctx.account_id, ctx.user.user_id)
        completed = (await client.get(f"/api/v1/tasks/{execution_id}")).json()["result"]
        assert completed["status"] == "completed"
        assert completed["result"] == {"files_written": 1}
        conflict = await client.post(
            "/api/v1/compile",
            json={**payload, "to": payload["to"] + "/child"},
            headers={"Idempotency-Key": "nested-target-key"},
        )
        assert conflict.status_code == 409, conflict.text

        # Recovery must not need the old resources or a currently configured backend.
        from openviking_cli.exceptions import NotFoundError

        fs.stat.side_effect = NotFoundError("deleted-source", "resource")
        compile_service._local_endpoint = None
        restored = await client.post("/api/v1/compile", json=payload, headers=headers)
        assert restored.status_code == 202, restored.text
        assert restored.json()["result"]["task_id"] == task_id
        changed = await client.post(
            "/api/v1/compile", json={**payload, "args": {"api_key": "different"}}, headers=headers
        )
        assert changed.status_code == 409
        compile_service.configure_local_backend("http://localhost:1", "")
        rejected = await client.post(
            "/api/v1/compile", json=payload, headers={"Idempotency-Key": "new-invalid-request-key"}
        )
        assert rejected.status_code != 202
        ctx = RequestContext(user=UserIdentifier("acme", "bob"), role=Role.USER)
        assert (await client.get("/api/v1/tasks", params={"pagination": "cursor"})).json()[
            "result"
        ]["items"] == []


@pytest.mark.asyncio
async def test_cursor_prunes_cold_expired_records_without_loading_cache():
    agfs = _FakeAgfs()
    store = PersistentTaskStore(agfs)
    tracker = TaskTracker(store)
    owner = {"account_id": "acme", "user_id": "alice"}
    for task_id, status, days in [
        ("expired-complete", TaskStatus.COMPLETED, 2),
        ("expired-cancelled", TaskStatus.CANCELLED, 2),
        ("expired-failed", TaskStatus.FAILED, 8),
        ("recent-failed", TaskStatus.FAILED, 2),
        ("active", TaskStatus.RUNNING, 8),
    ]:
        task = await tracker.create("compile", task_id=task_id, **owner)
        path = f"/local/acme/_system/tasks/alice/{task.task_id}.json"
        payload = json.loads(agfs.files[path])
        payload["status"] = status.value
        payload["updated_at"] = time.time() - days * 86400
        agfs.files[path] = json.dumps(payload).encode()
    store = PersistentTaskStore(agfs)
    tracker = TaskTracker(store)
    await tracker.delete_expired()
    page = await asyncio.wait_for(
        tracker.list_tasks(
            **owner,
            limit=30,
            task_type="compile",
            status=None,
            resource_id=None,
            include_internal=False,
            q=None,
        ),
        timeout=3,
    )
    assert {task.task_id for task in page} == {"recent-failed", "active"}
    assert {task.task_id for task in await store.list("acme", user_id="alice")} == {
        "recent-failed",
        "active",
    }


@pytest.mark.asyncio
async def test_cursor_cleanup_rechecks_task_updated_after_scan():
    agfs = _FakeAgfs()
    store = PersistentTaskStore(agfs)
    tracker = TaskTracker(store)
    owner = {"account_id": "acme", "user_id": "alice"}
    task = await tracker.create("compile", task_id="updated-after-scan", **owner)
    path = f"/local/acme/_system/tasks/alice/{task.task_id}.json"
    payload = json.loads(agfs.files[path])
    payload["status"] = TaskStatus.COMPLETED.value
    payload["updated_at"] = time.time() - 2 * 86400
    agfs.files[path] = json.dumps(payload).encode()
    store = PersistentTaskStore(agfs)
    tracker = TaskTracker(store)
    record_lock = ("acme", "alice", task.task_id)
    async with store._record_locks.acquire(record_lock):
        cleanup = asyncio.create_task(tracker.delete_expired())
        await asyncio.sleep(0)
        payload["updated_at"] = time.time()
        agfs.files[path] = json.dumps(payload).encode()
    await asyncio.wait_for(cleanup, timeout=3)
    page = await tracker.list_tasks(
        **owner,
        limit=30,
        task_type="compile",
        status=None,
        resource_id=None,
        include_internal=False,
        q=None,
    )
    assert [record.task_id for record in page] == [task.task_id]
    assert await store.get_task(task.task_id, **owner) is not None


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "first,second",
    [
        ("wiki", "wiki/child"),
        ("wiki/child", "wiki"),
    ],
)
async def test_compile_target_admission_survives_task_completion_and_restart(
    tmp_path, first, second
):
    from openviking.service.compile_target_registry import CompileTargetRegistry
    from openviking.storage.viking_fs import VikingFS

    ctx = RequestContext(UserIdentifier("acme", "alice"), Role.USER)
    fs = VikingFS(agfs=MockLocalAGFS(root_path=tmp_path))
    registry = CompileTargetRegistry(fs)

    def uri(name):
        return "viking://resources/" + name

    submit = AsyncMock(return_value="accepted")
    assert await registry.admit(uri(first), [], ctx, submit) == "accepted"
    # A new service instance must consult persisted targets, not live task history.
    restarted = CompileTargetRegistry(fs)
    with pytest.raises(ConflictError) as conflict:
        await restarted.admit(uri(second), [], ctx, submit)
    assert "Compile target is busy" in str(conflict.value)
    assert "parent/child is already a Compile target" in str(conflict.value)
    assert conflict.value.details == {
        "resource": uri(second),
        "uri": uri(second),
        "conflict_type": "compile_target_busy",
        "retryable": True,
    }
    assert submit.await_count == 1
    assert await restarted.admit(uri(first), [], ctx, submit) == "accepted"
    assert await restarted.admit(uri("wiki-other"), [], ctx, submit) == "accepted"
    other_account = RequestContext(UserIdentifier("other", "alice"), Role.USER)
    assert await restarted.admit(uri(second), [], other_account, submit) == "accepted"


@pytest.mark.asyncio
async def test_compile_target_concurrent_admission_and_submit_failure(tmp_path, monkeypatch):
    from openviking.service import compile_target_registry as registry_module
    from openviking.service.compile_target_registry import CompileTargetRegistry
    from openviking.storage.viking_fs import VikingFS

    ctx = RequestContext(UserIdentifier("acme", "alice"), Role.USER)
    agfs = MockLocalAGFS(root_path=tmp_path)
    monkeypatch.setattr(
        registry_module,
        "get_task_tracker",
        lambda: SimpleNamespace(list_tasks=AsyncMock(return_value=[])),
    )
    registries = [CompileTargetRegistry(VikingFS(agfs=agfs)) for _ in range(2)]
    entered, release = asyncio.Event(), asyncio.Event()

    async def submit():
        entered.set()
        await release.wait()
        return "accepted"

    first = asyncio.create_task(registries[0].admit("viking://resources/wiki", [], ctx, submit))
    await entered.wait()
    second = asyncio.create_task(
        registries[1].admit("viking://resources/wiki/child", [], ctx, AsyncMock())
    )
    await asyncio.sleep(0)
    release.set()
    outcomes = await asyncio.gather(first, second, return_exceptions=True)
    assert outcomes[0] == "accepted" and isinstance(outcomes[1], ConflictError)
    with pytest.raises(RuntimeError, match="submit failed"):
        await registries[0].admit(
            "viking://resources/failed",
            [],
            ctx,
            AsyncMock(side_effect=RuntimeError("submit failed")),
            rejected=lambda: True,
        )
    # Failed submission cannot leave a target blocking a later child request.
    await registries[1].admit("viking://resources/failed/child", [], ctx, AsyncMock())


@pytest.mark.asyncio
async def test_compile_target_delete_move_and_interrupted_move_recovery(tmp_path, monkeypatch):
    from openviking.service import compile_target_registry as registry_module
    from openviking.storage.viking_fs import VikingFS

    ctx = RequestContext(UserIdentifier("acme", "alice"), Role.USER)
    agfs = MockLocalAGFS(root_path=tmp_path)
    registry = registry_module.CompileTargetRegistry(VikingFS(agfs=agfs))
    tracker = SimpleNamespace(list_tasks=AsyncMock(return_value=[]))
    monkeypatch.setattr(registry_module, "get_task_tracker", lambda: tracker)
    await registry.admit("viking://resources/old/wiki", [], ctx, AsyncMock())
    source, target = "/local/acme/resources/old", "/local/acme/resources/new"

    async def move(*, before_copy):
        await before_copy()
        return await registry.agfs.mv(source, target)

    await registry.mutate(
        "viking://resources/old",
        "viking://resources/new",
        ctx,
        move,
    )
    with pytest.raises(ConflictError):
        await registry.admit("viking://resources/new", [], ctx, AsyncMock())
    await registry.mutate(
        "viking://resources/new",
        None,
        ctx,
        lambda: registry.agfs.rm(target, recursive=True),
    )
    await registry.admit("viking://resources/new", [], ctx, AsyncMock())
    record_path = "/local/acme/_system/compile_targets.json"
    # Simulate a process exit after the directory move, before registry finalization.
    state = json.loads(agfs.read(record_path))
    state["moves"] = [
        {
            "from": target,
            "to": "/local/acme/resources/recovered",
            "targets": ["/local/acme/resources/recovered"],
        }
    ]
    agfs.write(record_path, json.dumps(state).encode())
    await registry.agfs.mv(target, "/local/acme/resources/recovered")
    with pytest.raises(ConflictError):
        await registry.admit("viking://resources/recovered/child", [], ctx, AsyncMock())
    await registry.admit("viking://resources/new", [], ctx, AsyncMock())


@pytest.mark.asyncio
@pytest.mark.parametrize("status", [TaskStatus.PENDING, TaskStatus.RUNNING, TaskStatus.CANCELLING])
async def test_compile_target_mutation_waits_for_task_work(tmp_path, monkeypatch, status):
    from openviking.service import compile_target_registry as registry_module
    from openviking.storage.viking_fs import VikingFS

    ctx = RequestContext(UserIdentifier("acme", "alice"), Role.USER)
    registry = registry_module.CompileTargetRegistry(
        VikingFS(agfs=MockLocalAGFS(root_path=tmp_path))
    )
    await registry.admit("viking://resources/wiki", [], ctx, AsyncMock())
    task = SimpleNamespace(
        task_id="active",
        user_id="alice",
        status=status,
        meta={"request": {"to": "viking://resources/wiki"}},
    )
    tracker = SimpleNamespace(
        list_tasks=AsyncMock(return_value=[task]), get_task_status=AsyncMock(return_value=status)
    )
    monkeypatch.setattr(registry_module, "get_task_tracker", lambda: tracker)
    operation = AsyncMock()
    with pytest.raises(ConflictError, match="unfinished work"):
        await registry.mutate("viking://resources/wiki", None, ctx, operation)
    with pytest.raises(ConflictError, match="unfinished work"):
        await registry.mutate("viking://resources/wiki", "viking://resources/new", ctx, operation)
    operation.assert_not_awaited()
    assert not json.loads(await registry.agfs.read("/local/acme/_system/compile_targets.json"))[
        "moves"
    ]


@pytest.mark.asyncio
@pytest.mark.parametrize("unreadable", [False, True])
async def test_compile_enqueue_read_failure_retains_target_and_retry_repairs_registry(
    tmp_path, monkeypatch, unreadable
):
    from openviking.service import compile_target_registry as registry_module
    from openviking.service import external_task_service as external
    from openviking.service.compile_service import CompileRequest, CompileService
    from openviking.storage.viking_fs import VikingFS
    from openviking_cli.utils.config.open_viking_config import CompileApiConfig

    tracker = TaskTracker(PersistentTaskStore(_FakeAgfs()))
    monkeypatch.setattr(external, "get_task_tracker", lambda: tracker)
    monkeypatch.setattr(registry_module, "get_task_tracker", lambda: tracker)
    agfs = MockLocalAGFS(root_path=tmp_path)
    fs = SimpleNamespace(
        stat=AsyncMock(side_effect=lambda uri, ctx: {"isDir": not uri.endswith("SKILL.md")}),
        ensure_write_access=AsyncMock(),
        _ensure_initialized=lambda: VikingFS(agfs=agfs),
    )
    tasks = ExternalTaskService()
    service = CompileService(CompileApiConfig(), tasks, fs)
    service.configure_local_backend("http://localhost:1", "")
    tasks.register(service)
    request = CompileRequest.model_validate(
        {
            "from": ["viking://resources/source"],
            "to": "viking://resources/wiki",
            "skill": "viking://system/compile/example-skills/llm-wiki",
        }
    )
    ctx = RequestContext(UserIdentifier("acme", "alice"), Role.USER)
    enqueue = AsyncMock()
    monkeypatch.setattr(external, "get_queue_manager", lambda: SimpleNamespace(enqueue=enqueue))
    original_get = tracker.get

    async def failed_read(*args, **kwargs):
        if enqueue.await_count:
            raise OSError("task store read failed after enqueue")
        return await original_get(*args, **kwargs)

    with monkeypatch.context() as patch:
        patch.setattr(tracker, "get", failed_read)
        if unreadable:
            patch.setattr(
                tracker, "list_tasks", AsyncMock(side_effect=OSError("store unavailable"))
            )
        with pytest.raises(OSError, match="after enqueue"):
            await service.create(request, ctx=ctx, connection={}, idempotency_key="fault-key")
    assert enqueue.await_count == 1
    records = await tracker.list_tasks(task_type="compile", account_id="acme", limit=None)
    assert len(records) == 1 and records[0].status == TaskStatus.PENDING
    registry = registry_module.CompileTargetRegistry(fs._ensure_initialized())
    with pytest.raises(ConflictError):
        await registry.admit(request.to + "/child", [], ctx, AsyncMock())
    path = "/local/acme/_system/compile_targets.json"
    # A persisted pending task must repair registration before recovery re-enqueues it.
    agfs.write(path, b'{"targets": []}')

    async def checked_enqueue(*args, **kwargs):
        assert json.loads(agfs.read(path))["targets"] == ["/local/acme/resources/wiki"]

    enqueue.side_effect = checked_enqueue
    recovered = await service.create(request, ctx=ctx, connection={}, idempotency_key="fault-key")
    assert recovered.task_id == records[0].task_id
    assert enqueue.await_count == 2
    with pytest.raises(ConflictError):
        await registry.admit(request.to + "/child", [], ctx, AsyncMock())
    from openviking_cli.exceptions import PermissionDeniedError

    fs.ensure_write_access.side_effect = PermissionDeniedError("revoked target access")
    with pytest.raises(PermissionDeniedError):
        await service.create(request, ctx=ctx, connection={}, idempotency_key="fault-key")
    assert enqueue.await_count == 2
    await tracker.complete(recovered.task_id, {}, account_id="acme", user_id="alice")
    await registry.mutate(
        request.to,
        None,
        ctx,
        lambda: registry.agfs.rm("/local/acme/resources/wiki", recursive=True),
    )
    # Completed recovery remains a read and cannot resurrect deleted output or enqueue work.
    terminal = await service.create(request, ctx=ctx, connection={}, idempotency_key="fault-key")
    assert terminal.task_id == recovered.task_id and terminal.status == TaskStatus.COMPLETED
    assert enqueue.await_count == 2
    assert not await registry._exists("/local/acme/resources/wiki")


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "failure", ["rejected", "store_unavailable", "already_completed", "rejection_read_unavailable"]
)
async def test_rejected_enqueue_rolls_back_only_confirmed_submission(
    tmp_path, monkeypatch, failure
):
    from openviking.service import compile_target_registry as registry_module
    from openviking.service import external_task_service as external
    from openviking.service.compile_service import CompileRequest, CompileService
    from openviking.storage.viking_fs import VikingFS
    from openviking_cli.utils.config.open_viking_config import CompileApiConfig

    tracker = TaskTracker(PersistentTaskStore(_FakeAgfs()))
    monkeypatch.setattr(external, "get_task_tracker", lambda: tracker)
    monkeypatch.setattr(registry_module, "get_task_tracker", lambda: tracker)
    fs = SimpleNamespace(
        stat=AsyncMock(side_effect=lambda uri, ctx: {"isDir": not uri.endswith("SKILL.md")}),
        ensure_write_access=AsyncMock(),
        _ensure_initialized=lambda: VikingFS(agfs=MockLocalAGFS(root_path=tmp_path)),
    )
    tasks = ExternalTaskService()
    service = CompileService(CompileApiConfig(), tasks, fs)
    service.configure_local_backend("http://localhost:1", "")
    tasks.register(service)
    request = CompileRequest.model_validate(
        {
            "from": ["viking://resources/source"],
            "to": "viking://resources/wiki",
            "skill": "viking://system/compile/example-skills/llm-wiki",
        }
    )
    ctx = RequestContext(UserIdentifier("acme", "alice"), Role.USER)
    queue = SimpleNamespace(enqueue=AsyncMock(side_effect=OSError("enqueue rejected")))
    monkeypatch.setattr(external, "get_queue_manager", lambda: queue)
    if failure == "already_completed":

        async def completed_before_error(_queue, payload):
            await tracker.complete(payload["task_id"], {}, account_id="acme", user_id="alice")
            raise OSError("completed before enqueue returned an error")

        queue.enqueue.side_effect = completed_before_error
    if failure == "store_unavailable":
        monkeypatch.setattr(tracker, "fail", AsyncMock(side_effect=OSError("store unavailable")))
    if failure == "rejection_read_unavailable":
        monkeypatch.setattr(
            tracker, "get_task_status", AsyncMock(side_effect=OSError("rejection read failed"))
        )
    message = {
        "store_unavailable": "store unavailable",
        "already_completed": "completed before",
    }.get(failure, "enqueue rejected")
    with pytest.raises(OSError, match=message):
        await service.create(request, ctx=ctx, connection={}, idempotency_key="rejected-enqueue")
    registry = registry_module.CompileTargetRegistry(fs._ensure_initialized())
    if failure != "rejected":
        with pytest.raises(ConflictError):
            await registry.admit(request.to + "/child", [], ctx, AsyncMock())
    else:
        records = await tracker.list_tasks(account_id="acme", task_type="compile", limit=None)
        assert len(records) == 1 and records[0].status == TaskStatus.FAILED
        await registry.admit(request.to + "/child", [], ctx, AsyncMock())
        # Reusing a previously registered target must never revoke that identity.
        with pytest.raises(OSError):
            await service.create(
                request.model_copy(update={"to": request.to + "/child"}),
                ctx=ctx,
                connection={},
            )
        with pytest.raises(ConflictError):
            await registry.admit(request.to, [], ctx, AsyncMock())


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "terminal", [TaskStatus.COMPLETED, TaskStatus.FAILED, TaskStatus.CANCELLED]
)
async def test_target_mutation_reads_persisted_status_across_file_stores(
    tmp_path, monkeypatch, terminal
):
    from openviking.service import compile_target_registry as registry_module
    from openviking.storage.viking_fs import VikingFS

    agfs = _FakeAgfs()
    submitter = TaskTracker(PersistentTaskStore(agfs))
    worker = TaskTracker(PersistentTaskStore(agfs))
    ctx = RequestContext(UserIdentifier("acme", "alice"), Role.USER)
    task = await submitter.create(
        "compile",
        account_id="acme",
        user_id="alice",
        task_id="cross-store",
        meta={"request": {"to": "viking://resources/wiki"}},
    )
    monkeypatch.setattr(registry_module, "get_task_tracker", lambda: submitter)
    registry = registry_module.CompileTargetRegistry(
        VikingFS(agfs=MockLocalAGFS(root_path=tmp_path))
    )
    await registry.admit("viking://resources/wiki", [], ctx, AsyncMock())
    with pytest.raises(ConflictError):
        await registry.mutate("viking://resources/wiki", None, ctx, AsyncMock())
    if terminal is TaskStatus.COMPLETED:
        await worker.complete(task.task_id, {}, account_id="acme", user_id="alice")
    elif terminal is TaskStatus.FAILED:
        await worker.fail(task.task_id, "failed", account_id="acme", user_id="alice")
    else:
        await worker.mark_cancelled(task.task_id, account_id="acme", user_id="alice")
    assert (
        await submitter.get(task.task_id, account_id="acme", user_id="alice")
    ).status == TaskStatus.PENDING
    await registry.mutate(
        "viking://resources/wiki",
        None,
        ctx,
        lambda: registry.agfs.rm("/local/acme/resources/wiki", recursive=True),
    )
    assert not await registry._exists("/local/acme/resources/wiki")


@pytest.mark.asyncio
@pytest.mark.parametrize("wiki_links", [False, True])
async def test_compile_pipeline_counts_acknowledged_outputs_only(monkeypatch, wiki_links):
    from vikingbot.compile import service as bot_service

    root = "viking://resources/wiki"
    created, unchanged, conflict = root + "/a.md", root + "/b.md", root + "/conflict.md"
    request = SimpleNamespace(
        from_=["viking://resources/source"], to=root, skill="viking://agent/skills/wiki"
    )
    rendered = SimpleNamespace(
        operations=[{"uri": created, "content": "marker"}],
        created=[created],
        updated=[],
        unchanged=[unchanged],
        wiki_uris=[created, unchanged] if wiki_links else [],
        link_count=0,
        link_report={},
    )
    pipeline = SimpleNamespace(
        model=SimpleNamespace(),
        failures=[],
        warnings=[],
        files=SimpleNamespace(get=AsyncMock(return_value={}), put=AsyncMock()),
        run=AsyncMock(return_value=rendered),
        write_coverage=AsyncMock(),
    )
    monkeypatch.setattr(bot_service, "Pipeline", lambda **kwargs: pipeline)
    monkeypatch.setattr(bot_service, "_CompileProvider", lambda *args: None)
    task = SimpleNamespace(status="running", stage="running", meta={}, result=None, error=None)

    async def update(_task_id, mutate):
        mutate(task)

    service = SimpleNamespace(
        agent_loop=SimpleNamespace(provider=None, model="synthetic", temperature=0),
        _model_slots=None,
        limits=None,
        store=SimpleNamespace(get=AsyncMock(return_value=task), update=update),
        _set_state=AsyncMock(),
    )
    client = SimpleNamespace(
        batch_write=AsyncMock(
            return_value={
                "created": [created],
                "updated": [],
                "unchanged": [],
                "conflicts": [{"uri": conflict, "code": "CONFLICT", "message": "changed"}],
            }
        )
    )
    await bot_service.BotCompileService._run_pipeline(
        service,
        task_id="synthetic",
        request=request,
        client=client,
        sandbox=None,
        skill_text="",
        source_files=[],
        usage={},
    )
    assert task.status == "completed" and task.error is None
    assert task.result.created == [created] and task.result.unchanged == [unchanged]
    assert task.result.page_count == 2
    assert conflict not in pipeline.write_coverage.await_args.args[0]
