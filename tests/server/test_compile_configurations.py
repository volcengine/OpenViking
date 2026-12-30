"""Persistent configuration, full execution, and shared scheduling contracts."""

import asyncio
import json
from datetime import datetime, timedelta
from time import time
from types import SimpleNamespace
from unittest.mock import AsyncMock

import httpx
import pytest
from jsonschema import Draft202012Validator
from pydantic import ValidationError

from openviking.server.auth import get_request_context
from openviking.server.identity import RequestContext, Role
from openviking.service.compile.scheduler import TZ, CompileScheduler, _due_slot, next_slot
from openviking.service.compile.service import (
    CompileConfigUpdate,
    CompileCreateRequest,
    CompileRequest,
    CompileSessionAccepted,
    CompileSessionStatus,
)
from openviking.service.compile.targets import new_record, parse_schedule
from openviking.service.external_task.service import CompileDependencyFailure
from openviking.service.task.tracker import get_task_tracker
from openviking.storage.errors import ResourceBusyError
from openviking.storage.queuefs import get_queue_manager
from openviking.storage.queuefs.compile_target_tag_processor import CompileTargetTagProcessor
from openviking.storage.queuefs.process_result import ProcessOutcome
from openviking_cli.exceptions import (
    InvalidArgumentError,
    NotFoundError,
    PermissionDeniedError,
    UnavailableError,
)
from openviking_cli.session.user_id import UserIdentifier

SOURCE = "viking://resources/source"
TARGET = "viking://resources/wiki_output"
SKILL = "viking://system/compile/example-skills/llm-wiki"
INPUTS = {"from": [SOURCE], "to": TARGET, "skill": SKILL}
SAVED_INPUTS = {**INPUTS, "compile_name": "研发周报"}


async def test_compile_source_directory_limit(service, app, client, monkeypatch):
    ctx, _ = await prepare(service, app, monkeypatch)
    sources = [f"viking://user/{ctx.user.user_id}/resources/s{i}" for i in range(100)]
    stat = AsyncMock(side_effect=lambda uri, *a, **kw: {"isDir": not uri.endswith("/SKILL.md")})
    monkeypatch.setattr(service.fs, "stat", stat)

    path = "/api/v1/compile/create"
    response = await client.post(path, json={**SAVED_INPUTS, "from": [*sources, SOURCE]})
    assert response.status_code == 400, response.text
    assert "at most 100 distinct source directories" in response.json()["error"]["message"]
    stat.assert_not_awaited()

    response = await client.post(
        path, json={**SAVED_INPUTS, "from": [*sources, "viking://~/resources/s0/"]}
    )
    assert response.status_code == 200, response.text


@pytest.mark.parametrize("source", ["viking://resources", "viking://user/"])
@pytest.mark.parametrize("saved", [False, True])
async def test_compile_rejects_root_sources(service, client, source, saved):
    """Reject a namespace root in any source position and suggest concrete directories."""
    service.compile.configure_local_backend("http://localhost:1", "")
    path = "/api/v1/compile/create" if saved else "/api/v1/compile"
    body = {**(SAVED_INPUTS if saved else INPUTS), "from": [SOURCE, source]}

    response = await client.post(path, json=body)

    assert response.status_code == 400, response.text
    assert response.json()["error"]["message"] == (
        "Compile --from rejects viking://resources and viking://user. Use a "
        "subdirectory such as viking://resources/test or viking://user/default/resources."
    )


@pytest.mark.parametrize("body", [b'{"error":{"message":"Ark unavailable"}}', b"unavailable"])
async def test_compile_runtime_424_is_non_retryable(service, monkeypatch, body):
    """Runtime 424 preserves request context even when the response is not JSON."""
    service.compile.configure_local_backend("http://localhost:1", "")
    request = AsyncMock(return_value=httpx.Response(424, content=body))
    monkeypatch.setattr(httpx.AsyncClient, "request", request)
    with pytest.raises(CompileDependencyFailure, match=r"HTTP 424 /runtime/v1/tasks/status") as exc:
        await service.compile._client().get("session", connection={"request_id": "request-424"})
    assert exc.value.code == "CompileDependencyFailed"
    assert exc.value.transient is False
    assert "request_id=request-424" in str(exc.value)
    reason = "Ark unavailable" if body.startswith(b"{") else "Compile dependency failed"
    assert reason in str(exc.value)


@pytest.mark.parametrize(
    ("payload", "errors", "detail"),
    [
        pytest.param({}, {("to",): "missing", ("skill",): "missing"}, None, id="missing-inputs"),
        pytest.param(
            {"compile_name": "../state"},
            {("compile_name",): "string_pattern_mismatch"},
            None,
            id="path-as-name",
        ),
        pytest.param(
            {"compile_name": "-demo"},
            {("compile_name",): "string_pattern_mismatch"},
            None,
            id="leading-hyphen",
        ),
        pytest.param(
            {"compile_name": "research-summary", "args": []},
            {(): "value_error"},
            "Named Compile args must be a JSON object",
            id="named-args-not-an-object",
        ),
        pytest.param(
            {
                **INPUTS,
                "compile_id": "research-summary",
                "operation_id": "cmp_example",
                "reason": "old alias",
                "owner_user_id": "someone-else",
                "user_id": "someone-else",
            },
            {
                (field,): "extra_forbidden"
                for field in ("compile_id", "operation_id", "reason", "owner_user_id", "user_id")
            },
            None,
            id="unsupported-top-level-fields",
        ),
        pytest.param(
            {"compile_name": None},
            {(): "value_error"},
            "compile_name must not be null",
            id="null-name",
        ),
        pytest.param(
            {**INPUTS, "args": {"mode": "incremental", "changes": {}, "last_compile_time": 1}},
            {(): "value_error"},
            "Compile execution controls are server-owned: changes, last_compile_time, mode",
            id="server-owned-controls",
        ),
        pytest.param(
            {"to": "viking://~/memories", "skill": "memory", "args": {"owner_user_id": "alice"}},
            {(): "value_error"},
            "args.owner_user_id requires compile_name",
            id="memory-owner",
        ),
    ],
)
def test_execution_request_rejects_ambiguous_or_legacy_controls(payload, errors, detail):
    with pytest.raises(ValidationError) as exc:
        CompileRequest.model_validate(payload)

    actual_errors = exc.value.errors()
    assert {error["loc"]: error["type"] for error in actual_errors} == errors
    if detail is not None:
        assert actual_errors[0]["msg"] == f"Value error, {detail}"


def test_named_execution_guides_mixed_requests_before_validating_inputs():
    with pytest.raises(ValidationError, match="send compile_name and optional"):
        CompileRequest.model_validate({"compile_name": "jj", "from": None})


@pytest.mark.parametrize("owner", [None, "", "../alice", 1])
@pytest.mark.parametrize("payload", [INPUTS, {"compile_name": "wiki"}])
def test_execution_rejects_invalid_owner(owner, payload):
    with pytest.raises(ValidationError, match="args.owner_user_id"):
        CompileRequest.model_validate({**payload, "args": {"owner_user_id": owner}})


def test_rules_execution_accepts_source_objects_without_skill():
    request = CompileRequest.model_validate(
        {
            "to": "viking://~/memories/rules",
            "from": ["viking://resources/a", {"path": "https://example.com/r.md"}],
        }
    )
    assert request.skill is None and len(request.from_) == 2


@pytest.mark.parametrize("value", [None, "true", 1])
def test_named_execution_rejects_non_boolean_full_mode(value):
    with pytest.raises(ValidationError, match="args.is_full_mode must be a boolean"):
        CompileRequest(compile_name="wiki", args={"is_full_mode": value})


def test_named_execution_keeps_supported_args():
    selection = {"owner_user_id": "alice", "session-id": "cmp_first", "loop_turn": 300}
    args = {**selection, "model_name": "ignored", "mode": "full", "is_full_mode": False}
    request = CompileRequest.model_validate({"compile_name": "wiki", "args": args})
    assert request.args == selection


@pytest.mark.parametrize("conversation_id", [None, " ", {"id": "cmp_first"}])
def test_named_execution_rejects_invalid_conversation(conversation_id):
    with pytest.raises(ValidationError, match="args.session-id"):
        CompileRequest.model_validate(
            {"compile_name": "wiki", "args": {"session-id": conversation_id}}
        )


@pytest.mark.parametrize(
    "args",
    [
        {"auto_update": False},
        {"update_schedule": None},
        {"auto_update": True, "update_schedule": {"frequency": "daily", "hour": 10}},
    ],
)
async def test_execution_reports_misplaced_scheduling_options(client, args):
    response = await client.post("/api/v1/compile", json={**INPUTS, "args": args})
    assert response.status_code == 400
    error = response.json()["error"]
    assert error["code"] == "INVALID_ARGUMENT"
    assert error["details"]["validation_errors"][0]["loc"] == ["body"]
    message = error["message"]
    assert message.startswith("ov compile (POST /api/v1/compile)")
    assert ", ".join(sorted(args)) in message
    assert "ov compile create --compile-name <name>" in message
    assert "POST /api/v1/compile/create" in message
    assert "POST /api/v1/compile/config/update" in message
    assert "https://docs.openviking.ai/en/api/23-agent-runtime" in message


async def prepare(service, app, monkeypatch):
    """Drive real task storage/snapshots while replacing generation and derived indexing."""
    ctx = RequestContext(user=service.user, role=Role.USER, api_key="compile-key")
    app.dependency_overrides[get_request_context] = lambda: ctx
    admin = RequestContext(user=service.user, role=Role.ADMIN)
    await service.viking_fs.write_file(f"{SOURCE}/source.md", "source", ctx=admin)
    await service.viking_fs.write_file(f"{TARGET}/page.md", "original", ctx=admin)
    monkeypatch.setattr(
        "openviking.storage.queuefs.get_queue_manager", lambda: SimpleNamespace(enqueue=AsyncMock())
    )
    monkeypatch.setattr(service.fs, "ensure_compile_target", AsyncMock())
    monkeypatch.setattr(service.fs, "finalize_compile_directories", AsyncMock())
    # The test queue is a no-op; mark fixture sources indexed for the empty-source precheck.
    stat = service.viking_fs.stat

    async def indexed_stat(uri, *args, **kwargs):
        result = await stat(uri, *args, **kwargs)
        extra_fields = kwargs.get("extra_fields") or ()
        if "count" in extra_fields and uri in {SOURCE, SOURCE + "-added"}:
            result["count"] = result.get("count") or 1
        return result

    monkeypatch.setattr(service.viking_fs, "stat", indexed_stat)
    monkeypatch.setattr(
        service.viking_fs, "_schedule_restore_reindex_for_paths", AsyncMock(return_value=None)
    )
    service.compile.configure_local_backend("http://localhost:1", "")
    runtime = SimpleNamespace(status="completed", calls=[])

    async def generate(body, **kwargs):
        runtime.calls.append(body["payload"])
        await service.viking_fs.write_file(
            f"{TARGET}/page.md", f"generated {len(runtime.calls)}", ctx=admin
        )
        if runtime.status == "failed":
            await service.viking_fs.write_file(f"{TARGET}/partial.md", "unfinished", ctx=admin)
        return CompileSessionAccepted(session_id="runtime-task")

    runtime.create = generate
    runtime.archive = AsyncMock()
    runtime.get = AsyncMock(
        side_effect=lambda *a, **kw: CompileSessionStatus(
            status=runtime.status,
            stage=runtime.status,
            error="generation failed" if runtime.status == "failed" else None,
        )
    )
    monkeypatch.setattr(service.compile, "_client", lambda: runtime)
    return ctx, runtime


@pytest.mark.parametrize("failure", ["expired", "create", "enqueue", "disk"])
async def test_compile_submission_with_lost_state_lease(service, app, client, monkeypatch, failure):
    """Only an accepted task can survive loss of its configuration lease."""
    await prepare(service, app, monkeypatch)
    name = SAVED_INPUTS["compile_name"]
    assert (await client.post("/api/v1/compile/create", json=SAVED_INPUTS)).status_code == 200
    store = service.compile.lifecycle.store
    scope = (service.user.account_id, service.user.user_id, name)
    created_at = (await store.get(*scope))["task_first_create_time"]
    write_json = store.write_json
    error = ValueError("invalid lock request: owned lease capability does not match ref 'task'")
    queue = SimpleNamespace(enqueue=AsyncMock(side_effect=error if failure == "enqueue" else None))
    monkeypatch.setattr("openviking.storage.queuefs.get_queue_manager", lambda: queue)
    if failure == "create":
        monkeypatch.setattr(get_task_tracker(), "create", AsyncMock(side_effect=error))

    async def write(path, value, lease):
        if path.endswith("/state.json"):
            await store._agfs.pathlock_release(lease)
            if failure == "disk":
                raise ValueError("disk write failed")
        await write_json(path, value, lease)

    monkeypatch.setattr(store, "write_json", write)
    scan = AsyncMock(wraps=store.list_runs)
    monkeypatch.setattr(store, "list_runs", scan)
    client.headers["Idempotency-Key"] = "test-lost-state-lease"
    for _ in range(2 if failure == "enqueue" else 1):
        response = await client.post("/api/v1/compile", json={"compile_name": name})
        assert response.status_code == (202 if failure == "expired" else 400), response.text
    if failure == "expired":
        first_id = response.json()["result"]["task_id"]
        assert first_id == queue.enqueue.await_args.args[1]["task_id"]
        first = await store.get_run(*scope, first_id)
        for index in range(3):
            if index == 1:
                monkeypatch.setattr(store, "write_json", write_json)
            client.headers["Idempotency-Key"] = f"test-next-submission-{index}"
            response = await client.post("/api/v1/compile", json={"compile_name": name})
            assert response.status_code == 202, response.text
            run = await store.get_run(*scope, response.json()["result"]["task_id"])
            assert run["meta"]["trigger"] == "manual"
            state = await store.get(*scope)
            assert state["task_first_create_time"] == created_at
            assert state["last_run_time"] == (None if index == 0 else run["created_at"])
            assert state["last_task_id"] == (None if index == 0 else run["task_id"])
        assert sum("task_id" not in call.kwargs for call in scan.await_args_list) == 3
        assert all(call.args == scope for call in scan.await_args_list)
        assert first["meta"]["trigger"] == "initial"


async def test_creation_rejects_invalid_input_before_side_effects(
    service, app, client, monkeypatch
):
    ctx, runtime = await prepare(service, app, monkeypatch)
    for body in (
        INPUTS,
        {**INPUTS, "compile_name": ""},
        {**INPUTS, "compile_name": "a" * 32 + "汉"},
        {**INPUTS, "compile_name": "../state"},
        {**INPUTS, "compile_name": "日报\n"},
        {**INPUTS, "compile_name": "日报\t"},
    ):
        response = await client.post("/api/v1/compile/create", json=body)
        assert response.status_code == 400, response.text
        assert "compile_name" in response.text
    for args, reason in (
        ({"auto_update": "false"}, "args.auto_update must be a boolean"),
        ({"is_full_mode": True}, "args.is_full_mode is only valid"),
        (
            {
                "auto_update": True,
                "update_schedule": {"frequency": "daily", "hour": "2", "minute": 0},
            },
            "Invalid update_schedule:",
        ),
        (
            {"auto_update": True, "update_schedule": {"frequency": "weekly", "weekday": True}},
            "Invalid update_schedule:",
        ),
        (
            {"update_schedule": {"frequency": "hourly", "interval_hours": 24}},
            "Invalid update_schedule:",
        ),
        (
            {"update_schedule": {"frequency": "daily", "timezone": "Invalid/Zone"}},
            "timezone must be a valid IANA time zone",
        ),
        (
            {"mode": "full", "changes": {}, "last_compile_time": 1},
            "Compile execution controls are server-owned: changes, last_compile_time, mode",
        ),
    ):
        response = await client.post("/api/v1/compile/create", json={**SAVED_INPUTS, "args": args})
        assert response.status_code == 400, response.text
        assert reason in response.json()["error"]["message"]
    service.fs.ensure_compile_target.assert_not_awaited()
    assert not runtime.calls
    assert not [
        record async for record in service.compile.lifecycle.store.iter_records(ctx.account_id)
    ]


def test_compile_name_openapi_contract(app):
    """Every named operation publishes a schema usable by independent JSON Schema clients."""
    spec = app.openapi()
    routes = spec["paths"]
    schemas = []
    for suffix in ("/config", "/configs", "/runs", "/runs/{task_id}", "/runs/{task_id}/outputs"):
        params = routes["/api/v1/compile" + suffix]["get"]["parameters"]
        parameter = next(p for p in params if p["name"] == "compile_name")
        assert parameter["required"] is (suffix != "/configs")
        schema = parameter["schema"]
        assert "pattern" not in schema  # Swagger UI validates this field without Unicode mode.
        schemas.append(schema)
    for suffix in ("/create", "", "/config/update"):
        body = routes["/api/v1/compile" + suffix]["post"]["requestBody"]
        model = body["content"]["application/json"]["schema"]["$ref"].split("/")[-1]
        schemas.append(spec["components"]["schemas"][model]["properties"]["compile_name"])

    for schema in schemas:
        Draft202012Validator.check_schema(schema)
        validator = Draft202012Validator(schema)
        for name in (
            "研发周报",
            "a" * 64,
            "𠀀" * 32,
            "a" * 31 + "〇",
            "research summary",
            "研发 周报",
            "  research summary  ",
        ):
            assert validator.is_valid(name), (schema, name)
        for name in (
            "",
            "a" * 65,
            "汉" * 33,
            "a" * 32 + "汉",
            "-日报",
            "日报。",
            "日报\n",
            "日报\t",
            "😀",
        ):
            assert not validator.is_valid(name), (schema, name)


async def test_compile_name_query_validation(client):
    path = "/api/v1/compile/config"
    response = await client.get(path, params={"compile_name": "汉" * 33})
    assert response.status_code == 400, response.text
    errors = response.json()["error"]["details"]["validation_errors"]
    assert errors[0]["loc"] == ["query", "compile_name"]


async def test_named_configuration_conflicts_and_lookup_permissions(
    service, app, client, monkeypatch
):
    ctx, _ = await prepare(service, app, monkeypatch)
    created = await client.post("/api/v1/compile/create", json=SAVED_INPUTS)
    assert created.status_code == 200, created.text
    name = SAVED_INPUTS["compile_name"]
    store = service.compile.lifecycle.store
    original = await store.get(ctx.account_id, ctx.user.user_id, name)
    assert original["execution_context"]["executor"]["user_id"] == ctx.user.user_id
    response = await client.post(
        "/api/v1/compile/create", json={**SAVED_INPUTS, "instruction": "overwrite"}
    )
    assert response.status_code == 409, response.text
    assert await store.get(ctx.account_id, ctx.user.user_id, name) == original
    service.fs.ensure_compile_target.assert_awaited_once()
    response = await client.get("/api/v1/compile/config", params={"compile_name": name})
    assert response.status_code == 200, response.text
    assert response.json()["result"]["compile_name"] == name
    response = await client.post("/api/v1/compile", json={"compile_name": "missing"})
    assert response.status_code == 404, response.text
    entries = await store._agfs.ls(store.root(ctx.account_id, ctx.user.user_id))
    assert store._name_segment("missing") not in {entry["name"] for entry in entries}
    foreign = RequestContext(
        user=UserIdentifier("another-account", ctx.user.user_id), role=Role.USER
    )
    app.dependency_overrides[get_request_context] = lambda: foreign
    response = await client.get("/api/v1/compile/config", params={"compile_name": name})
    assert response.status_code == 404, response.text
    app.dependency_overrides[get_request_context] = lambda: ctx
    monkeypatch.setattr(
        service.viking_fs, "_ensure_access", AsyncMock(side_effect=PermissionDeniedError("denied"))
    )
    response = await client.post("/api/v1/compile", json={"compile_name": name})
    assert response.status_code == 403, response.text


async def test_compile_name_spaces_are_normalized_across_api(service, app, client, monkeypatch):
    await prepare(service, app, monkeypatch)
    created = await client.post(
        "/api/v1/compile/create", json={**INPUTS, "compile_name": "  research summary  "}
    )
    assert created.status_code == 200, created.text
    assert created.json()["result"]["compile_name"] == "research_summary"
    fetched = await client.get(
        "/api/v1/compile/config", params={"compile_name": " research   summary "}
    )
    assert fetched.status_code == 200, fetched.text
    assert fetched.json()["result"]["compile_name"] == "research_summary"
    await client.post("/api/v1/compile/create", json={**INPUTS, "compile_name": "research zeta"})
    page = await client.get(
        "/api/v1/compile/configs", params={"cursor": "research summary", "limit": 10}
    )
    assert page.status_code == 200, page.text
    assert [config["compile_name"] for config in page.json()["result"]["configs"]] == [
        "research_zeta"
    ]


async def test_same_name_configuration_and_runs_are_user_scoped(service, app, client, monkeypatch):
    ctx, _ = await prepare(service, app, monkeypatch)
    other = RequestContext(user=UserIdentifier(ctx.account_id, "another-owner"), role=Role.USER)
    name = SAVED_INPUTS["compile_name"]
    task_ids = []
    app.dependency_overrides[get_request_context] = lambda: actor
    for actor in (ctx, other):
        missing = await client.get("/api/v1/compile/config", params={"compile_name": name})
        assert missing.status_code == 404, missing.text
        created = await client.post(
            "/api/v1/compile/create", json={**SAVED_INPUTS, "instruction": actor.user.user_id}
        )
        assert created.status_code == 200, created.text
        configs = (await client.get("/api/v1/compile/configs")).json()["result"]["configs"]
        assert [(c["compile_name"], c["instruction"]) for c in configs] == [
            (name, actor.user.user_id)
        ]
        assert configs[0]["executor_user_id"] == actor.user.user_id
        assert configs[0]["last_task_id"] is None
        assert configs[0]["last_task_status"] is None
        accepted = await client.post(
            "/api/v1/compile",
            json={"compile_name": name},
            headers={"Idempotency-Key": "same-user-scoped-key"},
        )
        assert accepted.status_code == 202, accepted.text
        assert all({"deprecation", "link"}.isdisjoint(r.headers) for r in (created, accepted))
        task_ids.append(accepted.json()["result"]["task_id"])
        runs = (await client.get("/api/v1/compile/runs", params={"compile_name": name})).json()[
            "result"
        ]["runs"]
        assert [r["task_id"] for r in runs] == [task_ids[-1]]
        assert runs[0]["params"]["instruction"] == actor.user.user_id
        assert runs[0]["status"] == "queued"
        cancel_path = f"/api/v1/tasks/{task_ids[-1]}/cancel"
        cancelled = await client.post(cancel_path)
        assert cancelled.status_code == 200, cancelled.text
        task = cancelled.json()["result"]
        run = await service.compile.get_run(name, task_ids[-1], actor)
        assert task["status"] == run["status"] == "cancelled"
        configs = (await client.get("/api/v1/compile/configs")).json()["result"]["configs"]
        assert configs[0]["last_task_id"] == task_ids[-1]
        assert configs[0]["last_task_status"] == "cancelled"
        assert run["finished_at"] == task["updated_at"]
        assert (await client.post(cancel_path)).status_code == 200
        assert await service.compile.get_run(name, task_ids[-1], actor) == run
    assert task_ids[0] != task_ids[1]
    foreign_run = await client.get(
        f"/api/v1/compile/runs/{task_ids[0]}", params={"compile_name": name}
    )
    assert foreign_run.status_code == 404, foreign_run.text
    changed = await client.post(
        "/api/v1/compile/config/update",
        json={**SAVED_INPUTS, "instruction": "updated", "auto_update": False},
    )
    assert changed.status_code == 200, changed.text
    assert (await service.compile.get_config(name, ctx))["instruction"] == ctx.user.user_id
    assert (await service.compile.get_config(name, other))["instruction"] == "updated"


async def test_update_config_rejects_stale_revision_under_lock(service, app, client, monkeypatch):
    ctx, _ = await prepare(service, app, monkeypatch)
    name = SAVED_INPUTS["compile_name"]
    original = {**SAVED_INPUTS, "args": {"language": "zh", "style": "old"}}
    assert (await client.post("/api/v1/compile/create", json=original)).status_code == 200
    saved = await client.get("/api/v1/compile/config", params={"compile_name": name})
    revision = saved.json()["result"]["revision"]
    store = service.compile.lifecycle.store
    scope = (ctx.account_id, ctx.user.user_id, name)
    stale = await store.get(*scope)
    monkeypatch.setattr(service.compile, "_configuration", AsyncMock(return_value=stale))
    # Run progress is not a configuration edit.
    await store.update_config(*scope, {"progress": {"source_commit": "baseline"}})
    body = {**SAVED_INPUTS, "auto_update": False, "expected_revision": revision}
    path = "/api/v1/compile/config/update"
    updated = await client.post(path, json={**body, "args": {"language": "zh"}})
    assert updated.status_code == 200, updated.text
    assert updated.json()["result"]["revision"] != revision
    response = await client.post(path, json={**body, "instruction": "stale"})
    assert response.status_code == 409, response.text
    current = await store.get(*scope)
    assert current["args"] == {"language": "zh"}
    assert current["instruction"] is None


async def test_update_config_revalidates_target_against_locked_state(
    service, app, client, monkeypatch
):
    ctx, _ = await prepare(service, app, monkeypatch)
    name = SAVED_INPUTS["compile_name"]
    assert (await client.post("/api/v1/compile/create", json=SAVED_INPUTS)).status_code == 200
    store = service.compile.lifecycle.store
    scope = (ctx.account_id, ctx.user.user_id, name)
    await store.update_config(*scope, {"to": "viking://resources/wiki_output_next"})
    stale = await store.get(*scope)
    stale["to"] = TARGET

    async def stale_configuration(*args, **kwargs):
        return stale

    monkeypatch.setattr(service.compile, "_configuration", stale_configuration)
    response = await client.post(
        "/api/v1/compile/config/update",
        json={**SAVED_INPUTS, "to": TARGET, "auto_update": False},
    )

    assert response.status_code == 200, response.text
    assert any(c.args[0] == TARGET for c in service.fs.ensure_compile_target.await_args_list)
    assert (await store.get(*scope))["to"] == TARGET


async def test_update_config_allows_owner_when_target_access_is_revoked(
    service, app, client, monkeypatch
):
    await prepare(service, app, monkeypatch)
    assert (await client.post("/api/v1/compile/create", json=SAVED_INPUTS)).status_code == 200
    denied = AsyncMock(side_effect=PermissionDeniedError("revoked"))
    monkeypatch.setattr(service.viking_fs, "_ensure_access", denied)
    body = {key: value for key, value in SAVED_INPUTS.items() if key != "to"}
    response = await client.post(
        "/api/v1/compile/config/update", json={**body, "auto_update": False}
    )
    assert response.status_code == 200, response.text
    assert response.json()["result"]["to"] == TARGET
    denied.assert_not_awaited()


async def test_update_config_rejects_non_owner_non_executor(service, app, client, monkeypatch):
    ctx, _ = await prepare(service, app, monkeypatch)
    assert (await client.post("/api/v1/compile/create", json=SAVED_INPUTS)).status_code == 200
    body = {**SAVED_INPUTS, "auto_update": False, "args": {"owner_user_id": ctx.user.user_id}}

    for user_id in ("intruder", "admin-user"):
        actor = RequestContext(user=UserIdentifier(ctx.account_id, user_id), role=Role.GLOBAL)
        with pytest.raises(PermissionDeniedError):
            await service.compile.update_config(CompileConfigUpdate.model_validate(body), actor)


async def test_owner_delegation_requires_global_role(service, app, client, monkeypatch):
    ctx, _ = await prepare(service, app, monkeypatch)
    owner = {"args": {"owner_user_id": ctx.user.user_id}}
    bodies = [
        ("/api/v1/compile/create", {**SAVED_INPUTS, **owner}),
        ("/api/v1/compile/config/update", {**SAVED_INPUTS, "auto_update": False, **owner}),
        ("/api/v1/compile", {"compile_name": SAVED_INPUTS["compile_name"], **owner}),
    ]
    for path, body in bodies:
        assert (await client.post(path, json=body)).status_code == 403


@pytest.mark.parametrize("saved", [False, True])
async def test_delegated_execution_owner_actor_and_retries(
    service, app, client, monkeypatch, saved
):
    ctx, runtime = await prepare(service, app, monkeypatch)
    actor = RequestContext(
        user=UserIdentifier(ctx.account_id, "executor"), role=Role.GLOBAL, api_key="global-key"
    )
    app.dependency_overrides[get_request_context] = lambda: actor
    store = service.compile.lifecycle.store
    name = SAVED_INPUTS["compile_name"]
    if saved:
        for user in ("alice", "bob", "executor"):
            created = await client.post(
                "/api/v1/compile/create",
                json={
                    **SAVED_INPUTS,
                    "instruction": user,
                    "args": {"owner_user_id": user, "model_name": "saved", "loop_turn": 200},
                },
            )
            assert created.status_code == 200, created.text
    inputs = {"compile_name": name} if saved else INPUTS
    payload = {
        **inputs,
        "args": {
            "owner_user_id": "alice",
            **({"session-id": "cmp_first", "loop_turn": 300} if saved else {}),
        },
    }
    runtime.create = AsyncMock(wraps=runtime.create)
    commit = AsyncMock(wraps=service.viking_fs.commit)
    monkeypatch.setattr(service.viking_fs, "commit", commit)
    headers = {"Idempotency-Key": "compile-delegated-owner"}

    response = await client.post("/api/v1/compile", json=payload, headers=headers)
    assert response.status_code == 202, response.text
    task_id = response.json()["result"]["task_id"]
    task_path = f"/api/v1/tasks/{task_id}"
    # The task is owner-scoped: the executor cannot see it.
    assert (await client.get(task_path)).status_code == 404

    # Execution keeps the executor identity for runtime and filesystem access.
    await service.compile._tasks.execute(task_id, account_id=ctx.account_id, user_id="alice")
    assert "owner_user_id" not in runtime.calls[0]["args"]
    if saved:
        assert runtime.calls[0]["args"]["model_name"] == "saved"
        assert runtime.calls[0]["args"]["session-id"] == "cmp_first"
        assert runtime.calls[0]["args"]["loop_turn"] == 300
        saved_args = (await store.get(ctx.account_id, "alice", name))["args"]
        assert "session-id" not in saved_args and saved_args["loop_turn"] == 200
    connection = runtime.create.await_args.kwargs["connection"]
    assert (connection["user_id"], connection["api_key"]) == ("executor", "global-key")
    filesystem_ctx = commit.await_args.kwargs["ctx"]
    assert (filesystem_ctx.user, filesystem_ctx.role) == (actor.user, actor.role)

    owner = RequestContext(user=UserIdentifier(ctx.account_id, "alice"), role=Role.USER)
    app.dependency_overrides[get_request_context] = lambda: owner
    status = await client.get(task_path)
    assert status.status_code == 200 and status.json()["result"]["status"] == "completed"
    submission = await client.get(f"/api/v1/compile/submissions/{headers['Idempotency-Key']}")
    assert submission.json()["result"]["task_id"] == task_id
    if saved:
        run = await store.get_run(ctx.account_id, "alice", name, task_id)
        assert run["status"] == "completed", run["error"]
        assert run["actor"] == "executor" and run["params"]["instruction"] == "alice"
        assert await service.compile.get_run(name, task_id, owner) == run
        assert (await service.compile.list_runs(name, owner, limit=20, cursor=None))["runs"] == [
            run
        ]
        assert await service.compile.lifecycle.get_run(ctx.account_id, "bob", name, task_id) is None
        assert (
            await service.compile.lifecycle.get_run(ctx.account_id, "executor", name, task_id)
            is None
        )

    # Retries are owner-scoped: same owner replays, another owner gets a new task.
    app.dependency_overrides[get_request_context] = lambda: actor
    repeated = await client.post("/api/v1/compile", json=payload, headers=headers)
    assert repeated.json()["result"]["task_id"] == task_id
    if saved:
        for override in ({"session-id": "cmp_other"}, {"loop_turn": 400}):
            changed = await client.post(
                "/api/v1/compile",
                json={**payload, "args": {**payload["args"], **override}},
                headers=headers,
            )
            assert changed.status_code == 409, changed.text
    other = await client.post(
        "/api/v1/compile",
        json={**inputs, "args": {"owner_user_id": "bob"}},
        headers=headers,
    )
    assert other.status_code == 202 and other.json()["result"]["task_id"] != task_id

    # Omitted and explicit self owners share one retry identity.
    own_ids = set()
    for args in ({}, {"owner_user_id": "executor"}):
        response = await client.post(
            "/api/v1/compile",
            json={**inputs, "args": args},
            headers={"Idempotency-Key": "compile-default-owner"},
        )
        assert response.status_code == 202, response.text
        own_ids.add(response.json()["result"]["task_id"])
    assert len(own_ids) == 1 and task_id not in own_ids

    foreign = RequestContext(user=UserIdentifier("another-account", "executor"), role=Role.USER)
    app.dependency_overrides[get_request_context] = lambda: foreign
    assert (await client.get(task_path)).status_code == 404


async def test_case_distinct_names_paginate(service, app, client, monkeypatch):
    await prepare(service, app, monkeypatch)
    names = ["研发-Research", "研发-research", "研发-周报"]
    for name in names:
        created = await client.post("/api/v1/compile/create", json={**INPUTS, "compile_name": name})
        assert created.status_code == 200, created.text
    first = (await client.get("/api/v1/compile/configs", params={"limit": 1})).json()["result"]
    assert [config["compile_name"] for config in first["configs"]] == names[:1]
    assert first["next_cursor"] == names[0]
    second = (
        await client.get(
            "/api/v1/compile/configs", params={"limit": 2, "cursor": first["next_cursor"]}
        )
    ).json()["result"]
    assert [config["compile_name"] for config in second["configs"]] == names[1:]
    assert second["next_cursor"] is None


async def test_run_pages_split_tied_creation_times(service, app, client, monkeypatch):
    """A task ID cursor splits runs with equal creation times without skipping the lookahead."""
    ctx, _ = await prepare(service, app, monkeypatch)
    store = service.compile.lifecycle.store
    owner = ctx.account_id, ctx.user.user_id
    name = await store.create(*owner, new_record(INPUTS), compile_name="wiki")
    ids = [f"cmp_{i:032x}" for i in range(5)]
    for i, created_at in ((2, 100), (0, 200), (4, 50), (1, 100), (3, 100)):
        status = "failed" if i == 0 else "completed"
        run = {"task_id": ids[i], "created_at": created_at, "status": status}
        await store.put_run(*owner, name, run)

    params = {"compile_name": name, "limit": 2}
    for expected, next_cursor in (([0, 3], ids[3]), ([2, 1], ids[1]), ([4], None)):
        response = await client.get("/api/v1/compile/runs", params=params)
        assert response.status_code == 200, response.text
        page = response.json()["result"]
        assert [run["task_id"] for run in page["runs"]] == [ids[i] for i in expected]
        assert page["next_cursor"] == next_cursor
        params["cursor"] = page["next_cursor"]

    params["cursor"] = f"cmp_{5:032x}"
    response = await client.get("/api/v1/compile/runs", params=params)
    assert response.status_code == 400 and "Run cursor does not exist" in response.text


async def test_configuration_list_page_order(service, app, monkeypatch):
    ctx, _ = await prepare(service, app, monkeypatch)
    store = service.compile.lifecycle.store
    for name, timestamp in (("alpha", None), ("beta", 100), ("gamma", 300)):
        record = new_record(INPUTS) | {"last_run_time": timestamp}
        await store.create(ctx.account_id, ctx.user.user_id, record, compile_name=name)
    first = await service.compile.list_configs(ctx, limit=2, cursor=None)
    second = await service.compile.list_configs(ctx, limit=2, cursor=first["next_cursor"])
    assert [config["compile_name"] for config in first["configs"]] == ["beta", "alpha"]
    assert [config["compile_name"] for config in second["configs"]] == ["gamma"]


@pytest.mark.parametrize("role", [Role.USER, Role.GLOBAL, Role.ROOT])
async def test_account_configuration_listing_requires_admin(service, app, client, role):
    ctx = RequestContext(user=service.user, role=role)
    app.dependency_overrides[get_request_context] = lambda: ctx
    response = await client.get("/api/v1/compile/configs", params={"scope": "account"})
    assert response.status_code == 403, response.text


@pytest.mark.parametrize("scope,role", [("user", Role.USER), ("account", Role.ADMIN)])
async def test_configuration_list_metadata_and_cross_user_paging(
    service, app, client, monkeypatch, scope, role
):
    ctx, _ = await prepare(service, app, monkeypatch)
    store = service.compile.lifecycle.store
    # Alice owns a configuration whose output is in Bob's private directory.
    for owner in ("alice", "bob"):
        record = new_record({**INPUTS, "to": "viking://user/bob/resources/wiki"})
        await store.create(ctx.account_id, owner, record, compile_name="team_compile")
    await store.create("foreign-account", "alice", new_record(INPUTS), compile_name="team_compile")
    async with store.edit(ctx.account_id, "alice", "team_compile") as record:
        record["updated_by"] = "editor"
        record["execution_context"]["executor"] = {"user_id": "global-executor"}
    actor = RequestContext(user=UserIdentifier(ctx.account_id, "alice"), role=role)
    app.dependency_overrides[get_request_context] = lambda: actor
    params = {"scope": scope, "compile_name": "team_compile", "limit": 1}
    response = await client.get("/api/v1/compile/configs", params=params)
    assert response.status_code == 200, response.text
    page = response.json()["result"]
    assert len(page["configs"]) == 1
    first = page["configs"][0]
    assert "conflict_num" not in first
    assert {key: first[key] for key in ("owner_user_id", "executor_user_id", "updated_by")} == {
        "owner_user_id": "alice",
        "executor_user_id": "global-executor",
        "updated_by": "editor",
    }
    assert "execution_context" not in first
    if scope == "user":
        assert page["next_cursor"] is None
    else:
        assert page["next_cursor"] is not None
        response = await client.get(
            "/api/v1/compile/configs", params={**params, "cursor": page["next_cursor"]}
        )
        assert response.status_code == 200, response.text
        page = response.json()["result"]
        assert len(page["configs"]) == 1
        second = page["configs"][0]
        assert second["owner_user_id"] == "bob" and second["updated_by"] == "bob"
        assert second["executor_user_id"] is None
        assert page["next_cursor"] is None


@pytest.mark.parametrize("endpoint", ["/api/v1/compile/create", "/api/v1/compile"])
async def test_compile_admission_rejects_invalid_inputs_before_publication(
    service, app, client, monkeypatch, endpoint
):
    ctx, runtime = await prepare(service, app, monkeypatch)
    inputs = SAVED_INPUTS if endpoint.endswith("/create") else INPUTS
    for target in (
        SOURCE,
        f"{SOURCE}/child",
        "viking://~/memories/experiences/project/",
        "viking://~/sessions/compile-out",
        "viking://~/privacy/compile-out",
        "viking://agent/custom/compile-out",
    ):
        response = await client.post(endpoint, json={**inputs, "to": target})
        assert response.status_code == 400, response.text
    service.fs.ensure_compile_target.assert_not_awaited()
    service.fs.ensure_compile_target.side_effect = UnavailableError("tags", "unavailable")
    response = await client.post(endpoint, json=inputs)
    assert response.status_code == 503, response.text
    monkeypatch.setattr(service.fs, "stat", AsyncMock(side_effect=NotFoundError(SOURCE, "file")))
    response = await client.post(endpoint, json=inputs)
    assert response.status_code == 404, response.text
    assert "The source directory is not found." in response.json()["error"]["message"]
    assert response.json()["error"]["details"]["resource"] == SOURCE
    assert not runtime.calls
    assert not [r async for r in service.compile.lifecycle.store.iter_records(ctx.account_id)]
    assert not await get_task_tracker().list_tasks(
        task_type="compile", account_id=ctx.account_id, user_id=ctx.user.user_id, limit=None
    )


@pytest.mark.parametrize(
    "role,method,status,code",
    [(role, None, None, "UNKNOWN") for role in (Role.USER, Role.ADMIN, Role.GLOBAL)]
    + [
        (Role.USER, "create", None, "UNAVAILABLE"),
        (Role.USER, "create", 503, "CompileDependencyFailed"),
        (Role.USER, "get", 404, "ResourceNotExist"),
        (Role.USER, "get", 429, "ModelRateLimited"),
        (Role.USER, "get", 202, "CompileDependencyFailed"),
        (Role.USER, "get", 200, "ModelRateLimited"),
        (Role.USER, "cancel", 424, "CompileDependencyFailed"),
        (Role.USER, "archive", None, None),
    ],
)
async def test_configuration_runs_full_isolation_and_failure_recovery(
    service, app, client, monkeypatch, role, method, status, code
):
    ensure_target = service.fs.ensure_compile_target
    runtime_client = service.compile._client
    ctx, runtime = await prepare(service, app, monkeypatch)
    ctx.role, ctx.group_ids = Role(role), ("reviewers",)
    commit = AsyncMock(wraps=service.viking_fs.commit)
    monkeypatch.setattr(service.viking_fs, "commit", commit)
    monkeypatch.setattr(service.fs, "ensure_compile_target", AsyncMock(wraps=ensure_target))
    service.fs.finalize_compile_directories.return_value = False
    owner = {"account_id": ctx.account_id, "user_id": ctx.user.user_id}
    store = service.compile.lifecycle.store
    tracker = get_task_tracker()

    inputs = {**SAVED_INPUTS, "to": TARGET.replace("_", " ")}
    create_started_at = time()
    created = await client.post("/api/v1/compile/create", json=inputs)
    create_finished_at = time()
    assert created.status_code == 200, created.text
    assert created.json()["result"] == {"compile_name": inputs["compile_name"]}
    compile_name = created.json()["result"]["compile_name"]
    state = await store.get(ctx.account_id, ctx.user.user_id, compile_name)
    assert state["to"] == TARGET
    assert not await service.viking_fs.exists(inputs["to"], ctx=ctx)
    created_at = state["task_first_create_time"]
    assert create_started_at <= created_at <= create_finished_at
    assert state["last_run_time"] is None
    assert await store.list_runs(ctx.account_id, ctx.user.user_id, compile_name) == []
    assert runtime.calls == []
    service.fs.ensure_compile_target.assert_awaited_once_with(TARGET, ctx)
    assert "conflict_num" not in state

    nested = await client.post("/api/v1/compile", json={**INPUTS, "to": TARGET + "/child"})
    assert nested.status_code == 409, nested.text
    assert "Choose another directory" in nested.json()["error"]["message"]
    assert runtime.calls == []

    async def execute(payload, key, *, archive_cancel=False):
        response = await client.post(
            "/api/v1/compile", json=payload, headers={"Idempotency-Key": key}
        )
        assert response.status_code == 202, response.text
        task_id = response.json()["result"]["task_id"]
        failure = method if runtime.status == "failed" else None
        cancelling = archive_cancel or failure == "cancel" or (failure == "get" and status == 429)
        if cancelling:
            await tracker.register_work(task_id, "compile", "ExternalTask", **owner)
            await tracker.start_work(task_id, "compile", **owner)

            async def request_stop(*args, **kwargs):
                stopped = await client.post(f"/api/v1/tasks/{task_id}/cancel")
                assert stopped.status_code == 200, stopped.text
                if failure == "get":
                    return cancelled
                if failure == "cancel":
                    raise asyncio.CancelledError()

            if archive_cancel:
                runtime.archive.side_effect = request_stop
            else:
                stop_at = runtime.get if failure == "cancel" else runtime.cancel
                stop_at.side_effect = request_stop
        with monkeypatch.context() as fault:
            if failure:
                if status is None:
                    request = AsyncMock(side_effect=httpx.ReadTimeout("submit timeout"))
                else:
                    body = {"error": {"code": code, "message": "Runtime request failed"}}
                    if status in (200, 202):
                        body.update(status="failed", stage="failed")
                    request = AsyncMock(return_value=httpx.Response(status, json=body))
                fault.setattr(httpx.AsyncHTTPTransport, "handle_async_request", request)
                fault.setattr(runtime, method, getattr(runtime_client(), method), raising=False)
            await service.compile._tasks.execute(task_id, **owner)
            if failure:
                request.assert_awaited_once()
        if cancelling:
            assert await tracker.is_cancellation_requested(task_id, **owner)
            await tracker.mark_work_done(task_id, "compile", **owner)
        for call in commit.await_args_list:
            executor = call.kwargs["ctx"]
            assert (executor.role, executor.group_ids, executor.bypass_acl) == (
                role,
                ctx.group_ids,
                False,
            )
        return await tracker.get(task_id, **owner)

    first = await execute({"compile_name": compile_name}, "compile-first-execution")
    assert first.status == "completed", first.error
    state = await store.get(ctx.account_id, ctx.user.user_id, compile_name)
    assert state["task_first_create_time"] == created_at
    assert state["last_run_time"] == first.created_at
    run = await store.get_run(ctx.account_id, ctx.user.user_id, compile_name, first.task_id)
    assert run["meta"]["mode"] == "full"
    assert run["actor"] == ctx.user.user_id
    assert state["execution_context"]["owner_user_id"] == ctx.user.user_id
    assert "conflict_num" not in state
    assert state["progress"]["source_commit"] == run["meta"]["start_snapshot"]
    assert runtime.calls[-1]["args"]["changes"]["execution"]["mode"] == "full"
    assert "compile" not in runtime.calls[-1]
    assert "compile_name" not in runtime.calls[-1]

    repeated = await execute({"compile_name": compile_name}, "compile-first-execution")
    assert repeated.task_id == first.task_id
    assert (await store.get(ctx.account_id, ctx.user.user_id, compile_name))[
        "last_run_time"
    ] == first.created_at
    assert len(runtime.calls) == 1

    added_source = SOURCE + "-added"
    await service.viking_fs.write_file(f"{added_source}/source.md", "source", ctx=ctx)
    update = CompileConfigUpdate(
        **inputs, auto_update=False, args={"model_name": "model-a"}, instruction="Summarize"
    )
    for sources in ([SOURCE, added_source], [SOURCE]):
        update.from_ = sources
        await service.compile.update_config(update, ctx)

    noop = await execute({"compile_name": compile_name}, "compile-noop-execution")
    assert noop.status == "completed", noop.error
    assert noop.task_id != first.task_id
    assert len(runtime.calls) == 1
    noop_run = await store.get_run(ctx.account_id, ctx.user.user_id, compile_name, noop.task_id)
    assert noop_run["result"]["completion_status"] == "noop"
    assert noop_run["meta"]["noop_reason"] == "no_changes"
    state = await store.get(ctx.account_id, ctx.user.user_id, compile_name)
    assert state["task_first_create_time"] == created_at
    assert state["last_run_time"] == noop.created_at
    assert state["last_triggered_slot"] is None
    assert state["args"] == noop_run["params"]["args"] == update.args
    assert state["instruction"] == noop_run["params"]["instruction"] == update.instruction

    forced = await execute(
        {"compile_name": compile_name, "args": {"is_full_mode": True}}, "compile-forced-full"
    )
    assert forced.status == "completed", forced.error
    assert len(runtime.calls) == 2
    assert "is_full_mode" not in runtime.calls[-1]["args"]
    plan = runtime.calls[-1]["args"]["changes"]
    assert plan["execution"]["mode"] == "full"

    await service.viking_fs.write_file(f"{SOURCE}/source.md", "updated", ctx=ctx)
    incremental = await execute({"compile_name": compile_name}, "compile-updated-source")
    assert incremental.status == "completed", incremental.error
    assert runtime.calls[-1]["args"]["changes"]["execution"]["mode"] == "incremental"
    assert runtime.calls[-1]["args"]["changes"]["base"] == plan["head"]

    state_before_full = await store.get(ctx.account_id, ctx.user.user_id, compile_name)
    assert set(state_before_full["progress"]) == {"source_commit", "processed_roots"}
    runs_before_full = await store.list_runs(ctx.account_id, ctx.user.user_id, compile_name)
    full = await execute({**INPUTS, "to": inputs["to"]}, "compile-full-execution")
    assert full.status == "completed", full.error
    assert runtime.calls[-1]["to"] == TARGET
    assert runtime.calls[-1]["args"]["changes"]["head"] is None
    assert runtime.calls[-1]["args"]["changes"]["execution"]["mode"] == "full"
    assert await store.get(ctx.account_id, ctx.user.user_id, compile_name) == state_before_full
    assert await store.list_runs(ctx.account_id, ctx.user.user_id, compile_name) == runs_before_full
    submissions = len(runtime.calls)
    repeated_full = await execute({**INPUTS, "to": inputs["to"]}, "compile-full-execution")
    assert repeated_full.task_id == full.task_id and len(runtime.calls) == submissions

    preserved = await service.fs.read(f"{TARGET}/page.md", ctx)
    await service.viking_fs.write_file(f"{SOURCE}/source.md", "another update", ctx=ctx)
    cancel_meta = {"token_usage": {"input_tokens": 31}, "model_id": "ep-test"}
    if method == "get":
        cancelled = CompileSessionStatus(status="cancelled", stage="cancelled", meta=cancel_meta)
        runtime.cancel = AsyncMock(return_value=cancelled)
    runtime.status = "completed" if method == "archive" else "failed"
    failed = await execute(
        {"compile_name": compile_name},
        "compile-failed-execution",
        archive_cancel=method == "archive",
    )
    expected_status = "cancelled" if method in {"cancel", "archive"} else "failed"
    assert failed.status == expected_status
    after_failure = await store.get(ctx.account_id, ctx.user.user_id, compile_name)
    assert after_failure["progress"] == state_before_full["progress"]
    assert after_failure["last_run_time"] == failed.created_at
    assert after_failure["last_task_id"] == failed.task_id
    assert after_failure["last_task_status"] == expected_status
    assert await service.fs.read(f"{TARGET}/page.md", ctx) == preserved
    assert not await service.viking_fs.exists(f"{TARGET}/partial.md", ctx=ctx)
    failed_run = await store.get_run(ctx.account_id, ctx.user.user_id, compile_name, failed.task_id)
    assert failed_run["status"] == expected_status
    assert failed_run["finished_at"] is not None and failed_run["meta"]["finish_snapshot"]
    if code and method != "cancel":
        assert "error_code" not in failed.meta and "error_code" not in failed_run["meta"]
        assert failed.result["code"] == failed_run["result"]["code"] == code
    if method == "get" and status == 200:
        runtime.cancel.assert_not_awaited()
        assert "Runtime request failed" in failed.error
    elif status is not None and method != "cancel":
        assert f"HTTP {status}" in failed.error and f"HTTP {status}" in failed_run["error"]
        if method == "get":
            runtime.cancel.assert_awaited_once()
            assert cancel_meta.items() <= failed_run["meta"].items()
    if method:
        runtime.archive.side_effect = None
        runtime.status, runtime.get.side_effect = "completed", None
        runtime.get.return_value = CompileSessionStatus(status="completed", stage="done")
        successor = await execute({"compile_name": compile_name}, "compile-after-runtime-failure")
        assert successor.status == "completed"
        assert await service.fs.read(f"{TARGET}/page.md", ctx) != preserved

    # Output history distinguishes the frozen run from later edits to this file and other files.
    uri = f"{TARGET}/page.md"
    await service.viking_fs.write_file(uri, "manual update", ctx=ctx)
    changed = await service.fs.commit(message="edit output", paths=[uri], ctx=ctx)
    unrelated = f"{TARGET}/other.md"
    await service.viking_fs.write_file(unrelated, "other file", ctx=ctx)
    await service.fs.commit(message="edit other file", paths=[unrelated], ctx=ctx)
    response = await client.get(
        f"/api/v1/compile/runs/{first.task_id}/outputs", params={"compile_name": compile_name}
    )
    assert response.status_code == 200, response.text
    (output,) = response.json()["result"]["outputs"]
    assert output["uri"] == uri
    assert output["snapshot_id"] == run["meta"]["finish_snapshot"]
    assert output["latest_snapshot_id"] == changed["commit_oid"]
    assert await service.fs.show(output["snapshot_id"], path=uri, ctx=ctx) == b"generated 1"
    assert (
        await service.fs.show(output["latest_snapshot_id"], path=uri, ctx=ctx) == b"manual update"
    )


@pytest.mark.parametrize("rule", [{"frequency": "daily", "hour": 10}, {"frequency": "weekly"}])
def test_omitted_schedule_fields_spread_across_plans(rule):
    slots = [parse_schedule(rule, ("account", "owner", str(i))) for i in range(100)]
    assert len({slot["minute"] for slot in slots}) > 1
    assert {slot["hour"] for slot in slots} == ({10} if "hour" in rule else set(range(4)))
    if rule["frequency"] == "weekly":
        assert {slot["weekday"] for slot in slots} == set(range(1, 8))


def test_calendar_slots_across_dst_and_missed_notifications():
    """New York skips 02:30 in March and repeats 01:30 in November."""
    rule = {"frequency": "daily", "hour": 2, "minute": 30, "timezone": "America/New_York"}
    first = "2026-03-07T02:30:00-05:00"
    gap = next_slot(rule, datetime.fromisoformat(first))
    assert gap.isoformat() == "2026-03-08T03:00:00-04:00"
    assert next_slot(rule, gap).isoformat() == "2026-03-09T02:30:00-04:00"
    record = {"auto_update": True, "update_schedule": rule, "next_triggered_slot": first}
    assert _due_slot(record, datetime.fromisoformat("2026-03-09T06:29:00+00:00")) == gap

    weekly = {**rule, "frequency": "weekly", "weekday": 7, "hour": 1}
    before = datetime.fromisoformat("2026-11-01T05:00:00+00:00")
    assert next_slot(weekly, before).isoformat() == "2026-11-01T01:30:00-04:00"
    repeated = datetime.fromisoformat("2026-11-01T06:15:00+00:00")
    assert next_slot(weekly, repeated).isoformat() == "2026-11-08T01:30:00-05:00"


def test_hourly_schedule_starts_at_next_matching_minute():
    rule = {"frequency": "hourly", "interval_hours": 5}
    key = ("account", "owner", "wiki")
    schedule = parse_schedule(rule, key)
    assert 0 <= schedule["minute"] <= 59 and parse_schedule(rule, key) == schedule
    for minute, hour in ((10, 10), (15, 11), (50, 11)):
        start = datetime(2026, 1, 1, 10, minute, tzinfo=TZ)
        assert next_slot({**rule, "minute": 15}, start) == start.replace(hour=hour, minute=15)


async def test_scheduled_execution_shares_entry_times_and_failed_slots(service, app, monkeypatch):
    ctx, _ = await prepare(service, app, monkeypatch)
    store = service.compile.lifecycle.store
    scheduler = CompileScheduler(service.compile, store)
    scheduler._expiry = SimpleNamespace(report=AsyncMock(), unregister=AsyncMock())
    scheduler.save_credential = AsyncMock(return_value={"ciphertext": "test"})
    executor = RequestContext(user=UserIdentifier(ctx.account_id, "executor"), role=Role.USER)
    scheduler._executor = AsyncMock(
        return_value=(executor, {"account_id": ctx.account_id, "user_id": executor.user.user_id})
    )
    service.compile.configure_scheduler(scheduler)
    rule = {"frequency": "daily", "hour": 10}
    result = await service.compile.create_compile_task(
        CompileCreateRequest.model_validate({**SAVED_INPUTS, "args": {"update_schedule": rule}}),
        ctx=ctx,
    )
    compile_name = result["compile_name"]
    before = await store.get(ctx.account_id, ctx.user.user_id, compile_name)
    assert before["execution_context"]["executor"]["user_id"] == ctx.user.user_id
    assert before["update_schedule"]["timezone"] == "Asia/Shanghai"
    due = datetime.fromisoformat(before["next_triggered_slot"])
    queue = SimpleNamespace(enqueue=AsyncMock(side_effect=[OSError("queue unavailable"), None]))
    with monkeypatch.context() as patch:
        patch.setattr("openviking.storage.queuefs.get_queue_manager", lambda: queue)
        with pytest.raises(OSError, match="queue unavailable"):
            await scheduler.trigger_if_due(ctx.account_id, ctx.user.user_id, compile_name, due)
        assert await store.get(ctx.account_id, ctx.user.user_id, compile_name) == before
        assert (
            await scheduler.trigger_if_due(ctx.account_id, ctx.user.user_id, compile_name, due)
            == "submitted"
        )
    first_delivery, retry = queue.enqueue.await_args_list
    assert first_delivery == retry
    after = await store.get(ctx.account_id, ctx.user.user_id, compile_name)
    assert after["task_first_create_time"] == before["task_first_create_time"]
    assert after["last_triggered_slot"] == due.isoformat()
    assert after["next_triggered_slot"] == (due + timedelta(days=1)).isoformat()
    runs = await store.list_runs(ctx.account_id, ctx.user.user_id, compile_name)
    assert len(runs) == 1 and runs[0]["meta"]["trigger"] == "initial"
    assert after["last_run_time"] == runs[0]["created_at"]
    assert after["last_task_id"] == runs[0]["task_id"]
    assert runs[0]["actor"] == executor.user.user_id
    assert await store.get(ctx.account_id, executor.user.user_id, compile_name) is None
    assert runs[0]["task_id"] == retry.args[1]["task_id"]
    async with store.edit(ctx.account_id, ctx.user.user_id, compile_name) as record:
        record["execution_context"]["executor"]["user_id"] = "replacement-user"
    with monkeypatch.context() as patch:
        patch.setattr(
            scheduler, "_executor", AsyncMock(side_effect=AssertionError("slot is complete"))
        )
        assert (
            await scheduler.trigger_if_due(
                ctx.account_id, ctx.user.user_id, compile_name, due + timedelta(hours=1)
            )
            == "not_due"
        )
    after = await store.get(ctx.account_id, ctx.user.user_id, compile_name)
    plan = {"frequency": "hourly", "interval_hours": 5, "minute": 15, "timezone": "Asia/Kathmandu"}
    other_owner = "another-owner"
    global_ctx = RequestContext(user=ctx.user, role=Role.GLOBAL)
    await service.compile.create_compile_task(
        CompileCreateRequest.model_validate(
            {
                **SAVED_INPUTS,
                "args": {"owner_user_id": other_owner, "update_schedule": plan},
            }
        ),
        ctx=global_ctx,
    )
    scheduled_identity = scheduler._expiry.report.await_args.args[0].identity
    assert scheduled_identity.user_id == other_owner
    scope = (ctx.account_id, other_owner, compile_name)
    other = await store.get(*scope)
    assert other["updated_by"] == other_owner
    # A callback 26 hours late claims the latest five-hour slot across midnight.
    first = datetime.fromisoformat(other["next_triggered_slot"])
    assert first.utcoffset() == timedelta(hours=5, minutes=45)
    assert await scheduler.trigger_if_due(*scope, first + timedelta(hours=26)) == "submitted"
    other = await store.get(*scope)
    assert other["last_triggered_slot"] == (first + timedelta(hours=25)).isoformat()
    assert other["next_triggered_slot"] == (first + timedelta(hours=30)).isoformat()
    other_runs = await store.list_runs(ctx.account_id, other_owner, compile_name)
    assert len(other_runs) == 1 and other_runs[0]["task_id"] != runs[0]["task_id"]
    assert other_runs[0]["actor"] == executor.user.user_id
    tracker = get_task_tracker()
    for task_id, user_id in (
        (runs[0]["task_id"], ctx.user.user_id),
        (other_runs[0]["task_id"], other_owner),
    ):
        assert await tracker.get(task_id, account_id=ctx.account_id, user_id=user_id) is not None
    scope = (ctx.account_id, ctx.user.user_id, compile_name)
    await tracker.start(runs[0]["task_id"], ctx.account_id, ctx.user.user_id)
    for _ in range(2):
        due += timedelta(days=1)
        assert await scheduler.trigger_if_due(*scope, due) == "skipped"
        next_due = due + timedelta(days=1)
        after["next_triggered_slot"] = next_due.isoformat()
        assert await store.get(*scope) == after
        assert scheduler._expiry.report.await_args.args[0].due_at_ms == int(
            next_due.timestamp() * 1000
        )
    assert await store.list_runs(*scope) == runs
    await tracker.complete(runs[0]["task_id"], {}, ctx.account_id, ctx.user.user_id)
    due += timedelta(days=1)
    with monkeypatch.context() as patch:
        patch.setattr(
            service.compile,
            "create",
            AsyncMock(side_effect=UnavailableError("compile", "queue unavailable")),
        )
        with pytest.raises(UnavailableError):
            await scheduler.trigger_if_due(*scope, due)
    assert await store.get(*scope) == after
    assert await scheduler.trigger_if_due(*scope, due) == "submitted"
    update = CompileConfigUpdate.model_validate(
        {**SAVED_INPUTS, "auto_update": False, "args": {"owner_user_id": other_owner}}
    )
    saved = await service.compile.update_config(update, global_ctx)
    assert saved["update_schedule"] == plan
    disabled = await store.get(ctx.account_id, other_owner, compile_name)
    assert disabled["execution_context"]["executor"]["user_id"] == ctx.user.user_id
    assert disabled["execution_context"]["credential"] is disabled["next_triggered_slot"] is None
    scheduler._expiry.unregister.assert_awaited_with(scheduled_identity)

    # Re-enabling with a daily rule inherits the hourly plan's zone until explicitly changed.
    for schedule, zone, offset in [
        (rule, plan["timezone"], first.utcoffset()),
        ({**rule, "timezone": "UTC"}, "UTC", timedelta()),
    ]:
        change = CompileConfigUpdate(
            **SAVED_INPUTS, args=update.args, auto_update=True, update_schedule=schedule
        )
        saved = await service.compile.update_config(change, global_ctx)
        assert saved["update_schedule"]["timezone"] == zone
        due = datetime.fromisoformat(saved["next_triggered_slot"])
        assert due.hour == rule["hour"] and due.utcoffset() == offset
        assert scheduler._expiry.report.await_args.args[0].due_at_ms == int(due.timestamp() * 1000)


async def test_configuration_update_preserves_times_and_retry_payload(service, app, monkeypatch):
    ctx, _ = await prepare(service, app, monkeypatch)
    store = service.compile.lifecycle.store
    compile_name = (
        await service.compile.create_compile_task(
            CompileCreateRequest.model_validate(SAVED_INPUTS), ctx=ctx
        )
    )["compile_name"]
    created_at = (await store.get(ctx.account_id, ctx.user.user_id, compile_name))[
        "task_first_create_time"
    ]
    request = CompileRequest(compile_name=compile_name)
    task = await service.compile.create(
        request, ctx=ctx, connection={}, idempotency_key="compile-frozen-config"
    )
    async with store.edit(ctx.account_id, ctx.user.user_id, compile_name) as record:
        record["progress"] = {"source_commit": "old-success"}
    source = SOURCE + "-updated"
    await service.viking_fs.write_file(f"{source}/source.md", "source", ctx=ctx)
    stat = AsyncMock(wraps=service.viking_fs.stat)
    monkeypatch.setattr(service.viking_fs, "stat", stat)
    await service.compile.update_config(
        CompileConfigUpdate.model_validate(
            {
                "compile_name": compile_name,
                "from": [SOURCE, source],
                "to": TARGET,
                "skill": "viking://system/compile/example-skills/daily-report",
                "instruction": "changed",
                "auto_update": False,
                "updated_by": "bob",
            }
        ),
        ctx,
    )
    updated = await store.get(ctx.account_id, ctx.user.user_id, compile_name)
    assert updated["updated_by"] == "bob"
    assert updated["execution_context"]["executor"]["user_id"] == ctx.user.user_id
    assert updated["task_first_create_time"] == created_at
    assert updated["last_run_time"] == task.created_at
    assert updated["last_task_id"] == task.task_id
    assert updated["progress"] == {"source_commit": "old-success"}
    assert "conflict_num" not in updated
    assert updated["to"] == TARGET
    assert updated["from"] == [SOURCE, source]
    assert updated["skill"] == "viking://system/compile/example-skills/daily-report"
    # Only the added source is revalidated; the unchanged source is reused.
    checked = [call.args[0] for call in stat.await_args_list if call.args]
    assert source in checked and SOURCE not in checked
    changed = CompileConfigUpdate.model_validate(
        {**INPUTS, "compile_name": compile_name, "auto_update": False}
    )
    changed.to = "viking://resources/new-target"
    await service.compile.update_config(changed, ctx)
    switched = await store.get(ctx.account_id, ctx.user.user_id, compile_name)
    assert switched["to"] == "viking://resources/new-target"
    # A different output directory invalidates the incremental baseline.
    assert switched["progress"] == {}
    assert any(
        call.args[0] == "viking://resources/new-target"
        for call in service.fs.ensure_compile_target.await_args_list
    )
    # Invocation timestamps are still preserved across the target switch.
    assert switched["task_first_create_time"] == created_at
    assert switched["last_run_time"] == task.created_at
    recovered = await service.compile.create(
        request, ctx=ctx, connection={}, idempotency_key="compile-frozen-config"
    )
    assert recovered.task_id == task.task_id
    run = await store.get_run(ctx.account_id, ctx.user.user_id, compile_name, task.task_id)
    assert run["params"]["instruction"] is None


@pytest.mark.parametrize(
    "private_args",
    [
        {"api_key": "private-secret", "model": "example"},
        {"provider": {"api_key": "private-secret", "model": "example"}},
        {"providers": [{"user_key": "private-secret", "name": "example"}]},
    ],
)
async def test_configuration_private_args_round_trip_and_update(
    service, app, monkeypatch, private_args
):
    ctx, _ = await prepare(service, app, monkeypatch)
    compile_name = (
        await service.compile.create_compile_task(
            CompileCreateRequest.model_validate({**SAVED_INPUTS, "args": private_args}), ctx=ctx
        )
    )["compile_name"]
    store = service.compile.lifecycle.store
    state = await store.get(ctx.account_id, ctx.user.user_id, compile_name)
    public = await service.compile.get_config(compile_name, ctx)
    assert "private-secret" not in json.dumps(state)
    assert "private-secret" not in json.dumps(public)
    async with store.edit(ctx.account_id, ctx.user.user_id, compile_name) as record:
        record["progress"] = {"source_commit": "successful-baseline"}

    for args in (public["args"], private_args):
        await service.compile.update_config(
            CompileConfigUpdate.model_validate(
                {
                    **INPUTS,
                    "compile_name": compile_name,
                    "args": args,
                    "auto_update": False,
                }
            ),
            ctx,
        )
        updated = await store.get(ctx.account_id, ctx.user.user_id, compile_name)
        assert updated["progress"] == {"source_commit": "successful-baseline"}
        assert (
            updated["execution_context"]["private_args"]
            == state["execution_context"]["private_args"]
        )

    task = await service.compile.create(
        CompileRequest(compile_name=compile_name), connection={}, ctx=ctx
    )
    auth = await service.compile._tasks._task_auth(task.task_id, ctx.account_id, ctx.user.user_id)
    assert (
        service.compile._merge_args(task.meta["request"], auth["external_request_private"])
        == private_args
    )
    run = await store.get_run(ctx.account_id, ctx.user.user_id, compile_name, task.task_id)
    assert "private-secret" not in json.dumps(run)
    if "provider" in private_args:
        with pytest.raises(InvalidArgumentError, match="resubmitting"):
            await service.compile.update_config(
                CompileConfigUpdate.model_validate(
                    {
                        **INPUTS,
                        "compile_name": compile_name,
                        "auto_update": False,
                        "args": {"provider": {"model": "different"}},
                    }
                ),
                ctx,
            )


async def test_owned_run_metadata_and_output_permissions(service, app, client, monkeypatch):
    ctx, _ = await prepare(service, app, monkeypatch)
    compiler = service.compile
    store = compiler.lifecycle.store
    name = SAVED_INPUTS["compile_name"]
    await client.post("/api/v1/compile/create", json=SAVED_INPUTS)
    task = await compiler.create(CompileRequest(compile_name=name), connection={}, ctx=ctx)
    monkeypatch.setattr(service.viking_fs, "_can_access_many", AsyncMock(return_value={}))

    config = await compiler.get_config(name, ctx)
    run = await compiler.get_run(name, task.task_id, ctx)
    assert run == await store.get_run(ctx.account_id, ctx.user.user_id, name, task.task_id)
    history = await compiler.list_runs(name, ctx, limit=20, cursor=None)
    assert config["to"] == TARGET
    assert config["last_task_id"] == task.task_id
    assert history["runs"] == [run]

    for start, finish in ((None, "head"), ("base", None), ("base", "head")):
        run["meta"].update(start_snapshot=start, finish_snapshot=finish)
        await compiler.lifecycle.store.put_run(ctx.account_id, ctx.user.user_id, name, run)
        response = await client.get(
            f"/api/v1/compile/runs/{task.task_id}/outputs", params={"compile_name": name}
        )
        if start and finish:
            assert response.status_code == 403
        else:
            assert response.json()["result"] == {"outputs": [], "next_cursor": None}


@pytest.mark.parametrize(
    "target,nested", [(TARGET, TARGET + "/child"), (TARGET + "/child", TARGET)]
)
async def test_pending_compile_target_survives_tag_retry(service, monkeypatch, target, nested):
    ctx = RequestContext(user=service.user, role=Role.ROOT)
    ensure = service.fs.ensure_compile_target
    queue = get_queue_manager().get_queue("CompileTargetTag")
    deliveries = []

    async def capture(enqueue_ctx):
        deliveries.append(dict(enqueue_ctx.payload))
        enqueue_ctx.committed = True
        return str(len(deliveries))

    monkeypatch.setattr(queue, "_enqueue", capture)
    monkeypatch.setattr(
        "openviking.storage.queuefs.compile_target_tag_processor.sleep", AsyncMock()
    )
    monkeypatch.setattr(
        service.fs, "finalize_compile_directories", AsyncMock(side_effect=[True, False, True])
    )
    try:
        await asyncio.gather(ensure(target, ctx), ensure(target + "/", ctx))
        first, second = deliveries
        assert first["target_lock"]["holder_id"] != second["target_lock"]["holder_id"]
        assert (await queue.process_dequeued(first)).outcome is ProcessOutcome.SUCCESS
        assert (await queue.process_dequeued(second)).outcome is ProcessOutcome.REQUEUED

        with pytest.raises(ResourceBusyError, match="Choose another directory"):
            await asyncio.wait_for(ensure(nested, ctx), timeout=1.75)
        retry = deliveries[2]
        assert retry["_task_work_id"] == second["_task_work_id"]
        assert (await queue.process_dequeued(retry)).outcome is ProcessOutcome.SUCCESS
        await ensure(nested, ctx)
    finally:
        worker = CompileTargetTagProcessor(service.fs)
        for delivery in deliveries:
            await worker.on_cancelled(delivery)


async def test_failed_tag_enqueue_releases_compile_target(service, monkeypatch):
    ctx = RequestContext(user=service.user, role=Role.ROOT)
    queue = get_queue_manager().get_queue("CompileTargetTag")
    monkeypatch.setattr(queue, "_enqueue", AsyncMock(side_effect=OSError("queue unavailable")))
    with pytest.raises(OSError, match="queue unavailable"):
        await service.fs.ensure_compile_target(TARGET, ctx)
    requests, _ = service.fs._compile_target_lock_scope(TARGET, ctx)
    assert not await service.viking_fs._async_agfs.pathlock_is_locked(requests[0]["path"])
