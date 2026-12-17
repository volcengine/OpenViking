# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

import hashlib
import io
import json
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock
from uuid import uuid4

import httpx
import pytest
from starlette.datastructures import UploadFile

from openviking.server.config import PackConfig, ServerConfig, TempUploadConfig
from openviking.server.identity import RequestContext, ResolvedIdentity, Role
from openviking.server.routers import pack, resources, tasks
from openviking.server.temp_upload_store import TempUploadStore
from openviking.service import pack_tasks
from openviking.service.task_domain import TaskRecord, TaskStatus
from openviking.service.task_store import PersistentTaskStore
from openviking.service.task_tracker import TaskTracker
from openviking.service.task_work_index import prepare_task_payload
from openviking_cli.exceptions import PermissionDeniedError, UnauthenticatedError
from openviking_cli.session.user_id import UserIdentifier
from tests.server.test_auth import ROOT_KEY, _build_auth_http_test_app
from tests.test_task_tracker import _FakeAgfs
from tests.utils.watch_fixtures import local_viking_fs

TASK_ID = str(uuid4())
ROOT = RequestContext(UserIdentifier("acct", "admin"), Role.ROOT)
MANIFEST = "full-dump.json"
PART = "accounts/acct/data/part-0001.ovpack"
CONTENT = b"portable data"


def pack_app(role=Role.ROOT):
    identity = ResolvedIdentity(role, account_id="acct", user_id="admin", group_ids=())
    app = _build_auth_http_test_app(identity, root_api_key=ROOT_KEY)
    for router in (pack.router, pack.full_router, resources.router, tasks.router):
        app.include_router(router)
    app.state.api_key_manager = SimpleNamespace(resolve_identity=AsyncMock(return_value=identity))
    return app


def pack_client(role=Role.ROOT, *, app=None):
    return httpx.AsyncClient(
        transport=httpx.ASGITransport(app or pack_app(role)),
        base_url="http://test",
        headers={"X-API-Key": ROOT_KEY},
    )


@pytest.fixture
def full_runtime(tmp_path, monkeypatch):
    vfs = local_viking_fs(tmp_path / "store")
    monkeypatch.setattr("openviking.server.temp_upload_store.get_viking_fs", lambda: vfs)
    tracker = TaskTracker(PersistentTaskStore(_FakeAgfs()))
    queued = []

    async def enqueue(queue, data):
        payload, _ = prepare_task_payload(data)
        queued.append(payload)

    monkeypatch.setattr(pack_tasks, "get_task_tracker", lambda: tracker)
    monkeypatch.setattr(pack_tasks, "get_queue_manager", lambda: SimpleNamespace(enqueue=enqueue))
    handler = pack_tasks.PackTasks(SimpleNamespace(_ensure_initialized=lambda: vfs))
    handler.full_dump_config = PackConfig()
    handler.full_restore_exclusive = lambda: True
    handler.upload_store = TempUploadStore(
        ServerConfig(temp_upload=TempUploadConfig(ttl_seconds=0))
    )
    monkeypatch.setattr(pack, "get_service", lambda: SimpleNamespace(pack_tasks=handler))
    return SimpleNamespace(handler=handler, tracker=tracker, queued=queued)


@pytest.mark.asyncio
@pytest.mark.parametrize("operation", ["backup", "restore"])
@pytest.mark.parametrize("role", [Role.ROOT, Role.ADMIN, Role.USER])
async def test_full_dump_http_boundary(monkeypatch, role, operation):
    submitted = {"task_id": TASK_ID, "status": "accepted"}
    handler = SimpleNamespace(
        submit=AsyncMock(return_value=submitted),
        submit_full_restore=AsyncMock(return_value=submitted),
    )
    monkeypatch.setattr(pack, "get_service", lambda: SimpleNamespace(pack_tasks=handler))
    record = TaskRecord(
        task_id=TASK_ID, account_id="acct", user_id="admin", task_type=f"pack_{operation}_full"
    )
    monkeypatch.setattr(
        tasks,
        "get_task_tracker",
        lambda: SimpleNamespace(
            get=AsyncMock(return_value=record), list_tasks=AsyncMock(return_value=[record])
        ),
    )
    body = (
        {"manifest_temp_file_id": "shared_1", "part_temp_file_ids": []}
        if operation == "restore"
        else {}
    )
    async with pack_client(role) as client:
        response = await client.post(f"/api/v1/admin/full-{operation}", json=body)
        assert response.status_code == (202 if role == Role.ROOT else 403), response.text
        if role == Role.ROOT:
            assert response.json()["result"] == submitted
            assert (await client.post("/api/v1/pack/backup", json={})).status_code == 403
        else:
            handler.submit.assert_not_awaited()
            handler.submit_full_restore.assert_not_awaited()
            assert (await client.get("/api/v1/tasks?include_internal=true")).json()["result"] == []
            assert (await client.post(f"/api/v1/tasks/{TASK_ID}/cancel")).status_code == 404
        assert (await client.get(f"/api/v1/tasks/{TASK_ID}")).status_code == (
            200 if role == Role.ROOT else 404
        )


@pytest.mark.asyncio
@pytest.mark.parametrize("operation", ["backup", "restore"])
async def test_ordinary_pack_rejects_full_parameter(monkeypatch, operation):
    handler = SimpleNamespace(submit=AsyncMock(), submit_full_restore=AsyncMock())
    monkeypatch.setattr(pack, "get_service", lambda: SimpleNamespace(pack_tasks=handler))
    async with pack_client(Role.ADMIN) as client:
        response = await client.post(f"/api/v1/pack/{operation}", json={"full": True})
    assert response.status_code == 422, response.text
    handler.submit.assert_not_awaited()
    handler.submit_full_restore.assert_not_awaited()


@pytest.mark.asyncio
@pytest.mark.parametrize("credential", ["missing", "invalid_key", "invalid_token"])
async def test_temp_upload_rejects_credentials_before_reading_multipart(credential):
    app = pack_app()
    app.state.api_key_manager.resolve_identity.side_effect = UnauthenticatedError("Invalid API key")
    body_read = False

    async def body():
        nonlocal body_read
        body_read = True
        yield b"malformed multipart data"

    headers = {"Content-Type": "multipart/form-data; boundary=upload"}
    if credential == "invalid_key":
        headers["X-API-Key"] = "invalid"
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app), base_url="http://test"
    ) as client:
        response = await client.post(
            "/api/v1/resources/temp_upload",
            headers=headers,
            params={"token": "invalid"} if credential == "invalid_token" else None,
            content=body(),
        )
    assert response.status_code == 401, response.text
    assert not body_read


@pytest.mark.asyncio
async def test_full_backup_task_download(full_runtime):
    handler, queued = full_runtime.handler, full_runtime.queued

    async def backup(directory, ctx, **options):
        directory = Path(directory)
        part = directory / PART
        part.parent.mkdir(parents=True)
        part.write_bytes(CONTENT)
        (directory / MANIFEST).write_text(
            json.dumps(
                {
                    "files": {
                        PART: {"size": len(CONTENT), "sha256": hashlib.sha256(CONTENT).hexdigest()}
                    }
                }
            )
        )

    handler.full_dump_factory = lambda: SimpleNamespace(backup=backup)
    async with pack_client() as client:
        response = await client.post("/api/v1/admin/full-backup", json={})
        assert response.status_code == 202, response.text
        path = f"/api/v1/pack/download/{response.json()['result']['task_id']}"
        await handler.on_dequeue(queued.pop())
        response = await client.get(path)
        assert response.status_code == 200, response.text
        files = response.json()["result"]["files"]
        assert [item["path"] for item in files] == [MANIFEST, PART]
        for item in files:
            response = await client.get(item["download_path"])
            assert response.status_code == 200, response.text
            assert len(response.content) == item["size"]
            assert hashlib.sha256(response.content).hexdigest() == item["sha256"]
            if item["path"] == PART:
                assert response.content == CONTENT


class InterruptedRestore(BaseException):
    """Simulate a worker stopping after its write state has been persisted."""


@pytest.mark.asyncio
@pytest.mark.parametrize("interrupted", [False, True])
async def test_full_restore_upload_isolation_and_replay(full_runtime, interrupted):
    handler, tracker, queued = full_runtime.handler, full_runtime.tracker, full_runtime.queued
    expected = {
        MANIFEST: json.dumps({"files": {PART: {"size": len(CONTENT)}}}).encode(),
        PART: CONTENT,
    }
    sources = []

    async def restore(manifest_path, ctx, *, maintenance, before_write, file_paths):
        paths = {MANIFEST: Path(manifest_path), **file_paths}
        sources.extend(paths.values())
        assert {name: path.read_bytes() for name, path in paths.items()} == expected
        await before_write()
        if interrupted:
            raise InterruptedRestore()

    dump = SimpleNamespace(restore=AsyncMock(side_effect=restore))
    handler.full_dump_factory = lambda: dump
    app = pack_app()
    app.state.config.temp_upload.default_mode = "shared"
    async with pack_client(app=app) as client:
        response = await client.post(
            "/api/v1/resources/temp_upload",
            files={"file": ("part", CONTENT)},
            data={"upload_mode": "local"},
        )
        assert response.status_code == 403, response.text
        uploads = {}
        for name, blob in expected.items():
            response = await client.post(
                "/api/v1/resources/temp_upload",
                files={"file": ("part", blob)},
                data={} if name == MANIFEST else {"upload_mode": "shared"},
            )
            assert response.status_code == 200, response.text
            uploads[name] = response.json()["result"]["temp_file_id"]
        for ctx in (
            RequestContext(ROOT.user, Role.ADMIN),
            RequestContext(UserIdentifier(ROOT.account_id, "other"), Role.ROOT),
            RequestContext(UserIdentifier("other", ROOT.user.user_id), Role.ROOT),
        ):
            with pytest.raises(PermissionDeniedError):
                await handler.upload_store.resolve_for_consume(uploads[PART], ctx)
            with pytest.raises(PermissionDeniedError):
                await handler.submit_full_restore(uploads[MANIFEST], [uploads[PART]], ctx)
        ordinary = await handler.upload_store.save_upload(
            UploadFile(io.BytesIO(b"ordinary"), filename="part"),
            "shared",
            RequestContext(ROOT.user, Role.ADMIN),
        )
        with pytest.raises(PermissionDeniedError):
            await handler.submit_full_restore(ordinary, [uploads[PART]], ROOT)
        response = await client.post(
            "/api/v1/admin/full-restore",
            json={
                "manifest_temp_file_id": uploads[MANIFEST],
                "part_temp_file_ids": [uploads[PART]],
            },
        )
        assert response.status_code == 202, response.text
        task_id = response.json()["result"]["task_id"]
        payload = queued.pop()
        owner = {"account_id": ROOT.account_id, "user_id": ROOT.user.user_id}
        if interrupted:
            with pytest.raises(InterruptedRestore):
                await handler.on_dequeue(payload)
            task = await tracker.get(task_id, **owner)
            assert task.stage == "writing" and task.result["target_may_be_partial"]
        else:
            await handler.on_dequeue(payload)
        await handler.on_dequeue(payload)
        task = await tracker.get(task_id, **owner)
        if interrupted:
            assert task.status == TaskStatus.FAILED
            assert task.result["target_may_be_partial"]
            assert "interrupted" in task.error.lower()
        else:
            assert task.status == TaskStatus.COMPLETED and task.result == {"restored": True}
        dump.restore.assert_awaited_once()
        assert sources and not any(path.exists() for path in sources)
