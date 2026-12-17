# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

import errno
import hashlib
import json
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch
from uuid import uuid4

import anyio
import httpx
import pytest
from pydantic import ValidationError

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
from openviking_cli.exceptions import InvalidArgumentError, NotInitializedError
from openviking_cli.session.user_id import UserIdentifier
from tests.server.test_auth import ROOT_KEY, _build_auth_http_test_app
from tests.test_task_tracker import _FakeAgfs
from tests.utils.mock_agfs import MockLocalAGFS

TASK_ID = str(uuid4())
ROOT = RequestContext(UserIdentifier("acct", "admin"), Role.ROOT)
MANIFEST = "full-dump.json"
PART = "accounts/acct/data/part-0001.ovpack"
CONTENT = b"portable data"


def write_dump(directory):
    directory = Path(directory)
    part = directory / PART
    part.parent.mkdir(parents=True)
    part.write_bytes(CONTENT)
    (directory / MANIFEST).write_text(
        json.dumps(
            {"files": {PART: {"size": len(CONTENT), "sha256": hashlib.sha256(CONTENT).hexdigest()}}}
        )
    )


def pack_client(role=Role.ROOT, *, include_tasks=False):
    app = _build_auth_http_test_app(
        ResolvedIdentity(role, account_id="acct", user_id="admin", group_ids=()),
        root_api_key=ROOT_KEY,
    )
    app.include_router(pack.router)
    if include_tasks:
        app.include_router(tasks.router)
    return httpx.AsyncClient(
        transport=httpx.ASGITransport(app), base_url="http://test", headers={"X-API-Key": ROOT_KEY}
    )


def task_record(task_type="pack_backup_full", **kwargs):
    return TaskRecord(
        task_id=TASK_ID, account_id="acct", user_id="admin", task_type=task_type, **kwargs
    )


@pytest.mark.parametrize(
    "options", [{}, {"full_dump_max_bytes": None, "full_dump_max_files": None}]
)
def test_full_dump_defaults_accept_large_inventory(options):
    transfer = full_dump_tasks.FullDumpTransfer(
        None, SimpleNamespace(temp_cfg=TempUploadConfig()), PackConfig(**options)
    )
    # Validate metadata above the former 32 GiB / 100,000-file limits without
    # allocating the corresponding payloads.
    sizes = {MANIFEST: 1, **{f"part-{i}.ovpack": 512 * 1024**2 for i in range(65)}}
    transfer.check_sizes(sizes)
    full_dump_tasks.validate_paths(
        [MANIFEST, *[f"part-{i}.ovpack" for i in range(100_001)]],
        transfer.config.full_dump_max_files,
    )
    assert PackConfig(full_dump_max_files=100_001).full_dump_max_files == 100_001


@pytest.mark.parametrize("field", ["full_dump_max_bytes", "full_dump_max_files"])
@pytest.mark.parametrize("value", [0, -1])
def test_full_dump_explicit_limits_must_be_positive(field, value):
    with pytest.raises(ValidationError):
        PackConfig(**{field: value})


@pytest.mark.parametrize("budget", ["total", "manifest", "file", "count"])
def test_full_dump_explicit_budgets_are_enforced(budget):
    config = PackConfig(
        full_dump_max_bytes=len(CONTENT) if budget == "total" else None,
        full_dump_max_files=1 if budget == "count" else None,
        full_dump_manifest_max_bytes=1,
    )
    temp_cfg = TempUploadConfig(
        shared_max_size_bytes=len(CONTENT) - 1 if budget == "file" else 512 * 1024**2
    )
    transfer = full_dump_tasks.FullDumpTransfer(None, SimpleNamespace(temp_cfg=temp_cfg), config)
    with pytest.raises(InvalidArgumentError):
        if budget == "count":
            full_dump_tasks.validate_paths([MANIFEST, PART], config.full_dump_max_files)
        else:
            transfer.check_sizes({MANIFEST: 2 if budget == "manifest" else 1, PART: len(CONTENT)})


@pytest.mark.asyncio
@pytest.mark.parametrize("budget", [None, "total", "count"])
async def test_full_backup_part_budgets_are_optional(budget):
    async def backup(directory, ctx, **options):
        write_dump(directory)
        # Exercise the early part checks independently of final inventory checks.
        count = 10_001 if budget is None else 1
        size = 4 * 1024**2 if budget is None else len(CONTENT)
        for _ in range(count):
            await options["on_part_ready"]({"size": size}, PART)

    config = PackConfig(
        full_dump_max_bytes=len(CONTENT) - 1 if budget == "total" else None,
        full_dump_max_files=1 if budget == "count" else None,
    )
    transfer = full_dump_tasks.FullDumpTransfer(
        SimpleNamespace(backup=backup), SimpleNamespace(temp_cfg=TempUploadConfig()), config
    )
    vfs = SimpleNamespace(remove_files=AsyncMock(), write_file_bytes=AsyncMock())

    async def write_chunks(vfs, path, prefix, ctx):
        return path.stat().st_size

    if budget is not None:
        with pytest.raises(InvalidArgumentError, match="budget"):
            await transfer.archive(TASK_ID, {}, ROOT, vfs, write_chunks)
        vfs.write_file_bytes.assert_not_awaited()
        assert vfs.remove_files.await_count == 2
    else:
        result = await transfer.archive(TASK_ID, {}, ROOT, vfs, write_chunks)
        assert result["file_count"] == 2
        vfs.write_file_bytes.assert_awaited_once()


@pytest.mark.asyncio
async def test_full_backup_storage_failure_propagates_and_cleans(tmp_path, monkeypatch):
    directory = tmp_path / "staging"
    directory.mkdir()
    monkeypatch.setattr(full_dump_tasks.tempfile, "mkdtemp", lambda **kwargs: str(directory))

    async def backup(target, ctx, **options):
        write_dump(target)

    async def write_chunks(vfs, path, prefix, ctx):
        raise OSError(errno.ENOSPC, "No space left on device")

    vfs = SimpleNamespace(remove_files=AsyncMock(), write_file_bytes=AsyncMock())
    transfer = full_dump_tasks.FullDumpTransfer(
        SimpleNamespace(backup=backup), SimpleNamespace(temp_cfg=TempUploadConfig()), PackConfig()
    )
    with pytest.raises(OSError) as error:
        await transfer.archive(TASK_ID, {}, ROOT, vfs, write_chunks)
    assert error.value.errno == errno.ENOSPC
    assert not directory.exists()
    assert vfs.remove_files.await_count == 2
    vfs.write_file_bytes.assert_not_awaited()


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
    async with pack_client(role, include_tasks=True) as client:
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
@pytest.mark.parametrize("options", [{"wait": True}, {"include_vectors": False}])
async def test_full_backup_rejects_conflicting_options(monkeypatch, options):
    handler = SimpleNamespace(submit=AsyncMock())
    monkeypatch.setattr(pack, "get_service", lambda: SimpleNamespace(pack_tasks=handler))
    async with pack_client() as client:
        response = await client.post("/api/v1/pack/backup", json={"full": True, **options})
    assert response.status_code == 400, response.text
    assert response.json()["error"]["code"] == "INVALID_ARGUMENT"
    handler.submit.assert_not_awaited()


@pytest.mark.asyncio
async def test_full_backup_requires_config():
    handler = pack_tasks.PackTasks(SimpleNamespace())
    handler.full_dump_factory = SimpleNamespace
    handler.upload_store = TempUploadStore(ServerConfig())
    with pytest.raises(NotInitializedError, match="Full dump task storage"):
        await handler.submit("backup_full", {}, ROOT)


@pytest.mark.asyncio
async def test_full_backup_task_download_and_expiry(tmp_path, monkeypatch):
    vfs = VikingFS(agfs=MockLocalAGFS(root_path=tmp_path / "store"))
    monkeypatch.setattr("openviking.server.temp_upload_store.get_viking_fs", lambda: vfs)
    tracker = TaskTracker(PersistentTaskStore(_FakeAgfs()))
    monkeypatch.setattr(pack_tasks, "get_task_tracker", lambda: tracker)
    queued = []

    async def enqueue(queue, data):
        assert queue == "Pack"
        payload, _ = prepare_task_payload(data)
        queued.append(payload)

    async def backup(directory, ctx, **options):
        assert ctx.role == Role.ROOT and options["include_vectors"]
        write_dump(directory)

    monkeypatch.setattr(pack_tasks, "get_queue_manager", lambda: SimpleNamespace(enqueue=enqueue))
    handler = pack_tasks.PackTasks(SimpleNamespace(_ensure_initialized=lambda: vfs))
    handler.full_dump_factory = lambda: SimpleNamespace(backup=backup)
    handler.full_dump_config = PackConfig()
    handler.upload_store = TempUploadStore(
        ServerConfig(temp_upload=TempUploadConfig(ttl_seconds=0))
    )
    monkeypatch.setattr(pack, "get_service", lambda: SimpleNamespace(pack_tasks=handler))
    async with pack_client() as client:
        response = await client.post(
            "/api/v1/pack/backup", json={"full": True, "wait": False, "include_vectors": True}
        )
        assert response.status_code == 202, response.text
        backup_task = response.json()["result"]
        assert backup_task["status"] == "accepted"
        backup_id = backup_task["task_id"]
        path = f"/api/v1/pack/download/{backup_id}"
        pending = await client.get(path)
        assert pending.json()["error"]["code"] == "FAILED_PRECONDITION"
        await handler.on_dequeue(queued.pop())

        async def get_once(url):
            with (
                patch.object(tracker, "get", wraps=tracker.get) as get_task,
                patch.object(vfs, "read_file_bytes", wraps=vfs.read_file_bytes) as read_file,
            ):
                response = await client.get(url)
            assert response.status_code == 200, response.text
            assert get_task.await_count == 1
            assert sum(c.args[0].endswith("/index.json") for c in read_file.await_args_list) == 1
            return response

        files = (await get_once(path)).json()["result"]["files"]
        assert [item["path"] for item in files] == [MANIFEST, PART]
        assert [item["download_path"] for item in files] == [f"{path}/manifest", f"{path}/parts/1"]
        for item in files:
            blob = (await get_once(item["download_path"])).content
            assert len(blob) == item["size"]
            assert hashlib.sha256(blob).hexdigest() == item["sha256"]
            if item["path"] == PART:
                assert blob == CONTENT

        monkeypatch.setattr(tracker, "TTL_COMPLETED", -1)
        assert (await client.get(path)).status_code == 404
    tracker.pack_artifact_cleanup = handler.cleanup_expired
    await tracker.delete_expired()
    assert not await vfs.exists(f"{pack_tasks.FULL_DUMP_ARTIFACT_DIR}/{backup_id}", ctx=ROOT)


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
    async with pack_client(Role.ADMIN) as client:
        response = await client.get(f"/api/v1/pack/download/{TASK_ID}")
    assert response.status_code == 200 and response.content == b"pack"
    assert response.headers["content-type"] == "application/zip"
    assert "backup.ovpack" in response.headers["content-disposition"]
    tracker.get.assert_awaited_once_with(TASK_ID, account_id="acct", user_id="admin")
    vfs.read_file_bytes.assert_awaited_once()


@pytest.mark.asyncio
async def test_full_backup_cancellation_cleans_artifacts(tmp_path, monkeypatch):
    directory = tmp_path / "ov-full-backup-test"
    directory.mkdir()
    monkeypatch.setattr(full_dump_tasks.tempfile, "mkdtemp", lambda **kwargs: str(directory))
    objects = {}

    async def remove_files(root, **kwargs):
        await anyio.lowlevel.checkpoint()
        objects.clear()

    vfs = SimpleNamespace(remove_files=remove_files, write_file_bytes=AsyncMock())

    async def backup(target, ctx, **kwargs):
        write_dump(target)

    transfer = full_dump_tasks.FullDumpTransfer(
        SimpleNamespace(backup=backup),
        SimpleNamespace(temp_cfg=TempUploadConfig()),
        PackConfig(),
    )

    with anyio.CancelScope() as scope:

        async def write_chunks(vfs, path, prefix, ctx):
            objects[prefix] = path.read_bytes()
            scope.cancel()
            await anyio.lowlevel.checkpoint()

        await transfer.archive(TASK_ID, {}, ROOT, vfs, write_chunks)

    assert scope.cancelled_caught
    assert not directory.exists()
    assert not objects
    vfs.write_file_bytes.assert_not_awaited()
