# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

"""Tests for session endpoints."""

import asyncio
import base64
import hashlib
import json
import re
from unittest.mock import patch

import httpx
import pytest

from openviking.message import ImagePart, Message, TextPart
from openviking.server.app import create_app
from openviking.server.config import (
    ServerConfig,
    ToolOutputExternalizationConfig,
)
from openviking.server.dependencies import set_service
from openviking.server.identity import RequestContext, Role
from openviking.server.routers import sessions as sessions_router
from openviking.session.auto_commit_policy import MAX_PENDING_TOKEN_THRESHOLD, AutoCommitPolicy
from openviking.session.session import Session
from openviking_cli.session.user_id import UserIdentifier
from openviking_cli.utils.config import OPENVIKING_CONFIG_ENV
from openviking_cli.utils.config.memory_config import SessionAutoCommitConfig
from openviking_cli.utils.config.open_viking_config import OpenVikingConfigSingleton
from tests.utils.mock_agfs import MockLocalAGFS

DEFAULT_USER = UserIdentifier.the_default_user()
TEST_ROOT_KEY = "root-secret-key-for-session-tests"
_UNSET = object()


def _message_request(
    role: str,
    *,
    content: str | None = None,
    parts: list[dict] | None = None,
    peer_id: object = _UNSET,
) -> dict:
    payload = {"role": role}
    if content is not None:
        payload["content"] = content
    if parts is not None:
        payload["parts"] = parts
    if peer_id is not _UNSET and peer_id is not None:
        payload["peer_id"] = peer_id
    return payload


@pytest.fixture(autouse=True)
def _configure_test_env(monkeypatch, tmp_path):
    config_path = tmp_path / "ov.conf"
    config_path.write_text(
        json.dumps(
            {
                # Session endpoint tests use an AGFS mock without leader leases.
                "enable_watch_scheduler": False,
                "storage": {
                    "workspace": str(tmp_path / "workspace"),
                    "agfs": {"backend": "local"},
                    "vectordb": {"backend": "local"},
                },
                "vlm": {"provider": "openai", "model": "test-vlm", "api_key": "unused"},
                "embedding": {
                    "dense": {
                        "provider": "openai",
                        "model": "test-embedder",
                        "api_base": "http://127.0.0.1:11434/v1",
                        "dimension": 1024,
                    }
                },
                "encryption": {"enabled": False},
            }
        ),
        encoding="utf-8",
    )

    mock_agfs = MockLocalAGFS(root_path=tmp_path / "mock_agfs_root")

    monkeypatch.setenv(OPENVIKING_CONFIG_ENV, str(config_path))
    OpenVikingConfigSingleton.reset_instance()

    with patch("openviking.utils.agfs_utils.create_agfs_client", return_value=mock_agfs):
        yield

    OpenVikingConfigSingleton.reset_instance()


async def _wait_for_task(client: httpx.AsyncClient, task_id: str, timeout: float = 10.0):
    for _ in range(int(timeout / 0.1)):
        resp = await client.get(f"/api/v1/tasks/{task_id}")
        if resp.status_code == 200:
            task = resp.json()["result"]
            if task["status"] in ("completed", "failed"):
                return task
        await asyncio.sleep(0.1)
    raise TimeoutError(f"Task {task_id} did not complete within {timeout}s")


async def _archive_marker_exists(session, archive_uri: str, name: str) -> bool:
    return await session._viking_fs.exists(f"{archive_uri}/{name}", ctx=session.ctx)


async def test_create_session(client: httpx.AsyncClient, service):
    headers = {"X-OpenViking-Account": "session-only", "X-OpenViking-User": "alice"}
    ctx = RequestContext(user=UserIdentifier("session-only", "alice"), role=Role.ROOT)
    resp = await client.post("/api/v1/sessions", json={}, headers=headers)
    assert resp.status_code == 200
    body = resp.json()
    assert body["status"] == "ok"
    assert "session_id" in body["result"]
    assert {
        entry["name"] for entry in await service.viking_fs.ls("viking://user/alice", ctx=ctx)
    } == {"sessions"}
    session_id = body["result"]["session_id"]
    assert (
        await service.viking_fs.read_file(
            f"viking://user/alice/sessions/{session_id}/messages.jsonl", ctx=ctx
        )
        == ""
    )
    retrieved = await client.get(f"/api/v1/sessions/{session_id}", headers=headers)
    assert retrieved.status_code == 200
    assert retrieved.json()["result"]["session_id"] == session_id
    expected_uri = f"viking://user/alice/sessions/{session_id}"
    assert retrieved.json()["result"]["uri"] == body["result"]["uri"] == expected_uri
    listed = await client.get("/api/v1/sessions", headers=headers)
    assert listed.status_code == 200, listed.text
    assert [(item["session_id"], item["uri"]) for item in listed.json()["result"]] == [
        (session_id, expected_uri)
    ]


@pytest.mark.parametrize("artifact", ["empty", "recall_ledger", "meta"])
async def test_add_message_repairs_session_directory_without_live_messages(
    client: httpx.AsyncClient,
    service,
    artifact: str,
):
    session_id = f"{artifact}-only-session"
    ctx = RequestContext(user=DEFAULT_USER, role=Role.ROOT)
    ledger_uri = f"viking://user/default/sessions/{session_id}/.recall_log.json"
    meta_uri = f"viking://user/default/sessions/{session_id}/.meta.json"
    await service.viking_fs.mkdir(
        f"viking://user/default/sessions/{session_id}",
        exist_ok=True,
        ctx=ctx,
    )
    if artifact == "recall_ledger":
        await service.viking_fs.write_file(
            uri=ledger_uri,
            content=json.dumps({"version": 1, "updated_turn": 0, "entries": {}}),
            ctx=ctx,
        )
    elif artifact == "meta":
        meta = service.sessions.session(ctx, session_id).meta.to_dict()
        meta["last_commit_at"] = "preserve-existing-meta"
        await service.viking_fs.write_file(
            uri=meta_uri,
            content=json.dumps(meta),
            ctx=ctx,
        )

    resp = await client.post(
        f"/api/v1/sessions/{session_id}/messages",
        json=_message_request("user", content="first captured message"),
    )

    assert resp.status_code == 200
    assert resp.json()["result"]["message_count"] == 1
    messages = await service.viking_fs.read_file(
        f"viking://user/default/sessions/{session_id}/messages.jsonl",
        ctx=ctx,
    )
    assert "first captured message" in messages
    assert await service.viking_fs.exists(ledger_uri, ctx=ctx) is (artifact == "recall_ledger")
    persisted_meta = json.loads(await service.viking_fs.read_file(meta_uri, ctx=ctx))
    if artifact == "meta":
        assert persisted_meta["last_commit_at"] == "preserve-existing-meta"


async def test_partial_session_remains_visible_and_deletable(
    client: httpx.AsyncClient,
    service,
):
    session_id = "partial-session-lifecycle"
    ctx = RequestContext(user=DEFAULT_USER, role=Role.ROOT)
    session_uri = f"viking://user/default/sessions/{session_id}"
    await service.viking_fs.mkdir(session_uri, exist_ok=True, ctx=ctx)

    get_resp = await client.get(f"/api/v1/sessions/{session_id}")
    assert get_resp.status_code == 200
    assert get_resp.json()["result"]["message_count"] == 0

    duplicate = await client.post("/api/v1/sessions", json={"session_id": session_id})
    assert duplicate.status_code == 409

    delete_resp = await client.delete(f"/api/v1/sessions/{session_id}")
    assert delete_resp.status_code == 200
    assert not await service.viking_fs.exists(session_uri, ctx=ctx)


async def test_add_message_recovers_after_interrupted_session_initialization(
    client: httpx.AsyncClient,
    service,
    monkeypatch,
):
    session_id = "interrupted-initialization"
    ctx = RequestContext(user=DEFAULT_USER, role=Role.ROOT)
    session_uri = f"viking://user/default/sessions/{session_id}"
    original_write_file = service.viking_fs.write_file
    failed_once = False

    async def fail_first_message_file(uri, content, **kwargs):
        nonlocal failed_once
        if uri == f"{session_uri}/messages.jsonl" and not failed_once:
            failed_once = True
            raise OSError("simulated initialization interruption")
        return await original_write_file(uri, content, **kwargs)

    monkeypatch.setattr(service.viking_fs, "write_file", fail_first_message_file)
    first = await client.post(
        f"/api/v1/sessions/{session_id}/messages",
        json=_message_request("user", content="first attempt"),
    )
    assert first.status_code == 500
    assert await service.viking_fs.exists(session_uri, ctx=ctx)
    assert not await service.viking_fs.exists(f"{session_uri}/messages.jsonl", ctx=ctx)

    second = await client.post(
        f"/api/v1/sessions/{session_id}/messages",
        json=_message_request("user", content="second attempt"),
    )
    assert second.status_code == 200
    assert second.json()["result"]["message_count"] == 1
    messages = await service.viking_fs.read_file(f"{session_uri}/messages.jsonl", ctx=ctx)
    assert "second attempt" in messages


async def test_get_session_context(client: httpx.AsyncClient):
    create_resp = await client.post("/api/v1/sessions", json={})
    session_id = create_resp.json()["result"]["session_id"]

    await client.post(
        f"/api/v1/sessions/{session_id}/messages",
        json=_message_request("user", content="Current live message"),
    )

    resp = await client.get(f"/api/v1/sessions/{session_id}/context")
    assert resp.status_code == 200
    body = resp.json()
    assert body["status"] == "ok"
    assert body["result"]["latest_archive_overview"] == ""
    assert body["result"]["pre_archive_abstracts"] == []
    assert [m["parts"][0]["text"] for m in body["result"]["messages"]] == ["Current live message"]


async def test_get_session_context_rejects_negative_token_budget(client: httpx.AsyncClient):
    resp = await client.get("/api/v1/sessions/any-session/context?token_budget=-1")

    assert resp.status_code == 400
    body = resp.json()
    assert body["status"] == "error"
    assert body["error"]["code"] == "INVALID_ARGUMENT"
    assert body["error"]["details"] == {"field": "token_budget", "value": -1}


async def test_tool_result_externalization_read_and_search(client: httpx.AsyncClient, service):
    session_id = "tool-result-api-session"
    raw = "alpha\n" + ("needle-" * 4000) + "\nomega"

    resp = await client.post(
        f"/api/v1/sessions/{session_id}/messages",
        json=_message_request(
            "user",
            parts=[
                {
                    "type": "tool",
                    "tool_id": "call_api",
                    "tool_name": "read_file",
                    "tool_output": raw,
                    "tool_status": "completed",
                }
            ],
        ),
    )
    assert resp.status_code == 200

    context_resp = await client.get(f"/api/v1/sessions/{session_id}/context")
    assert context_resp.status_code == 200
    session_resp = await client.get(f"/api/v1/sessions/{session_id}")
    session_uri = session_resp.json()["result"]["uri"]
    part = context_resp.json()["result"]["messages"][0]["parts"][0]
    assert part["tool_output_truncated"] is True
    assert part["tool_output_ref"].startswith(f"{session_uri}/tool-results/")
    assert raw not in part["tool_output"]
    assert "kind: text" in part["tool_output"]
    assert "openviking_tool_result_search" in part["tool_output"]

    ctx = RequestContext(user=DEFAULT_USER, role=Role.ROOT)
    await service.viking_fs.write_file(f"{session_uri}/messages.jsonl", "invalid JSONL", ctx=ctx)

    tool_result_id = part["tool_output_ref"].rsplit("/", 1)[-1]
    read_resp = await client.get(
        f"/api/v1/sessions/{session_id}/tool-results/{tool_result_id}?offset=0&limit=-1"
    )
    assert read_resp.status_code == 200
    read_body = read_resp.json()["result"]
    assert read_body["content"] == raw
    assert read_body["offset_unit"] == "unicode_code_point"
    assert read_body["metadata"]["synopsis_kind"] == "text"
    assert read_body["metadata"]["synopsis"]["kind"] == "text"

    list_resp = await client.get(f"/api/v1/sessions/{session_id}/tool-results")
    assert list_resp.status_code == 200
    listed = list_resp.json()["result"]["tool_results"]
    assert len(listed) == 1
    assert listed[0]["tool_result_id"] == tool_result_id
    assert listed[0]["synopsis_kind"] == "text"
    assert listed[0]["synopsis"]["kind"] == "text"

    search_resp = await client.get(
        f"/api/v1/sessions/{session_id}/tool-results/{tool_result_id}/search",
        params={"q": "needle", "limit": 1, "context_chars": 5},
    )
    assert search_resp.status_code == 200
    matches = search_resp.json()["result"]["matches"]
    assert len(matches) == 1
    assert matches[0]["offset_unit"] == "unicode_code_point"
    assert "needle" in matches[0]["snippet"]


async def test_tool_result_externalization_respects_server_config_disabled(service):
    from openviking.server.auth.plugins import DevAuthPlugin

    app = create_app(
        config=ServerConfig(
            tool_output_externalization=ToolOutputExternalizationConfig(enabled=False)
        ),
        service=service,
    )
    set_service(service)
    # ASGITransport does not run the application lifespan that normally
    # initializes the configured auth plugin.
    app.state.auth_plugin = DevAuthPlugin()

    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
        session_id = "tool-result-disabled-session"
        raw = "disabled-" * 4000

        resp = await client.post(
            f"/api/v1/sessions/{session_id}/messages",
            json=_message_request(
                "user",
                parts=[
                    {
                        "type": "tool",
                        "tool_id": "call_disabled",
                        "tool_name": "read_file",
                        "tool_output": raw,
                        "tool_status": "completed",
                    }
                ],
            ),
        )
        assert resp.status_code == 200

        context_resp = await client.get(f"/api/v1/sessions/{session_id}/context")
        assert context_resp.status_code == 200
        part = context_resp.json()["result"]["messages"][0]["parts"][0]
        assert part["tool_output"] == raw
        assert "tool_output_ref" not in part
        assert "tool_output_truncated" not in part


async def test_get_session_context_includes_incomplete_archive_messages(
    client: httpx.AsyncClient, service
):
    create_resp = await client.post("/api/v1/sessions", json={})
    session_id = create_resp.json()["result"]["session_id"]

    ctx = RequestContext(user=DEFAULT_USER, role=Role.ROOT)
    session = service.sessions.session(ctx, session_id)
    archived = Message(
        id="archived-user",
        role="user",
        parts=[TextPart("Archived seed")],
        peer_id=DEFAULT_USER.user_id,
    )
    archive_uri = f"{session.uri}/history/archive_001"
    await session._viking_fs.write_file(
        uri=f"{archive_uri}/messages.jsonl",
        content=archived.to_jsonl() + "\n",
        ctx=ctx,
    )
    await session._viking_fs.write_file(
        uri=f"{archive_uri}/.done",
        content=json.dumps({"enable_working_memory": False}),
        ctx=ctx,
    )
    pending_messages = [
        Message(
            id="pending-user",
            role="user",
            parts=[TextPart("Pending user message")],
            peer_id=DEFAULT_USER.user_id,
        ),
        Message(
            id="pending-assistant",
            role="assistant",
            parts=[TextPart("Pending assistant response")],
            peer_id="assistant-default",
        ),
    ]
    await session._viking_fs.write_file(
        uri=f"{session.uri}/history/archive_002/messages.jsonl",
        content="\n".join(msg.to_jsonl() for msg in pending_messages) + "\n",
        ctx=session.ctx,
    )

    await client.post(
        f"/api/v1/sessions/{session_id}/messages",
        json=_message_request("user", content="Current live message"),
    )

    resp = await client.get(f"/api/v1/sessions/{session_id}/context")
    assert resp.status_code == 200
    body = resp.json()
    assert [m["parts"][0]["text"] for m in body["result"]["messages"]] == [
        "Pending user message",
        "Pending assistant response",
        "Current live message",
    ]


async def test_get_session_context_stops_at_newest_failed_archive(
    client: httpx.AsyncClient, service
):
    """The read path stops at the newest terminal archive.

    Archive history grows without bound, so ``get_session_context`` no longer
    walks it. A newest ``.failed.json`` therefore contributes no overview and no
    replayed raw messages; the raw file stays durable and Phase 2 roll-forward
    still absorbs it. This is a deliberate deviation from the RFC #3330
    ``logical live`` formula.
    """
    create_resp = await client.post("/api/v1/sessions", json={})
    session_id = create_resp.json()["result"]["session_id"]

    await client.post(
        f"/api/v1/sessions/{session_id}/messages",
        json=_message_request("user", content="Archived seed"),
    )
    commit_resp = await client.post(f"/api/v1/sessions/{session_id}/commit")
    assert commit_resp.status_code == 200

    ctx = RequestContext(user=UserIdentifier.the_default_user(), role=Role.ROOT)
    session = service.sessions.session(ctx, session_id)
    await session.load()
    failed_messages = [
        Message(
            id="failed-user",
            role="user",
            parts=[TextPart("Failed archive message")],
            peer_id=DEFAULT_USER.user_id,
        )
    ]
    failed_archive_uri = f"{session.uri}/history/archive_002"
    await session._viking_fs.write_file(
        uri=f"{failed_archive_uri}/messages.jsonl",
        content="\n".join(msg.to_jsonl() for msg in failed_messages) + "\n",
        ctx=session.ctx,
    )
    await session._viking_fs.write_file(
        uri=f"{failed_archive_uri}/.failed.json",
        content=json.dumps({"stage": "memory_extraction", "error": "synthetic"}),
        ctx=session.ctx,
    )

    await client.post(
        f"/api/v1/sessions/{session_id}/messages",
        json=_message_request("user", content="Current live message"),
    )

    resp = await client.get(f"/api/v1/sessions/{session_id}/context")
    assert resp.status_code == 200
    body = resp.json()
    assert [m["parts"][0]["text"] for m in body["result"]["messages"]] == [
        "Current live message",
    ]
    assert body["result"]["stats"]["failedArchives"] == 1

    # The failed archive's raw messages are still durable on disk.
    raw = await session._archives.read_messages(failed_archive_uri)
    assert [message.content for message in raw] == ["Failed archive message"]


async def test_direct_session_add_message_records_last_message_at(service):
    session = await service.sessions.get(
        "direct-last-message-at-session",
        RequestContext(user=DEFAULT_USER, role=Role.ROOT),
        auto_create=True,
    )
    assert session.meta.last_message_at == ""

    await session.add_message_async("user", [TextPart("Hello, world!")])

    assert session.meta.last_message_at


async def test_session_initialization_preserves_concurrent_message(
    client: httpx.AsyncClient,
    service,
    monkeypatch,
):
    session_id = "concurrent-initialization"
    ctx = RequestContext(user=DEFAULT_USER, role=Role(Role.ROOT))
    session_uri = f"viking://user/default/sessions/{session_id}"
    initial_meta_ready = asyncio.Event()
    finish_initialization = asyncio.Event()
    append_started = asyncio.Event()
    original_write = service.viking_fs.write_file
    original_append = Session._append_messages_authoritatively

    async def pause_initial_meta(uri, content, **kwargs):
        if uri == f"{session_uri}/.meta.json" and not json.loads(content)["message_count"]:
            initial_meta_ready.set()
            await finish_initialization.wait()
        return await original_write(uri, content, **kwargs)

    async def append(self, messages):
        if self.session_id == session_id:
            append_started.set()
        return await original_append(self, messages)

    monkeypatch.setattr(service.viking_fs, "write_file", pause_initial_meta)
    monkeypatch.setattr(Session, "_append_messages_authoritatively", append)
    create_task = asyncio.create_task(
        client.post("/api/v1/sessions", json={"session_id": session_id})
    )
    message_task = None
    try:
        await asyncio.wait_for(initial_meta_ready.wait(), timeout=5)
        message_task = asyncio.create_task(
            client.post(
                f"/api/v1/sessions/{session_id}/messages",
                json={"role": "user", "content": "message during initialization"},
            )
        )
        await asyncio.wait_for(append_started.wait(), timeout=5)
        # Without the session lock the append finishes before the initial meta
        # overwrites it. With the lock it waits for initialization to finish.
        await asyncio.wait({message_task}, timeout=1)
    finally:
        finish_initialization.set()
        tasks = [task for task in (create_task, message_task) if task is not None]
        responses = await asyncio.wait_for(asyncio.gather(*tasks), timeout=5)

    assert all(response.status_code == 200 for response in responses)
    meta = json.loads(await service.viking_fs.read_file(f"{session_uri}/.meta.json", ctx=ctx))
    messages = await service.viking_fs.read_file(f"{session_uri}/messages.jsonl", ctx=ctx)
    assert [json.loads(line)["parts"][0]["text"] for line in messages.splitlines()] == [
        "message during initialization"
    ]
    assert meta["message_count"] == 1
    assert meta["pending_tokens"] > 0
    assert meta["last_message_at"]


async def test_concurrent_create_with_explicit_id_has_single_winner(
    client: httpx.AsyncClient,
    monkeypatch,
):
    session_id = "concurrent-explicit-create"
    request_count = 8
    ready_count = 0
    ready_lock = asyncio.Lock()
    all_ready = asyncio.Event()
    original_ensure_exists = Session.ensure_exists

    async def synchronize_before_create(session):
        nonlocal ready_count
        if session.session_id == session_id:
            async with ready_lock:
                ready_count += 1
                if ready_count == request_count:
                    all_ready.set()
            await asyncio.wait_for(all_ready.wait(), timeout=5)
        return await original_ensure_exists(session)

    monkeypatch.setattr(Session, "ensure_exists", synchronize_before_create)
    requests = [
        {
            "session_id": session_id,
            "auto_commit_policy": {"message_count_threshold": threshold},
        }
        for threshold in range(10, 10 + request_count)
    ]

    responses = await asyncio.wait_for(
        asyncio.gather(*(client.post("/api/v1/sessions", json=request) for request in requests)),
        timeout=10,
    )

    winners = [response for response in responses if response.status_code == 200]
    conflicts = [response for response in responses if response.status_code == 409]
    assert len(winners) == 1
    assert len(conflicts) == request_count - 1
    assert all(response.json()["error"]["code"] == "ALREADY_EXISTS" for response in conflicts)

    persisted = await client.get(f"/api/v1/sessions/{session_id}")
    assert persisted.status_code == 200
    assert (
        persisted.json()["result"]["auto_commit_policy"]
        == winners[0].json()["result"]["auto_commit_policy"]
    )


async def test_add_message_ignores_extra_metadata_fields(client: httpx.AsyncClient):
    create_resp = await client.post("/api/v1/sessions", json={})
    session_id = create_resp.json()["result"]["session_id"]

    resp = await client.post(
        f"/api/v1/sessions/{session_id}/messages",
        json={
            "role": "user",
            "content": "Hello, world!",
            "metadata": {"source": "test"},
            "auto_commit_policy": {"pending_token_threshold": 123},
        },
    )
    assert resp.status_code == 200
    assert resp.json()["result"]["message_count"] == 1
    session = await client.get(f"/api/v1/sessions/{session_id}")
    assert session.json()["result"]["auto_commit_policy"] is None
    context = await client.get(f"/api/v1/sessions/{session_id}/context")
    [message] = context.json()["result"]["messages"]
    assert message["parts"] == [{"type": "text", "text": "Hello, world!"}]
    assert "metadata" not in message


async def test_create_session_defaults_auto_commit_policy_to_disabled(
    client: httpx.AsyncClient,
):
    resp = await client.post("/api/v1/sessions", json={})
    assert resp.status_code == 200
    assert resp.json()["result"]["auto_commit_policy"] is None


async def test_create_session_uses_default_policy_when_server_default_enabled(
    client: httpx.AsyncClient,
    service,
):
    service.sessions.set_session_auto_commit_config(SessionAutoCommitConfig(enabled=True))

    resp = await client.post("/api/v1/sessions", json={})
    assert resp.status_code == 200
    assert resp.json()["result"]["auto_commit_policy"] == AutoCommitPolicy.default().to_dict()


async def test_create_session_can_disable_server_default_auto_commit(
    client: httpx.AsyncClient,
    service,
):
    service.sessions.set_session_auto_commit_config(SessionAutoCommitConfig(enabled=True))

    resp = await client.post(
        "/api/v1/sessions",
        json={"auto_commit_policy": None},
    )

    assert resp.status_code == 200
    assert resp.json()["result"]["auto_commit_policy"] is None


async def test_auto_commit_policy_rejects_null_fields(client: httpx.AsyncClient):
    resp = await client.post(
        "/api/v1/sessions",
        json={"auto_commit_policy": {"message_count_threshold": None}},
    )

    assert resp.status_code == 400
    assert "auto_commit_policy=null" in resp.json()["error"]["message"]


async def test_auto_created_session_uses_default_policy_when_server_default_enabled(
    client: httpx.AsyncClient,
    service,
):
    service.sessions.set_session_auto_commit_config(SessionAutoCommitConfig(enabled=True))
    session_id = "auto-created-default-policy"

    add_resp = await client.post(
        f"/api/v1/sessions/{session_id}/messages",
        json={"role": "user", "content": "create this session by writing first"},
    )
    assert add_resp.status_code == 200

    session_resp = await client.get(f"/api/v1/sessions/{session_id}")
    assert session_resp.status_code == 200
    assert (
        session_resp.json()["result"]["auto_commit_policy"] == AutoCommitPolicy.default().to_dict()
    )


async def test_create_session_applies_config_and_fills_defaults(client: httpx.AsyncClient):
    resp = await client.post(
        "/api/v1/sessions",
        json={
            "auto_commit_policy": {
                "pending_token_threshold": 8000,
                "keep_recent_count": 10,
            }
        },
    )
    assert resp.status_code == 200
    result = resp.json()["result"]
    expected_policy = AutoCommitPolicy.default().to_dict()
    expected_policy.update({"pending_token_threshold": 8000, "keep_recent_count": 10})
    assert result["auto_commit_policy"] == expected_policy

    session_resp = await client.get(f"/api/v1/sessions/{result['session_id']}")
    session_result = session_resp.json()["result"]
    assert session_result["auto_commit_policy"]["pending_token_threshold"] == 8000
    assert session_result["auto_commit_policy"]["keep_recent_count"] == 10


async def test_create_session_clamps_config_above_bounds(client: httpx.AsyncClient):
    resp = await client.post(
        "/api/v1/sessions",
        json={"auto_commit_policy": {"pending_token_threshold": 10_000_000}},
    )
    assert resp.status_code == 200
    policy = resp.json()["result"]["auto_commit_policy"]
    assert policy["pending_token_threshold"] == MAX_PENDING_TOKEN_THRESHOLD


async def test_session_idle_policy_validates_writes_and_preserves_stored_values(
    client: httpx.AsyncClient, service
):
    rejected = await client.post(
        "/api/v1/sessions",
        json={"auto_commit_policy": {"idle_timeout_seconds": 299}},
    )
    assert rejected.status_code == 400
    assert "must be 0 or at least 300" in rejected.json()["error"]["message"]

    create_resp = await client.post("/api/v1/sessions", json={})
    session_id = create_resp.json()["result"]["session_id"]

    resp = await client.get(f"/api/v1/sessions/{session_id}")
    assert resp.status_code == 200
    assert resp.json()["result"]["auto_commit_policy"] is None

    # Emulate a stored policy from before the HTTP write-time minimum existed.
    ctx = RequestContext(user=DEFAULT_USER, role=Role.ROOT)
    session = await service.sessions.get(session_id, ctx)
    await session.update_config(
        auto_commit_policy={"idle_timeout_seconds": 60},
        update_auto_commit_policy=True,
    )
    config_url = f"/api/v1/sessions/{session_id}/config"
    updated = await client.patch(
        config_url, json={"auto_commit_policy": {"message_count_threshold": 25}}
    )
    assert updated.status_code == 200
    policy = updated.json()["result"]["auto_commit_policy"]
    assert policy["idle_timeout_seconds"] == 60
    assert policy["message_count_threshold"] == 25

    rejected = await client.patch(
        config_url, json={"auto_commit_policy": {"idle_timeout_seconds": 299}}
    )
    assert rejected.status_code == 400
    persisted = await client.get(f"/api/v1/sessions/{session_id}")
    assert persisted.json()["result"]["auto_commit_policy"] == policy

    updated = await client.patch(
        config_url, json={"auto_commit_policy": {"idle_timeout_seconds": 300}}
    )
    assert updated.status_code == 200
    assert updated.json()["result"]["auto_commit_policy"]["idle_timeout_seconds"] == 300
    disabled = await client.patch(
        config_url, json={"auto_commit_policy": {"idle_timeout_seconds": 0}}
    )
    assert disabled.status_code == 200
    assert disabled.json()["result"]["auto_commit_policy"]["idle_timeout_seconds"] == 0


async def test_patch_session_config_is_not_supported(client: httpx.AsyncClient):
    create_resp = await client.post(
        "/api/v1/sessions",
        json={
            "auto_commit_policy": {
                "pending_token_threshold": 8000,
                "message_count_threshold": 40,
                "keep_recent_count": 10,
            }
        },
    )
    session_id = create_resp.json()["result"]["session_id"]

    patch_resp = await client.patch(
        f"/api/v1/sessions/{session_id}",
        json={"auto_commit_policy": {"message_count_threshold": 25}},
    )
    assert patch_resp.status_code == 405

    session_resp = await client.get(f"/api/v1/sessions/{session_id}")
    session_config = session_resp.json()["result"]["auto_commit_policy"]
    assert session_config["message_count_threshold"] == 40
    assert session_config["pending_token_threshold"] == 8000


async def test_session_load_recovers_message_count_from_live_messages(service):
    ctx = RequestContext(user=UserIdentifier("acct_a", "user_b"), role=Role.ADMIN)
    await service.initialize_account_directories(ctx)
    await service.initialize_user_directories(ctx)

    session = await service.sessions.create(ctx)
    await session.add_message_async("user", [TextPart("我爱吃西瓜")])

    session = await service.sessions.get(session.session_id, ctx, auto_create=False)
    session.meta.message_count = 0
    session.meta.pending_tokens = 0
    await session._save_meta()

    reloaded = service.sessions.session(ctx, session.session_id)
    await reloaded.load()

    assert len(reloaded.messages) == 1
    assert reloaded.meta.message_count == 1


async def test_write_responses_return_pending_tokens_for_commit_policy(
    client: httpx.AsyncClient,
    service,
    monkeypatch,
):
    """A commit policy must be able to decide from the write response alone.

    Exercises the real REST endpoints rather than a test double, so the
    ``pending_tokens`` contract is verified where LangChain actually reads it.
    """
    create_resp = await client.post("/api/v1/sessions", json={})
    session_id = create_resp.json()["result"]["session_id"]

    session_uri = create_resp.json()["result"]["uri"]
    reads = []
    original_read = service.viking_fs._async_agfs.read

    async def read(path, *args, **kwargs):
        reads.append(path.rsplit("/", 1)[-1])
        return await original_read(path, *args, **kwargs)

    monkeypatch.setattr(service.viking_fs._async_agfs, "read", read)

    add_resp = await client.post(
        f"/api/v1/sessions/{session_id}/messages",
        json=_message_request("user", content="Hello, world!"),
    )
    assert add_resp.status_code == 200
    after_add = add_resp.json()["result"]["pending_tokens"]
    assert after_add > 0
    assert reads.count("messages.jsonl") == reads.count(".meta.json") == 1

    ctx = RequestContext(user=DEFAULT_USER, role=Role.ROOT)
    meta = json.loads(await service.viking_fs.read_file(f"{session_uri}/.meta.json", ctx=ctx))
    meta["pending_tokens"] = 0
    await service.viking_fs.write_file(f"{session_uri}/.meta.json", json.dumps(meta), ctx=ctx)
    reads.clear()

    batch_resp = await client.post(
        f"/api/v1/sessions/{session_id}/messages/batch",
        json={
            "messages": [
                _message_request("assistant", content="First reply"),
                _message_request("user", content="Follow-up question"),
            ]
        },
    )
    assert batch_resp.status_code == 200
    after_batch = batch_resp.json()["result"]["pending_tokens"]
    assert after_batch > after_add
    assert reads.count("messages.jsonl") == reads.count(".meta.json") == 1

    # The write-returned value must match what get_session would have reported,
    # which is exactly the extra round trip this field removes.
    get_resp = await client.get(f"/api/v1/sessions/{session_id}")
    assert get_resp.json()["result"]["pending_tokens"] == after_batch

    empty_resp = await client.post(
        f"/api/v1/sessions/{session_id}/messages/batch", json={"messages": []}
    )
    assert empty_resp.status_code == 200
    assert empty_resp.json()["result"] == {
        "session_id": session_id,
        "message_count": 3,
        "pending_tokens": after_batch,
        "added": 0,
    }


async def test_policy_update_schedules_commit_for_threshold_exceeding_first_batch(
    client: httpx.AsyncClient,
    service,
    monkeypatch,
):
    """Installing a policy after the first capture must commit an existing backlog."""

    async def _no_memories(*_args, **_kwargs):
        return []

    monkeypatch.setattr(
        service.sessions._session_compressor,
        "extract_long_term_memories",
        _no_memories,
    )

    session_id = "first-batch-over-threshold"
    batch_resp = await client.post(
        f"/api/v1/sessions/{session_id}/messages/batch",
        json={
            "messages": [
                _message_request("user", content="remember this " * 2000),
                _message_request("assistant", content="noted " * 2000),
            ]
        },
    )
    assert batch_resp.status_code == 200
    pending_tokens = batch_resp.json()["result"]["pending_tokens"]
    assert pending_tokens > 1

    before = (await client.get(f"/api/v1/sessions/{session_id}")).json()["result"]
    assert before["commit_count"] == 0
    assert before["pending_tokens"] == pending_tokens

    config_resp = await client.patch(
        f"/api/v1/sessions/{session_id}/config",
        json={
            "auto_commit_policy": {
                "pending_token_threshold": pending_tokens - 1,
                "message_count_threshold": 0,
                "idle_timeout_seconds": 0,
                "keep_recent_count": 0,
                "min_commit_interval_seconds": 0,
            }
        },
    )
    assert config_resp.status_code == 200

    for _ in range(100):
        after = (await client.get(f"/api/v1/sessions/{session_id}")).json()["result"]
        if after["commit_count"] == 1:
            break
        await asyncio.sleep(0.05)
    else:
        pytest.fail(
            "threshold-crossing policy update did not schedule a commit: "
            f"commit_count={after['commit_count']} pending_tokens={after['pending_tokens']}"
        )

    assert after["pending_tokens"] == 0


async def test_add_message_resolves_image_part_url_path_variables(
    client: httpx.AsyncClient,
    service,
    monkeypatch,
):
    monkeypatch.setattr(
        "openviking.server.routers.sessions.resolve_path_variables",
        lambda value: value.replace("{calendar:today}", "2026/06/15"),
    )
    create_resp = await client.post("/api/v1/sessions", json={})
    session_id = create_resp.json()["result"]["session_id"]

    resp = await client.post(
        f"/api/v1/sessions/{session_id}/messages",
        json=_message_request(
            "user",
            parts=[
                {
                    "type": "image_url",
                    "image_url": {"url": "viking://resources/images/{calendar:today}/photo.png"},
                }
            ],
        ),
    )

    assert resp.status_code == 200
    ctx = RequestContext(user=UserIdentifier.the_default_user(), role=Role.ROOT)
    session = service.sessions.session(ctx, session_id)
    await session.load()
    assert isinstance(session.messages[0].parts[0], ImagePart)
    assert session.messages[0].parts[0].url == "viking://resources/images/2026/06/15/photo.png"


async def test_add_message_accepts_mixed_parts(client: httpx.AsyncClient, service):
    create_resp = await client.post("/api/v1/sessions", json={})
    session_id = create_resp.json()["result"]["session_id"]

    resp = await client.post(
        f"/api/v1/sessions/{session_id}/messages",
        json=_message_request(
            "user",
            parts=[
                {"type": "text", "text": "Look at this"},
                {
                    "type": "image_url",
                    "image_url": {"url": "https://example.com/image.png", "detail": "auto"},
                },
            ],
        ),
    )

    assert resp.status_code == 200
    ctx = RequestContext(user=UserIdentifier.the_default_user(), role=Role.ROOT)
    session = service.sessions.session(ctx, session_id)
    await session.load()
    assert isinstance(session.messages[0].parts[0], TextPart)
    assert session.messages[0].parts[0].text == "Look at this"
    assert isinstance(session.messages[0].parts[1], ImagePart)
    assert session.messages[0].parts[1].url == "https://example.com/image.png"
    assert session.messages[0].parts[1].detail == "auto"
    context = await client.get(f"/api/v1/sessions/{session_id}/context")
    assert context.status_code == 200, context.text
    assert context.json()["result"]["messages"][0]["parts"] == [
        {"type": "text", "text": "Look at this"},
        {
            "type": "image_url",
            "image_url": {"url": "https://example.com/image.png", "detail": "auto"},
        },
    ]


async def test_add_message_persists_image_part_to_memory_bucket(client: httpx.AsyncClient, service):
    create_resp = await client.post("/api/v1/sessions", json={})
    session_id = create_resp.json()["result"]["session_id"]
    image_bytes = b"\x89PNG\r\n\x1a\n" + b"session-image"
    data_uri = "data:image/png;base64," + base64.b64encode(image_bytes).decode("ascii")

    resp = await client.post(
        f"/api/v1/sessions/{session_id}/messages",
        json=_message_request(
            "user",
            parts=[
                {"type": "text", "text": "Remember this image"},
                {"type": "image_url", "image_url": {"url": data_uri, "detail": "high"}},
            ],
        ),
    )

    assert resp.status_code == 200, resp.text
    ctx = RequestContext(user=UserIdentifier.the_default_user(), role=Role.ROOT)
    session = service.sessions.session(ctx, session_id)
    await session.load()
    image_part = session.messages[0].parts[1]
    assert isinstance(image_part, ImagePart)
    assert image_part.detail == "high"
    digest = hashlib.sha256(image_bytes).hexdigest()[:16]
    assert re.fullmatch(
        rf"viking://buckets/user/default/memory/\d{{4}}/\d{{2}}/\d{{2}}/{digest}\.png",
        image_part.url,
    )
    assert await service.viking_fs.read_file_bytes(image_part.url, ctx=ctx) == image_bytes
    context = await client.get(f"/api/v1/sessions/{session_id}/context")
    assert context.status_code == 200, context.text
    assert context.json()["result"]["messages"][0]["parts"][1]["image_url"]["url"] == image_part.url


async def test_add_message_rejects_image_part_without_url(client: httpx.AsyncClient):
    create_resp = await client.post("/api/v1/sessions", json={})
    session_id = create_resp.json()["result"]["session_id"]

    resp = await client.post(
        f"/api/v1/sessions/{session_id}/messages",
        json=_message_request(
            "user",
            parts=[{"type": "image_url", "image_url": {}}],
        ),
    )

    assert resp.status_code == 400
    assert "image_url part requires a non-empty URL" in resp.text


async def test_add_message_rejects_openai_style_image_content(client: httpx.AsyncClient):
    create_resp = await client.post("/api/v1/sessions", json={})
    session_id = create_resp.json()["result"]["session_id"]

    resp = await client.post(
        f"/api/v1/sessions/{session_id}/messages",
        json={
            "role": "user",
            "content": {
                "type": "image_url",
            },
        },
    )

    assert resp.status_code == 400


async def test_batch_add_message_accepts_mixed_parts(client: httpx.AsyncClient, service):
    create_resp = await client.post("/api/v1/sessions", json={})
    session_id = create_resp.json()["result"]["session_id"]

    resp = await client.post(
        f"/api/v1/sessions/{session_id}/messages/batch",
        json={
            "messages": [
                _message_request(
                    "user",
                    parts=[
                        {"type": "text", "text": "Look at this"},
                        {
                            "type": "image_url",
                            "image_url": {"url": "https://example.com/image.png"},
                        },
                    ],
                )
            ]
        },
    )

    assert resp.status_code == 200
    ctx = RequestContext(user=UserIdentifier.the_default_user(), role=Role.ROOT)
    session = service.sessions.session(ctx, session_id)
    await session.load()
    assert isinstance(session.messages[0].parts[0], TextPart)
    assert isinstance(session.messages[0].parts[1], ImagePart)


async def test_add_message_splits_tool_result_aggregate(client: httpx.AsyncClient):
    create_resp = await client.post("/api/v1/sessions", json={})
    session_id = create_resp.json()["result"]["session_id"]

    resp = await client.post(
        f"/api/v1/sessions/{session_id}/messages",
        json=_message_request(
            "user",
            parts=[
                {
                    "type": "tool",
                    "tool_id": "call_a",
                    "tool_name": "tool_a",
                    "tool_output": "a",
                    "tool_status": "completed",
                },
                {
                    "type": "tool",
                    "tool_id": "call_b",
                    "tool_name": "tool_b",
                    "tool_output": "b",
                    "tool_status": "completed",
                },
            ],
        ),
    )

    assert resp.status_code == 200
    body = resp.json()
    assert body["status"] == "ok"
    assert body["result"]["message_count"] == 2
    context = await client.get(f"/api/v1/sessions/{session_id}/context")
    assert context.status_code == 200, context.text
    assert [
        [part["tool_id"] for part in message["parts"]]
        for message in context.json()["result"]["messages"]
    ] == [["call_a"], ["call_b"]]


async def test_add_message_request_persists_peer_id(app, client, monkeypatch):
    from openviking.server.auth.plugins import TrustedAuthPlugin

    monkeypatch.setattr(app.state, "auth_plugin", TrustedAuthPlugin())
    monkeypatch.setattr(
        app.state, "config", ServerConfig(auth_mode="trusted", root_api_key=TEST_ROOT_KEY)
    )
    headers = {
        "X-API-Key": TEST_ROOT_KEY,
        "X-OpenViking-Account": "acct_trusted",
        "X-OpenViking-User": "caller",
    }
    session_id = "trusted-peer-id"
    response = await client.post(
        f"/api/v1/sessions/{session_id}/messages",
        headers=headers,
        json=_message_request("assistant", content="hello trusted", peer_id="assistant-b"),
    )
    assert response.status_code == 200, response.text
    assert response.json()["result"]["message_count"] == 1
    got = await client.get(f"/api/v1/sessions/{session_id}/context", headers=headers)
    assert got.status_code == 200, got.text
    [message] = got.json()["result"]["messages"]
    assert message["peer_id"] == "assistant-b"
    assert message["parts"] == [{"type": "text", "text": "hello trusted"}]


async def test_add_message_persistence_regression(client: httpx.AsyncClient, service):
    """Regression: message payload must persist as valid parts across loads."""
    create_resp = await client.post("/api/v1/sessions", json={})
    assert create_resp.status_code == 200, create_resp.text
    session_id = create_resp.json()["result"]["session_id"]
    before = await client.get(f"/api/v1/sessions/{session_id}")
    assert before.status_code == 200, before.text
    assert before.json()["result"]["last_message_at"] == ""

    expected = ["Message A", "Message B", "Message C"]
    for index, message in enumerate(expected, start=1):
        added = await client.post(
            f"/api/v1/sessions/{session_id}/messages",
            json=_message_request("user", content=message),
        )
        assert added.status_code == 200, added.text
        assert added.json()["result"]["message_count"] == index

    # Re-load through API path to ensure session file can be parsed back.
    get_resp = await client.get(f"/api/v1/sessions/{session_id}")
    assert get_resp.status_code == 200
    assert get_resp.json()["result"]["message_count"] == 3
    assert get_resp.json()["result"]["last_message_at"]

    # Verify stored message content survives load/decode.
    ctx = RequestContext(user=UserIdentifier.the_default_user(), role=Role.ROOT)
    session = service.sessions.session(ctx, session_id)
    await session.load()
    assert [message.content for message in session.messages] == expected


@pytest.mark.parametrize("batch", [False, True])
async def test_interrupted_assistant_reply_survives_session_history_reload(
    client: httpx.AsyncClient, service, batch: bool
):
    created = await client.post("/api/v1/sessions", json={})
    assert created.status_code == 200
    session_id = created.json()["result"]["session_id"]
    endpoint = f"/api/v1/sessions/{session_id}/messages"
    replies = [
        {"role": "assistant", "content": "Partial reply", "interrupted": True},
        {"role": "assistant", "content": "Completed reply"},
    ]

    if batch:
        result = await client.post(f"{endpoint}/batch", json={"messages": replies})
        assert result.status_code == 200
    else:
        for reply in replies:
            result = await client.post(endpoint, json=reply)
            assert result.status_code == 200

    ctx = RequestContext(user=DEFAULT_USER, role=Role.ROOT)
    history = service.sessions.session(ctx, session_id)
    await history.load()
    partial, completed = history.messages
    assert partial.content == "Partial reply"
    assert partial.to_dict()["interrupted"] is True
    assert completed.content == "Completed reply"
    assert "interrupted" not in completed.to_dict()


async def test_get_session_pending_tokens_counts_tool_only_messages(
    client: httpx.AsyncClient, service
):
    create_resp = await client.post("/api/v1/sessions", json={})
    session_id = create_resp.json()["result"]["session_id"]
    tool_output = "x" * 120

    resp = await client.post(
        f"/api/v1/sessions/{session_id}/messages",
        json=_message_request(
            "user",
            parts=[
                {
                    "type": "tool",
                    "tool_id": "call-1",
                    "tool_name": "shell",
                    "tool_output": tool_output,
                    "tool_status": "completed",
                }
            ],
        ),
    )
    assert resp.status_code == 200

    ctx = RequestContext(user=UserIdentifier.the_default_user(), role=Role.ROOT)
    session = service.sessions.session(ctx, session_id)
    await session.load()
    expected_tokens = session.messages[0].estimated_tokens
    assert expected_tokens > 0
    assert session.messages[0].content == ""

    get_resp = await client.get(f"/api/v1/sessions/{session_id}")
    assert get_resp.status_code == 200
    assert get_resp.json()["result"]["pending_tokens"] == expected_tokens


async def test_delete_session(client: httpx.AsyncClient):
    create_resp = await client.post("/api/v1/sessions", json={})
    session_id = create_resp.json()["result"]["session_id"]

    # Add a message so the session file exists in storage
    await client.post(
        f"/api/v1/sessions/{session_id}/messages",
        json=_message_request("user", content="ensure persisted"),
    )
    # Compress to persist
    commit_resp = await client.post(f"/api/v1/sessions/{session_id}/commit")
    await _wait_for_task(client, commit_resp.json()["result"]["task_id"])

    resp = await client.delete(f"/api/v1/sessions/{session_id}")
    assert resp.status_code == 200
    assert resp.json()["status"] == "ok"
    fetched = await client.get(f"/api/v1/sessions/{session_id}")
    assert fetched.status_code == 404, fetched.text
    archive = await client.get(f"/api/v1/sessions/{session_id}/archives/archive_001")
    assert archive.status_code == 404, archive.text


async def test_commit_updates_archive_metadata_before_background_task(
    client: httpx.AsyncClient, service, monkeypatch
):
    extraction_started, release_extraction = asyncio.Event(), asyncio.Event()

    async def extract(*_args, **_kwargs):
        extraction_started.set()
        await release_extraction.wait()
        return []

    monkeypatch.setattr(service.sessions._session_compressor, "extract_long_term_memories", extract)
    create_resp = await client.post("/api/v1/sessions", json={})
    session_id = create_resp.json()["result"]["session_id"]

    for content in ["first", "second", "third"]:
        resp = await client.post(
            f"/api/v1/sessions/{session_id}/messages",
            json=_message_request("user", content=content),
        )
        assert resp.status_code == 200

    before_commit = await client.get(f"/api/v1/sessions/{session_id}")
    assert before_commit.status_code == 200
    before_result = before_commit.json()["result"]
    assert before_result["message_count"] == 3
    assert before_result["total_message_count"] == 3
    assert before_result["commit_count"] == 0
    assert before_result["last_commit_at"] == ""

    commit_resp = await client.post(f"/api/v1/sessions/{session_id}/commit")
    assert commit_resp.status_code == 200
    committed = commit_resp.json()
    assert committed["status"] == "ok"
    assert "usage" not in committed and "telemetry" not in committed
    commit_result = committed["result"]
    assert "memory_diff_uri" not in commit_result
    assert commit_result["status"] == "accepted"
    assert commit_result["archived"] is True

    try:
        await asyncio.wait_for(extraction_started.wait(), 3)
        task = await client.get(f"/api/v1/tasks/{commit_result['task_id']}")
        assert task.json()["result"]["status"] == "running"
        immediate_get = await client.get(f"/api/v1/sessions/{session_id}")
        assert immediate_get.status_code == 200
        immediate_result = immediate_get.json()["result"]
        assert immediate_result["message_count"] == 0
        assert immediate_result["total_message_count"] == 3
        assert immediate_result["commit_count"] == 1
        assert immediate_result["last_commit_at"] != ""
    finally:
        release_extraction.set()
    assert (await _wait_for_task(client, commit_result["task_id"]))["status"] == "completed"

    resp = await client.post(
        f"/api/v1/sessions/{session_id}/messages",
        json=_message_request("user", content="fourth"),
    )
    assert resp.status_code == 200

    after_new_message = await client.get(f"/api/v1/sessions/{session_id}")
    assert after_new_message.status_code == 200
    after_result = after_new_message.json()["result"]
    assert after_result["message_count"] == 1
    assert after_result["total_message_count"] == 4
    assert after_result["commit_count"] == 1


async def test_get_session_context_endpoint_returns_trimmed_latest_archive_and_messages(
    client: httpx.AsyncClient,
    service,
):
    # Memory extraction (long-term/execution) uses a VLM backend the server fake
    # does not cover; stub it so the archive completes deterministically. This
    # test exercises the context endpoint, not memory extraction.
    async def _no_memories(*args, **kwargs):
        del args, kwargs
        return []

    service.sessions._session_compressor.extract_long_term_memories = _no_memories

    create_resp = await client.post("/api/v1/sessions", json={})
    session_id = create_resp.json()["result"]["session_id"]
    session_uri = create_resp.json()["result"]["uri"]

    await client.post(
        f"/api/v1/sessions/{session_id}/messages",
        json=_message_request("user", content="archived message"),
    )
    commit_resp = await client.post(f"/api/v1/sessions/{session_id}/commit")
    task_id = commit_resp.json()["result"]["task_id"]
    await _wait_for_task(client, task_id)

    await client.post(
        f"/api/v1/sessions/{session_id}/messages",
        json=_message_request(
            "assistant",
            parts=[
                {"type": "text", "text": "Running tool"},
                {
                    "type": "tool",
                    "tool_id": "tool_123",
                    "tool_name": "demo_tool",
                    "tool_uri": f"{session_uri}/tools/tool_123",
                    "tool_input": {"x": 1},
                    "tool_status": "running",
                },
            ],
        ),
    )

    resp = await client.get(f"/api/v1/sessions/{session_id}/context?token_budget=1")
    assert resp.status_code == 200
    body = resp.json()
    assert body["status"] == "ok"

    result = body["result"]
    assert result["latest_archive_overview"] == ""
    assert result["pre_archive_abstracts"] == []
    assert result["messages"] == []
    assert result["estimatedTokens"] <= 1
    assert result["stats"]["activeTokens"] <= 1
    assert result["stats"]["totalArchives"] == 1
    assert result["stats"]["includedArchives"] == 0
    assert result["stats"]["droppedArchives"] == 1
    assert result["stats"]["failedArchives"] == 0

    # Budget fitting is a virtual view and must not mutate the durable live row.
    full_resp = await client.get(f"/api/v1/sessions/{session_id}/context?token_budget=128000")
    full_result = full_resp.json()["result"]
    assert len(full_result["messages"]) == 1
    assert full_result["messages"][0]["role"] == "assistant"
    assert any(
        part["type"] == "tool" and part["tool_id"] == "tool_123"
        for part in full_result["messages"][0]["parts"]
    )


@pytest.mark.parametrize("wm_enabled", [False, True])
async def test_get_session_archive_endpoint_returns_archive_details(
    client: httpx.AsyncClient,
    service,
    wm_enabled,
):
    # See test_get_session_context_*: stub memory extraction (not covered by the
    # server fake VLM) so the archive completes; this test checks the archive
    # endpoint, not memory extraction.
    async def _no_memories(*args, **kwargs):
        del args, kwargs
        return []

    service.sessions._session_compressor.extract_long_term_memories = _no_memories

    create_resp = await client.post("/api/v1/sessions", json={})
    session_id = create_resp.json()["result"]["session_id"]

    await client.post(
        f"/api/v1/sessions/{session_id}/messages",
        json=_message_request("user", content="archived question"),
    )
    await client.post(
        f"/api/v1/sessions/{session_id}/messages",
        json=_message_request("assistant", content="archived answer"),
    )
    commit_resp = await client.post(
        f"/api/v1/sessions/{session_id}/commit", json={"enable_working_memory": wm_enabled}
    )
    assert commit_resp.json()["result"]["effective_enable_working_memory"] is wm_enabled
    task_id = commit_resp.json()["result"]["task_id"]
    assert (await _wait_for_task(client, task_id))["status"] == "completed"

    resp = await client.get(f"/api/v1/sessions/{session_id}/archives/archive_001")
    assert resp.status_code == 200
    body = resp.json()
    assert body["status"] == "ok"
    assert body["result"]["archive_id"] == "archive_001"
    assert bool(body["result"]["overview"]) is wm_enabled
    assert bool(body["result"]["abstract"]) is wm_enabled
    assert [m["parts"][0]["text"] for m in body["result"]["messages"]] == [
        "archived question",
        "archived answer",
    ]


async def test_commit_failed_when_long_term_extraction_fails_does_not_block_next_commit(
    client: httpx.AsyncClient,
    service,
):
    """Binary archive outcome: if long-term memory extraction fails (after
    retries), the whole archive is marked .failed.json and skipped — there is
    no partial state — but a failed archive must not block the next commit.
    """
    create_resp = await client.post("/api/v1/sessions", json={})
    session_id = create_resp.json()["result"]["session_id"]

    async def failing_extract(*, archive_uri, **_kwargs):
        if archive_uri.endswith("/archive_001"):
            raise RuntimeError("synthetic extraction failure")
        return []

    service.sessions._session_compressor.extract_long_term_memories = failing_extract

    await client.post(
        f"/api/v1/sessions/{session_id}/messages",
        json=_message_request("user", content="first round"),
    )
    commit_resp = await client.post(f"/api/v1/sessions/{session_id}/commit")
    task_id = commit_resp.json()["result"]["task_id"]
    task = await _wait_for_task(client, task_id)
    # Any Phase 2 step failing fails the whole archive (no partial state).
    assert task["status"] == "failed"

    ctx = RequestContext(user=UserIdentifier.the_default_user(), role=Role.ROOT)
    session = service.sessions.session(ctx, session_id)
    await session.load()
    archive_uri = f"{session.uri}/history/archive_001"
    assert await _archive_marker_exists(session, archive_uri, ".failed.json")
    assert not await _archive_marker_exists(session, archive_uri, ".done")
    assert not await _archive_marker_exists(session, archive_uri, ".partial.json")

    # The failed archive is inspectable but has no Working Memory overview.
    archive_resp = await client.get(f"/api/v1/sessions/{session_id}/archives/archive_001")
    archive_result = archive_resp.json()["result"]
    assert archive_result["status"] == "failed"
    assert archive_result["overview"] == ""
    assert archive_result["failure"]

    # A failed archive is a skippable terminal state; the next commit proceeds.
    await client.post(
        f"/api/v1/sessions/{session_id}/messages",
        json=_message_request("user", content="second round"),
    )
    resp = await client.post(f"/api/v1/sessions/{session_id}/commit")
    assert resp.status_code == 200
    body = resp.json()
    assert body["status"] == "ok"
    assert body["result"]["archived"] is True
    assert (await _wait_for_task(client, body["result"]["task_id"]))["status"] == "completed"
    assert await _archive_marker_exists(session, body["result"]["archive_uri"], ".done")


async def test_retry_failed_archive_with_hash_from_archive_inspection(
    client: httpx.AsyncClient,
    service,
):
    """API-only recovery: the retry hash comes from GET archive, not the filesystem."""
    import hashlib

    session_id = (await client.post("/api/v1/sessions", json={})).json()["result"]["session_id"]

    async def failing_extract(*args, **kwargs):
        del args, kwargs
        raise RuntimeError("synthetic extraction failure")

    service.sessions._session_compressor.extract_long_term_memories = failing_extract
    await client.post(
        f"/api/v1/sessions/{session_id}/messages",
        json=_message_request("user", content="retry me"),
    )
    commit_resp = await client.post(f"/api/v1/sessions/{session_id}/commit")
    assert (await _wait_for_task(client, commit_resp.json()["result"]["task_id"]))[
        "status"
    ] == "failed"

    archive_url = f"/api/v1/sessions/{session_id}/archives/archive_001"
    archive = (await client.get(archive_url)).json()["result"]
    assert archive["status"] == "failed"
    ctx = RequestContext(user=UserIdentifier.the_default_user(), role=Role.ROOT)
    session = service.sessions.session(ctx, session_id)
    raw = await session._viking_fs.read_file(
        f"{session.uri}/history/archive_001/messages.jsonl", ctx=ctx
    )
    assert archive["messages_sha256"] == hashlib.sha256(raw.encode("utf-8")).hexdigest()

    async def _no_memories(*args, **kwargs):
        del args, kwargs
        return []

    service.sessions._session_compressor.extract_long_term_memories = _no_memories
    retry_resp = await client.post(
        f"/api/v1/sessions/{session_id}/archives/archive_001/retry",
        json={"expected_messages_sha256": archive["messages_sha256"]},
    )
    assert retry_resp.status_code == 200, retry_resp.text
    retry = retry_resp.json()["result"]
    assert retry["status"] == "accepted"
    assert (await _wait_for_task(client, retry["task_id"]))["status"] == "completed"
    archive = (await client.get(archive_url)).json()["result"]
    assert archive["status"] == "completed"


async def test_commit_failed_when_summary_fails_does_not_block_next_commit(
    client: httpx.AsyncClient,
    service,
):
    """If the core Working Memory summary fails, the archive is .failed.json (no
    .done) and the task fails — but a failed archive must not block later commits.
    """
    create_resp = await client.post(
        "/api/v1/sessions",
        json={"memory_policy": {"memory_types": [], "working_memory": {"enabled": True}}},
    )
    session_id = create_resp.json()["result"]["session_id"]

    async def failing_summary(*args, **kwargs):
        del args, kwargs
        raise RuntimeError("synthetic summary failure")

    with patch(
        "openviking.session.session.Session._generate_archive_summary_async",
        new=failing_summary,
    ):
        await client.post(
            f"/api/v1/sessions/{session_id}/messages",
            json=_message_request("user", content="first round"),
        )
        commit_resp = await client.post(f"/api/v1/sessions/{session_id}/commit")
        task_id = commit_resp.json()["result"]["task_id"]
        task = await _wait_for_task(client, task_id)
        assert task["status"] == "failed"

        ctx = RequestContext(user=UserIdentifier.the_default_user(), role=Role.ROOT)
        session = service.sessions.session(ctx, session_id)
        await session.load()
        archive_uri = f"{session.uri}/history/archive_001"
        assert await _archive_marker_exists(session, archive_uri, ".failed.json")
        assert not await _archive_marker_exists(session, archive_uri, ".done")

    # A failed archive is a skippable terminal state; the next commit proceeds.
    await client.post(
        f"/api/v1/sessions/{session_id}/messages",
        json=_message_request("user", content="second round"),
    )
    resp = await client.post(f"/api/v1/sessions/{session_id}/commit")
    assert resp.status_code == 200
    body = resp.json()
    assert body["status"] == "ok"
    assert body["result"]["archived"] is True
    assert (await _wait_for_task(client, body["result"]["task_id"]))["status"] == "completed"
    assert await _archive_marker_exists(session, body["result"]["archive_uri"], ".done")


@pytest.mark.parametrize("invalid", ["false", "true", 0, 1, {}, []])
def test_commit_working_memory_override_requires_boolean(invalid):
    from pydantic import ValidationError

    with pytest.raises(ValidationError):
        sessions_router.CommitRequest.model_validate({"enable_working_memory": invalid})


async def test_retry_archive_validates_request_and_missing_archive(client: httpx.AsyncClient):
    session_id = (await client.post("/api/v1/sessions", json={})).json()["result"]["session_id"]
    url = f"/api/v1/sessions/{session_id}/archives/archive_001/retry"

    bad_hash = await client.post(url, json={"expected_messages_sha256": "not-a-digest"})
    assert bad_hash.status_code == 400
    assert bad_hash.json()["error"]["code"] == "INVALID_ARGUMENT"

    missing = await client.post(url, json={"expected_messages_sha256": "0" * 64})
    assert missing.status_code == 404
    assert missing.json()["error"]["details"] == {"type": "archive", "resource": "archive_001"}


async def test_session_title_extracted_on_first_archive_and_stable_across_later_commits(
    client: httpx.AsyncClient,
    service,
):
    """First archive extracts and persists a title from natural-language turns;
    later reads and archives keep the title stable without re-calling the VLM.
    """
    prompts_seen: list[str] = []

    class _TitleVLM:
        def is_available(self) -> bool:
            return True

        async def get_completion_async(self, prompt: str, **kwargs):
            del kwargs
            prompts_seen.append(prompt)
            return '"排查流水线测试超时"'

    create_resp = await client.post(
        "/api/v1/sessions",
        json={"memory_policy": {"memory_types": [], "working_memory": {"enabled": False}}},
    )
    assert create_resp.status_code == 200
    session_id = create_resp.json()["result"]["session_id"]
    assert "title" not in create_resp.json()["result"]

    await client.post(
        f"/api/v1/sessions/{session_id}/messages",
        json=_message_request(
            "user",
            content=(
                "<system-reminder>Injected host config block</system-reminder>\n"
                "请帮我排查流水线测试超时的原因"
            ),
        ),
    )
    await client.post(
        f"/api/v1/sessions/{session_id}/messages",
        json=_message_request(
            "assistant",
            parts=[
                {
                    "type": "tool",
                    "tool_id": "t1",
                    "tool_name": "bash",
                    "tool_output": "RAW_TOOL_LOG_SHOULD_BE_SKIPPED",
                    "tool_status": "completed",
                },
                {"type": "text", "text": "我检查了 CI 日志，发现是测试夹具清理超时。"},
            ],
        ),
    )

    async def _fake_get_vlm(self):
        del self
        return _TitleVLM()

    with patch("openviking.session.session.Session._get_vlm_config", new=_fake_get_vlm):
        commit1 = await client.post(f"/api/v1/sessions/{session_id}/commit")
        assert commit1.status_code == 200
        task1 = await _wait_for_task(client, commit1.json()["result"]["task_id"])
        assert task1["status"] == "completed"

        assert len(prompts_seen) == 1
        assert "排查流水线测试超时的原因" in prompts_seen[0]
        assert "Injected host config block" not in prompts_seen[0]
        assert "RAW_TOOL_LOG_SHOULD_BE_SKIPPED" not in prompts_seen[0]

        detail = (await client.get(f"/api/v1/sessions/{session_id}")).json()["result"]
        assert detail["title"] == "排查流水线测试超时"

        listed = (await client.get("/api/v1/sessions")).json()["result"]
        matched = [item for item in listed if item["session_id"] == session_id]
        assert len(matched) == 1
        assert matched[0]["title"] == "排查流水线测试超时"
        # Reading list/detail must never invoke the model.
        assert len(prompts_seen) == 1

        # Second archive keeps the persisted title stable with zero new VLM calls.
        await client.post(
            f"/api/v1/sessions/{session_id}/messages",
            json=_message_request("user", content="顺便把文档也更新一下"),
        )
        commit2 = await client.post(f"/api/v1/sessions/{session_id}/commit")
        assert commit2.status_code == 200
        task2 = await _wait_for_task(client, commit2.json()["result"]["task_id"])
        assert task2["status"] == "completed"
        assert len(prompts_seen) == 1

        detail_after = (await client.get(f"/api/v1/sessions/{session_id}")).json()["result"]
        assert detail_after["title"] == "排查流水线测试超时"


async def test_session_title_failure_is_non_blocking_and_retries_on_later_archive(
    client: httpx.AsyncClient,
    service,
):
    """Title extraction failure must not fail the commit or overwrite an existing title,
    and a subsequent archive retries while the session remains untitled.
    """
    calls = 0

    class _FlakyTitleVLM:
        def is_available(self) -> bool:
            return True

        async def get_completion_async(self, prompt: str, **kwargs):
            del prompt, kwargs
            nonlocal calls
            calls += 1
            if calls == 1:
                raise RuntimeError("transient VLM outage")
            return "Title: Fix group chat command routing"

    create_resp = await client.post(
        "/api/v1/sessions",
        json={"memory_policy": {"memory_types": [], "working_memory": {"enabled": False}}},
    )
    session_id = create_resp.json()["result"]["session_id"]

    async def _fake_get_vlm(self):
        del self
        return _FlakyTitleVLM()

    with patch("openviking.session.session.Session._get_vlm_config", new=_fake_get_vlm):
        await client.post(
            f"/api/v1/sessions/{session_id}/messages",
            json=_message_request("user", content="Help me fix group chat command routing"),
        )
        commit1 = await client.post(f"/api/v1/sessions/{session_id}/commit")
        task1 = await _wait_for_task(client, commit1.json()["result"]["task_id"])
        assert task1["status"] == "completed"
        assert calls == 1

        detail1 = (await client.get(f"/api/v1/sessions/{session_id}")).json()["result"]
        assert "title" not in detail1

        # Second archive retries since no valid title was saved yet.
        await client.post(
            f"/api/v1/sessions/{session_id}/messages",
            json=_message_request("user", content="Let's verify the mention parser too"),
        )
        commit2 = await client.post(f"/api/v1/sessions/{session_id}/commit")
        task2 = await _wait_for_task(client, commit2.json()["result"]["task_id"])
        assert task2["status"] == "completed"
        assert calls == 2

        detail2 = (await client.get(f"/api/v1/sessions/{session_id}")).json()["result"]
        assert detail2["title"] == "Fix group chat command routing"

    # Client-provided title on create is persisted and never overwritten by archive.
    explicit_resp = await client.post(
        "/api/v1/sessions",
        json={
            "title": "  Custom release checklist  ",
            "memory_policy": {"memory_types": [], "working_memory": {"enabled": False}},
        },
    )
    assert explicit_resp.status_code == 200
    explicit_id = explicit_resp.json()["result"]["session_id"]
    assert explicit_resp.json()["result"]["title"] == "Custom release checklist"

    with patch("openviking.session.session.Session._get_vlm_config", new=_fake_get_vlm):
        await client.post(
            f"/api/v1/sessions/{explicit_id}/messages",
            json=_message_request("user", content="Walk through deployment verification steps"),
        )
        commit3 = await client.post(f"/api/v1/sessions/{explicit_id}/commit")
        task3 = await _wait_for_task(client, commit3.json()["result"]["task_id"])
        assert task3["status"] == "completed"
        # Existing title skipped model call completely.
        assert calls == 2

    explicit_detail = (await client.get(f"/api/v1/sessions/{explicit_id}")).json()["result"]
    assert explicit_detail["title"] == "Custom release checklist"


async def test_session_title_excerpt_filtering_and_legacy_fallback(
    client: httpx.AsyncClient,
    service,
):
    from openviking.session.title import build_title_excerpt, normalize_session_title

    # Wrapper-only / insufficient messages produce no excerpt (no LLM call).
    wrapper_only = [
        Message(
            id="m1",
            role="user",
            parts=[TextPart("<environment_context>cwd=/tmp</environment_context>")],
        )
    ]
    assert build_title_excerpt(wrapper_only) == ("", "")
    assert normalize_session_title("NO_TITLE") == ""
    assert normalize_session_title("标题：修复鉴权超时\n补充说明") == "修复鉴权超时"

    # Legacy session .meta.json without title loads and lists cleanly without title key.
    legacy_id = "legacy-untitled-session"
    ctx = RequestContext(user=DEFAULT_USER, role=Role.ROOT)
    await service.viking_fs.mkdir(
        f"viking://user/default/sessions/{legacy_id}", exist_ok=True, ctx=ctx
    )
    await service.viking_fs.write_file(
        uri=f"viking://user/default/sessions/{legacy_id}/.meta.json",
        content=json.dumps({"session_id": legacy_id, "message_count": 0}),
        ctx=ctx,
    )
    await service.viking_fs.write_file(
        uri=f"viking://user/default/sessions/{legacy_id}/messages.jsonl",
        content="",
        ctx=ctx,
    )

    detail = (await client.get(f"/api/v1/sessions/{legacy_id}")).json()["result"]
    assert detail["session_id"] == legacy_id
    assert "title" not in detail

    listed = (await client.get("/api/v1/sessions")).json()["result"]
    legacy_items = [item for item in listed if item["session_id"] == legacy_id]
    assert len(legacy_items) == 1
    assert "title" not in legacy_items[0]
