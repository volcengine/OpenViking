# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

"""Tests for observer endpoints (/api/v1/observer/*)."""

import asyncio
from types import SimpleNamespace
from unittest.mock import AsyncMock

import httpx
import pytest
from fastapi import FastAPI

from openviking.server.auth import get_request_context
from openviking.server.identity import RequestContext, Role
from openviking.server.routers import observer
from openviking.service.debug.service import ComponentStatus
from openviking.service.session.service import SessionService
from openviking.storage.queuefs import get_queue_manager
from openviking.storage.queuefs.named_queue import QueueStatus
from openviking.storage.viking_fs import VikingFS
from openviking_cli.session.user_id import UserIdentifier
from tests.utils.mock_agfs import MockLocalAGFS


@pytest.mark.parametrize(("session_count", "archive_count"), [(1, 1001), (1001, 1)])
async def test_observer_session_archives_counts_persisted_markers(
    tmp_path, monkeypatch, session_count, archive_count
):
    """Count all visible archives without task rows, across new service instances."""
    agfs = MockLocalAGFS(root_path=tmp_path)
    session_root = "/local/acme/user/alice/sessions"
    for session_index in range(session_count):
        for index in range(archive_count):
            agfs.write(
                f"{session_root}/s{session_index}/history/archive_{index:03d}/.failed.json", "{}"
            )
    history = f"{session_root}/s0/history"
    agfs.write(f"{history}/archive_1001/.done", "{}")
    agfs.write(f"{history}/archive_1001/.failed.json", "{}")
    agfs.write(f"{history}/archive_1002/messages.jsonl", "")
    agfs.write(f"{history}/unrelated/.failed.json", "{}")
    agfs.write(f"{session_root}/without-history/messages.jsonl", "")
    agfs.write("/local/acme/user/bob/sessions/s1/history/archive_000/.done", "{}")
    agfs.write("/local/other/user/alice/sessions/s1/history/archive_000/.done", "{}")

    app = FastAPI()
    app.include_router(observer.router)
    context = RequestContext(user=UserIdentifier("acme", "alice"), role=Role(Role.USER))
    app.dependency_overrides[get_request_context] = lambda: context
    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
        for _ in range(2):
            service = SessionService(viking_fs=VikingFS(agfs=agfs))
            monkeypatch.setattr(
                observer, "get_service", lambda service=service: SimpleNamespace(sessions=service)
            )
            response = await client.get("/api/v1/observer/session-archives")
            assert response.status_code == 200
            assert response.json()["result"] == {
                "total": 1003,
                "completed": 1,
                "failed": 1001,
                "pending": 1,
            }

        context = RequestContext(user=UserIdentifier("acme", "bob"), role=Role(Role.USER))
        assert (await client.get("/api/v1/observer/session-archives")).json()["result"] == {
            "total": 1,
            "completed": 1,
            "failed": 0,
            "pending": 0,
        }
        context = RequestContext(user=UserIdentifier("other", "alice"), role=Role(Role.ROOT))
        assert (await client.get("/api/v1/observer/session-archives")).json()["result"] == {
            "total": 1,
            "completed": 1,
            "failed": 0,
            "pending": 0,
        }
        context = RequestContext(user=UserIdentifier("empty", "nobody"), role=Role(Role.USER))
        assert (await client.get("/api/v1/observer/session-archives")).json()["result"] == {
            "total": 0,
            "completed": 0,
            "failed": 0,
            "pending": 0,
        }


async def test_observer_session_archives_does_not_hide_storage_errors(tmp_path, monkeypatch):
    agfs = MockLocalAGFS(root_path=tmp_path)
    marker_dir = "/local/acme/user/alice/sessions/s1/history/archive_000"
    agfs.write(f"{marker_dir}/.failed.json", "{}")
    original_ls = agfs.ls

    def failing_ls(path, **kwargs):
        if path == marker_dir:
            raise PermissionError("archive unavailable")
        return original_ls(path, **kwargs)

    monkeypatch.setattr(agfs, "ls", failing_ls)
    service = SessionService(viking_fs=VikingFS(agfs=agfs))
    monkeypatch.setattr(observer, "get_service", lambda: SimpleNamespace(sessions=service))
    app = FastAPI()
    app.include_router(observer.router)
    app.dependency_overrides[get_request_context] = lambda: RequestContext(
        user=UserIdentifier("acme", "alice"),
        role=Role(Role.USER),
    )
    transport = httpx.ASGITransport(app=app, raise_app_exceptions=False)
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
        response = await client.get("/api/v1/observer/session-archives")
    assert response.status_code == 500


async def test_observer_queue_exposes_table_and_counters(client: httpx.AsyncClient, monkeypatch):
    semantic = QueueStatus(pending=2, processed=5, error_count=1)
    embedding = QueueStatus(in_progress=1, processed=8, requeue_count=3)

    async def statuses():
        return {"Semantic": semantic, "Embedding": embedding}

    monkeypatch.setattr(get_queue_manager(), "check_status", statuses)
    table = await client.get("/api/v1/observer/queue")
    structured = await client.get("/api/v1/observer/queue", params={"format": "json"})
    assert table.status_code == structured.status_code == 200
    table_status = table.json()["result"]["status"]
    assert "Semantic" in table_status and "Embedding" in table_status
    result = structured.json()["result"]
    assert result["name"] == "queue"
    assert result["is_healthy"] is False and result["has_errors"] is True
    queues = [queue for queue in result["status"]["queues"] if queue["queue"] != "Semantic-Nodes"]
    assert {"Semantic", "Embedding"} <= {queue["queue"] for queue in queues}
    summary = result["status"]["summary"]
    assert summary == {key: sum(queue[key] for queue in queues) for key in summary}
    assert summary == {
        "pending": 2,
        "in_progress": 1,
        "processed": 13,
        "requeued": 3,
        "errors": 1,
        "total": 16,
    }
    semantic.pending = 0
    embedding.in_progress = 0
    idle = await client.get("/api/v1/observer/queue", params={"format": "json"})
    assert idle.status_code == 200, idle.text
    idle_result = idle.json()["result"]
    assert idle_result["is_healthy"] is True and idle_result["has_errors"] is False
    assert idle_result["status"]["summary"]["errors"] == 1


async def test_observer_vikingdb(client: httpx.AsyncClient, service):
    """VikingDB status should preserve table output and expose loaded index semantics."""
    table_resp = await client.get("/api/v1/observer/vikingdb")
    assert table_resp.status_code == 200
    assert isinstance(table_resp.json()["result"]["status"], str)

    manager = service.vikingdb_manager
    assert manager is not None
    backend = await manager.get_account_backend("default")
    backend._distance_metric = "l2"

    resp = await client.get("/api/v1/observer/vikingdb", params={"format": "json"})
    assert resp.status_code == 200
    body = resp.json()
    assert body["status"] == "ok"
    result = body["result"]
    assert result["name"] == "vikingdb"
    assert result["is_healthy"] is True
    assert result["status"]["backend"] == "local"
    assert result["status"]["distance_metric"] == "cosine"
    assert result["status"]["pure_dense_score_scale"] == "cosine_affine_0_1"


async def test_observer_models(client: httpx.AsyncClient):
    table = await client.get("/api/v1/observer/models")
    structured = await client.get("/api/v1/observer/models", params={"format": "json"})
    assert table.status_code == structured.status_code == 200
    body = structured.json()
    assert body["status"] == "ok"
    result = body["result"]
    assert result["name"] == "models"
    assert isinstance(result["status"], dict)
    assert {"account_id", "embedding_dimension", "vlm", "embedding", "rerank"} <= result[
        "status"
    ].keys()
    configured = result["status"]["embedding"]
    assert configured and all(row["Status"] == "configured" for row in configured)
    assert all(row["Model"] in table.json()["result"]["status"] for row in configured)


async def test_observer_system(client: httpx.AsyncClient):
    """GET /api/v1/observer/system should return full system status."""
    resp = await client.get("/api/v1/observer/system")
    assert resp.status_code == 200
    body = resp.json()
    assert body["status"] == "ok"
    result = body["result"]
    assert "is_healthy" in result
    assert "errors" in result
    assert "components" in result
    assert isinstance(result["components"], dict)


async def test_observer_system_structured(client: httpx.AsyncClient, app, service, monkeypatch):
    monkeypatch.setattr(
        service.debug.observer,
        "get_filesystem_status_async",
        AsyncMock(return_value=ComponentStatus("filesystem", False, True, {})),
    )
    async with asyncio.timeout(10):
        runtime, models = await asyncio.gather(
            client.get("/api/v1/observer/system", params={"format": "json"}),
            client.get("/api/v1/observer/models", params={"format": "json"}),
        )
        monkeypatch.setitem(
            app.dependency_overrides,
            get_request_context,
            lambda: RequestContext(user=UserIdentifier("default", "alice"), role=Role.USER),
        )
        account = await client.get("/api/v1/observer/system", params={"format": "json"})
    assert runtime.status_code == account.status_code == models.status_code == 200
    runtime, account = runtime.json()["result"], account.json()["result"]
    components = runtime["components"]
    assert isinstance(components["queue"]["status"], dict)
    assert components["models"]["status"] == models.json()["result"]["status"]
    assert isinstance(components["models"]["status"]["vlm"], list)
    assert runtime["is_healthy"] is False
    assert "filesystem has errors" in runtime["errors"]
    assert account["is_healthy"] is True
    assert account["errors"] == []
    assert account["components"]["filesystem"] == components["filesystem"]
