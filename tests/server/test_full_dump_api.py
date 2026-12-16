# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

import hashlib
import json
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch
from uuid import uuid4

import anyio
import httpx
import pytest

from openviking.server.config import PackConfig, ServerConfig, TempUploadConfig
from openviking.server.identity import RequestContext, ResolvedIdentity, Role
from openviking.server.routers import pack, tasks
from openviking.server.temp_upload_store import TempUploadStore
from openviking.service import full_dump_tasks, pack_tasks
from openviking.service.task_domain import TaskRecord, TaskStatus
from openviking.service.task_store import PersistentTaskStore
from openviking.service.task_tracker import TaskTracker
from openviking.service.task_work_index import prepare_task_payload
from openviking.storage.viking_fs import VikingFS
from openviking_cli.exceptions import (
    FailedPreconditionError,
    NotFoundError,
)
from openviking_cli.session.user_id import UserIdentifier
from tests.server.test_auth import ROOT_KEY, _build_auth_http_test_app
from tests.test_task_tracker import _FakeAgfs
from tests.utils.mock_agfs import MockLocalAGFS

TASK_ID = str(uuid4())
ROOT = RequestContext(UserIdentifier("acct", "admin"), Role.ROOT)
MANIFEST = "full-dump.json"
PART = "accounts/acct/data/part-0001.ovpack"
CONTENT = b"portable data"


def archive_files():
    return {
        MANIFEST: json.dumps(
            {"files": {PART: {"size": len(CONTENT), "sha256": hashlib.sha256(CONTENT).hexdigest()}}}
        ).encode(),
        PART: CONTENT,
    }


def task_record(task_type="pack_backup_full", **kwargs):
    return TaskRecord(
        task_id=TASK_ID, account_id="acct", user_id="admin", task_type=task_type, **kwargs
    )


@pytest.mark.asyncio
@pytest.mark.parametrize("role", [Role.ROOT, Role.ADMIN, Role.USER])
async def test_full_backup_http_boundary(monkeypatch, role):
    submitted = {"task_id": TASK_ID, "status": "accepted"}
    handler = SimpleNamespace(submit=AsyncMock(return_value=submitted))
    monkeypatch.setattr(pack, "get_service", lambda: SimpleNamespace(pack_tasks=handler))
    record = task_record()
    tracker = SimpleNamespace(
        get=AsyncMock(return_value=record), list_tasks=AsyncMock(return_value=[record])
    )
    monkeypatch.setattr(tasks, "get_task_tracker", lambda: tracker)
    app = _build_auth_http_test_app(
        ResolvedIdentity(role, account_id="acct", user_id="admin", group_ids=()),
        root_api_key=ROOT_KEY,
    )
    app.include_router(pack.router)
    app.include_router(tasks.router)
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app),
        base_url="http://test",
        headers={"X-API-Key": ROOT_KEY},
    ) as client:
        backup = await client.post("/api/v1/pack/backup", json={"full": True})
        assert backup.status_code == (202 if role == Role.ROOT else 403), backup.text
        if role == Role.ROOT:
            assert backup.json()["result"] == submitted
            ordinary = await client.post("/api/v1/pack/backup", json={"full": False})
            assert ordinary.status_code == 403
        else:
            handler.submit.assert_not_awaited()
            assert (await client.get("/api/v1/tasks?include_internal=true")).json()["result"] == []
            assert (await client.post(f"/api/v1/tasks/{TASK_ID}/cancel")).status_code == 404
        status = await client.get(f"/api/v1/tasks/{TASK_ID}")
        assert status.status_code == (200 if role == Role.ROOT else 404)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "options,expected_status",
    [
        ({}, 202),
        ({"wait": False}, 202),
        ({"include_vectors": True}, 202),
        ({"wait": False, "include_vectors": True}, 202),
        ({"wait": True}, 400),
        ({"include_vectors": False}, 400),
        ({"wait": True, "include_vectors": True}, 400),
        ({"wait": False, "include_vectors": False}, 400),
        ({"wait": True, "include_vectors": False}, 400),
    ],
)
async def test_full_backup_http_options(monkeypatch, options, expected_status):
    submitted = {"task_id": TASK_ID, "status": "accepted"}
    handler = SimpleNamespace(submit=AsyncMock(return_value=submitted))
    monkeypatch.setattr(pack, "get_service", lambda: SimpleNamespace(pack_tasks=handler))
    app = _build_auth_http_test_app(
        ResolvedIdentity(Role.ROOT, account_id="acct", user_id="admin", group_ids=()),
        root_api_key=ROOT_KEY,
    )
    app.include_router(pack.router)
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app),
        base_url="http://test",
        headers={"X-API-Key": ROOT_KEY},
    ) as client:
        response = await client.post("/api/v1/pack/backup", json={"full": True, **options})
    assert response.status_code == expected_status, response.text
    if expected_status == 202:
        assert response.json()["result"] == submitted
        handler.submit.assert_awaited_once()
        assert handler.submit.await_args.args[:2] == ("backup_full", {"max_part_size": None})
    else:
        assert response.json()["error"]["code"] == "INVALID_ARGUMENT"
        handler.submit.assert_not_awaited()


@pytest.mark.asyncio
async def test_full_backup_task_download_and_expiry(tmp_path, monkeypatch):
    vfs = VikingFS(agfs=MockLocalAGFS(root_path=tmp_path / "store"))
    monkeypatch.setattr("openviking.server.temp_upload_store.get_viking_fs", lambda: vfs)
    tracker = TaskTracker(PersistentTaskStore(_FakeAgfs()))
    monkeypatch.setattr(pack_tasks, "get_task_tracker", lambda: tracker)
    queued = []
    expected_files = archive_files()

    async def enqueue(queue, data):
        assert queue == "Pack"
        payload, _ = prepare_task_payload(data)
        queued.append(payload)

    async def backup(directory, ctx, **options):
        assert ctx.role == Role.ROOT and options["include_vectors"]
        for name, data in expected_files.items():
            path = Path(directory) / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(data)

    monkeypatch.setattr(pack_tasks, "get_queue_manager", lambda: SimpleNamespace(enqueue=enqueue))
    handler = pack_tasks.PackTasks(SimpleNamespace(_ensure_initialized=lambda: vfs))
    handler.full_dump_factory = lambda: SimpleNamespace(backup=backup)
    handler.full_dump_config = PackConfig()
    handler.upload_store = TempUploadStore(
        ServerConfig(temp_upload=TempUploadConfig(ttl_seconds=0))
    )
    app = _build_auth_http_test_app(
        ResolvedIdentity(
            Role.ROOT, account_id=ROOT.account_id, user_id=ROOT.user.user_id, group_ids=()
        ),
        root_api_key=ROOT_KEY,
    )
    app.include_router(pack.router)
    monkeypatch.setattr(pack, "get_service", lambda: SimpleNamespace(pack_tasks=handler))
    client = httpx.AsyncClient(
        transport=httpx.ASGITransport(app), base_url="http://test", headers={"X-API-Key": ROOT_KEY}
    )
    response = await client.post("/api/v1/pack/backup", json={"full": True, "wait": False})
    assert response.status_code == 202, response.text
    backup_task = response.json()["result"]
    backup_id = backup_task["task_id"]
    assert backup_task["status"] == "accepted"
    with pytest.raises(FailedPreconditionError):
        await handler.full_index(backup_id, ROOT)

    await handler.on_dequeue(queued.pop())
    index = await handler.full_index(backup_id, ROOT)
    assert await handler.artifact_index(backup_id, ROOT) == index
    with (
        patch.object(tracker, "get", wraps=tracker.get) as get_task,
        patch.object(vfs, "read_file_bytes", wraps=vfs.read_file_bytes) as read_file,
    ):
        response = await client.get(f"/api/v1/pack/download/{backup_id}")
        assert get_task.await_count == 1
        assert read_file.await_count == 1
    assert response.status_code == 200, response.text
    assert response.json()["result"] == index
    for position, item in enumerate(index["files"]):
        prefix = f"{pack_tasks.FULL_DUMP_ARTIFACT_DIR}/{backup_id}/{position}"
        entries = await vfs.ls(prefix, ctx=ROOT)
        assert "size" not in {entry["name"] for entry in entries}
        size, stream = await handler.download_full_file(backup_id, position, ROOT)
        blob = b"".join([chunk async for chunk in stream])
        assert size == len(blob) == item["size"]
        assert hashlib.sha256(blob).hexdigest() == item["sha256"]
        if position == 0:
            name, shared_size, shared_blob = await handler.download_manifest(backup_id, ROOT)
            assert name == MANIFEST and shared_blob == blob and shared_size == size
        else:
            name, shared_size, shared_stream = await handler.download_part(
                backup_id, position, ROOT
            )
            assert name == item["path"] and shared_size == size
            assert b"".join([chunk async for chunk in shared_stream]) == blob
        assert item["download_path"].startswith(f"/api/v1/pack/download/{backup_id}/")
        with (
            patch.object(tracker, "get", wraps=tracker.get) as get_task,
            patch.object(vfs, "read_file_bytes", wraps=vfs.read_file_bytes) as read_file,
        ):
            response = await client.get(item["download_path"])
            assert get_task.await_count == 1
            assert (
                sum(call.args[0].endswith("/index.json") for call in read_file.await_args_list) == 1
            )
        assert response.status_code == 200 and response.content == blob

    assert not (await tracker.delete_expired()).deleted
    monkeypatch.setattr(tracker, "TTL_COMPLETED", -1)
    with pytest.raises(NotFoundError):
        await handler.full_index(backup_id, ROOT)
    tracker.pack_artifact_cleanup = handler.cleanup_expired
    await tracker.delete_expired()
    assert not await vfs.exists(f"viking://upload/.full-dump-artifacts/{backup_id}", ctx=ROOT)
    await client.aclose()


@pytest.mark.asyncio
async def test_single_archive_http_download_loads_task_once(monkeypatch):
    record = task_record(
        task_type="pack_export",
        status=TaskStatus.COMPLETED,
        result={"filename": "backup.ovpack", "size": 4},
    )
    tracker = SimpleNamespace(get=AsyncMock(return_value=record), TTL_COMPLETED=3600)
    monkeypatch.setattr(pack_tasks, "get_task_tracker", lambda: tracker)
    vfs = SimpleNamespace(read_file_bytes=AsyncMock(return_value=b"pack"))
    handler = pack_tasks.PackTasks(SimpleNamespace(_ensure_initialized=lambda: vfs))
    monkeypatch.setattr(pack, "get_service", lambda: SimpleNamespace(pack_tasks=handler))
    app = _build_auth_http_test_app(
        ResolvedIdentity(Role.ADMIN, account_id="acct", user_id="admin", group_ids=()),
        root_api_key=ROOT_KEY,
    )
    app.include_router(pack.router)
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app),
        base_url="http://test",
        headers={"X-API-Key": ROOT_KEY},
    ) as client:
        response = await client.get(f"/api/v1/pack/download/{TASK_ID}")
    assert response.status_code == 200 and response.content == b"pack"
    assert response.headers["content-type"] == "application/zip"
    assert "backup.ovpack" in response.headers["content-disposition"]
    tracker.get.assert_awaited_once_with(TASK_ID, account_id="acct", user_id="admin")
    vfs.read_file_bytes.assert_awaited_once()


@pytest.mark.asyncio
@pytest.mark.parametrize("failure", ["cancel-backup", "cancel-publish", "error-publish"])
async def test_full_backup_cancellation_cleans_artifacts(tmp_path, monkeypatch, failure):
    directory = tmp_path / "ov-full-backup-test"
    directory.mkdir()
    monkeypatch.setattr(full_dump_tasks.tempfile, "mkdtemp", lambda **kwargs: str(directory))
    objects = {}
    removals = []

    async def remove_files(root, **kwargs):
        await anyio.lowlevel.checkpoint()
        removals.append(root)
        objects.clear()

    vfs = SimpleNamespace(remove_files=remove_files, write_file_bytes=AsyncMock())

    async def abort():
        if failure == "error-publish":
            raise RuntimeError("publication failed")
        scope.cancel()
        await anyio.lowlevel.checkpoint()

    async def backup(target, ctx, **kwargs):
        target = Path(target)
        target.mkdir()
        for name, data in archive_files().items():
            path = target / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(data)
        if failure == "cancel-backup":
            await abort()

    async def write_chunks(vfs, path, prefix, ctx):
        objects[prefix] = path.read_bytes()
        await abort()

    transfer = full_dump_tasks.FullDumpTransfer(
        SimpleNamespace(backup=backup),
        SimpleNamespace(temp_cfg=TempUploadConfig()),
        PackConfig(),
    )

    async def run():
        nonlocal scope
        with anyio.CancelScope() as scope:
            await transfer.archive(TASK_ID, {}, ROOT, vfs, write_chunks)

    scope = None
    if failure == "error-publish":
        with pytest.raises(RuntimeError, match="publication failed"):
            await run()
    else:
        await run()
        assert scope.cancelled_caught
    assert not directory.exists()
    assert not objects
    assert removals == [f"{full_dump_tasks.FULL_DUMP_ARTIFACT_DIR}/{TASK_ID}"] * 2
    vfs.write_file_bytes.assert_not_awaited()
