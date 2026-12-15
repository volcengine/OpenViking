# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

import hashlib
import io
import json
import time
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock
from uuid import uuid4

import httpx
import pytest
from starlette.datastructures import UploadFile

from openviking.server.config import PackConfig, ServerConfig, TempUploadConfig
from openviking.server.identity import RequestContext, ResolvedIdentity, Role
from openviking.server.routers import pack, tasks
from openviking.server.temp_upload_store import TempUploadStore
from openviking.service import pack_tasks
from openviking.service.full_dump_tasks import FullDumpTransfer, validate_paths
from openviking.service.task_domain import TaskRecord, TaskStatus
from openviking.service.task_store import PersistentTaskStore
from openviking.service.task_tracker import TaskTracker
from openviking.service.task_work_index import prepare_task_payload
from openviking.storage.viking_fs import VikingFS
from openviking_cli.exceptions import (
    FailedPreconditionError,
    InvalidArgumentError,
    NotFoundError,
    PermissionDeniedError,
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
async def test_full_dump_http_boundary(monkeypatch, role):
    submitted = {"task_id": TASK_ID, "status": "accepted"}
    handler = SimpleNamespace(
        submit=AsyncMock(return_value=submitted),
        full_index=AsyncMock(return_value={"files": []}),
        upload_full_file=AsyncMock(return_value="shared_1"),
    )
    monkeypatch.setattr(pack, "get_service", lambda: SimpleNamespace(pack_tasks=handler))
    record = task_record()
    tracker = SimpleNamespace(
        get=AsyncMock(return_value=record),
        list_tasks=AsyncMock(return_value=[record]),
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
        base_url="http://testserver",
        headers={"X-API-Key": ROOT_KEY},
    ) as client:
        for op, body in [
            ("backup", None),
            ("restore", {"files": [{"path": MANIFEST, "temp_file_id": "shared_1"}]}),
        ]:
            response = await client.post(f"/api/v1/pack/{op}-full", json=body)
            assert response.status_code == (202 if role == Role.ROOT else 403), response.text
            if role == Role.ROOT:
                assert response.json()["result"] == submitted
        for suffix, response in [
            (
                "upload",
                await client.post("/api/v1/pack/upload-full", files={"file": ("m", b"data")}),
            ),
            ("index", await client.get(f"/api/v1/pack/download-full/{TASK_ID}")),
        ]:
            assert response.status_code == (200 if role == Role.ROOT else 403), (
                suffix,
                response.text,
            )
        status = await client.get(f"/api/v1/tasks/{TASK_ID}")
        assert status.status_code == (200 if role == Role.ROOT else 404)
        if role != Role.ROOT:
            assert (await client.get("/api/v1/tasks?include_internal=true")).json()["result"] == []
            assert (await client.post(f"/api/v1/tasks/{TASK_ID}/cancel")).status_code == 404
            handler.submit.assert_not_awaited()
            handler.upload_full_file.assert_not_awaited()


@pytest.mark.parametrize(
    "files",
    [
        [MANIFEST, "../escape"],
        [MANIFEST, "/absolute"],
        [MANIFEST, "a\\b"],
        [MANIFEST, "a", "a/b"],
        [MANIFEST, "part", "part"],
        ["part"],
    ],
)
def test_full_dump_transport_rejects_unsafe_paths(files):
    with pytest.raises(InvalidArgumentError):
        validate_paths(files, 10)


@pytest.mark.asyncio
@pytest.mark.parametrize("bad", [None, "missing", "size", "duplicate-id", "budget"])
async def test_full_restore_stages_complete_inventory_before_calling_core(tmp_path, bad):
    files = archive_files()
    uploads = [{"path": name, "temp_file_id": name} for name in files]
    if bad == "missing":
        uploads.pop()
    if bad == "duplicate-id":
        uploads[1]["temp_file_id"] = MANIFEST
    staged = []

    async def resolve(upload_id, ctx, *, purpose):
        path = tmp_path / str(len(staged))
        path.write_bytes(files[upload_id])
        staged.append(path)

        async def cleanup():
            path.unlink(missing_ok=True)

        return SimpleNamespace(local_path=str(path), cleanup=cleanup)

    async def size(upload_id, ctx, **kwargs):
        return len(files[upload_id]) + (bad == "size" and upload_id == PART)

    async def restore(directory, ctx, *, maintenance, before_write):
        staged.append(Path(directory))
        assert ctx == ROOT and maintenance
        assert {name: (Path(directory) / name).read_bytes() for name in files} == files
        await before_write()

    dump = SimpleNamespace(restore=AsyncMock(side_effect=restore))
    store = SimpleNamespace(
        resolve_for_consume=resolve,
        full_dump_upload_size=size,
        temp_cfg=SimpleNamespace(shared_max_size_bytes=1024),
    )
    transfer = FullDumpTransfer(
        dump, store, PackConfig(full_dump_max_bytes=1 if bad == "budget" else 1024)
    )
    before_write = AsyncMock()
    if bad:
        with pytest.raises(InvalidArgumentError):
            await transfer.restore(uploads, ROOT, before_write)
        dump.restore.assert_not_awaited()
    else:
        await transfer.restore(uploads, ROOT, before_write)
        before_write.assert_awaited_once()
    assert not any(path.exists() for path in staged)


@pytest.mark.asyncio
async def test_full_dump_task_roundtrip_and_upload_isolation(tmp_path, monkeypatch):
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

    async def restore(directory, ctx, *, maintenance, before_write):
        assert ctx.role == Role.ROOT and maintenance
        assert {
            name: (Path(directory) / name).read_bytes() for name in expected_files
        } == expected_files
        await before_write()

    monkeypatch.setattr(pack_tasks, "get_queue_manager", lambda: SimpleNamespace(enqueue=enqueue))
    handler = pack_tasks.PackTasks(SimpleNamespace(_ensure_initialized=lambda: vfs))
    handler.full_dump_factory = lambda: SimpleNamespace(backup=backup, restore=restore)
    handler.full_dump_config = PackConfig()
    handler.full_restore_exclusive = lambda: True
    handler.upload_store = TempUploadStore(
        ServerConfig(temp_upload=TempUploadConfig(ttl_seconds=0))
    )
    backup_task = await handler.submit("backup_full", {"max_part_size": None}, ROOT)
    backup_id = backup_task["task_id"]
    assert backup_task["status"] == "accepted"
    with pytest.raises(FailedPreconditionError):
        await handler.full_index(backup_id, ROOT)

    await handler.on_dequeue(queued.pop())
    index = await handler.full_index(backup_id, ROOT)
    uploads = []
    for position, item in enumerate(index["files"]):
        prefix = f"{pack_tasks.FULL_DUMP_ARTIFACT_DIR}/{backup_id}/{position}"
        entries = await vfs.ls(prefix, ctx=ROOT)
        assert "size" not in {entry["name"] for entry in entries}
        size, stream = await handler.download_full_file(backup_id, position, ROOT)
        blob = b"".join([chunk async for chunk in stream])
        assert size == len(blob) == item["size"]
        assert hashlib.sha256(blob).hexdigest() == item["sha256"]
        upload = await handler.upload_full_file(UploadFile(io.BytesIO(blob), filename="part"), ROOT)
        uploads.append({"path": item["path"], "temp_file_id": upload})
        with pytest.raises(PermissionDeniedError):
            await handler.upload_store.resolve_for_consume(upload, ROOT)

    stranger = RequestContext(UserIdentifier(ROOT.account_id, "other"), Role.ROOT)
    with pytest.raises(PermissionDeniedError):
        await handler.submit("restore_full", {"files": uploads}, stranger)
    ordinary_id = await handler.upload_store.save_upload(
        UploadFile(io.BytesIO(b"ordinary"), filename="part"),
        "shared",
        ROOT,
    )
    with pytest.raises(PermissionDeniedError):
        await handler.submit(
            "restore_full",
            {"files": [{**uploads[0], "temp_file_id": ordinary_id}, *uploads[1:]]},
            ROOT,
        )
    with monkeypatch.context() as patch:
        read_meta = handler.upload_store._read_shared_meta

        async def read_expired(*args):
            return {**await read_meta(*args), "created_at": time.time() - 60}

        patch.setattr(handler.upload_store, "_read_shared_meta", read_expired)
        patch.setattr(handler.upload_store.temp_cfg, "ttl_seconds", 30)
        with pytest.raises(PermissionDeniedError, match="expired"):
            await handler.submit("restore_full", {"files": uploads}, ROOT)

    restored = await handler.submit("restore_full", {"files": uploads}, ROOT)
    owner = {"account_id": ROOT.account_id, "user_id": ROOT.user.user_id}
    assert (await tracker.get(restored["task_id"], **owner)).status == TaskStatus.PENDING
    await handler.on_dequeue(queued.pop())
    assert (await tracker.get(restored["task_id"], **owner)).result == {"restored": True}

    assert not (await tracker.delete_expired()).deleted
    monkeypatch.setattr(tracker, "TTL_COMPLETED", -1)
    with pytest.raises(NotFoundError):
        await handler.full_index(backup_id, ROOT)
    tracker.pack_artifact_cleanup = handler.cleanup_expired
    await tracker.delete_expired()
    assert not await vfs.exists(f"viking://upload/.full-dump-artifacts/{backup_id}", ctx=ROOT)


@pytest.mark.asyncio
async def test_full_restore_redelivery_cannot_repeat_writes(monkeypatch):
    tracker = SimpleNamespace(
        get=AsyncMock(
            return_value=task_record(
                "pack_restore_full",
                status=TaskStatus.RUNNING,
                stage="writing",
                result={"target_may_be_partial": True},
            )
        ),
        fail=AsyncMock(),
    )
    monkeypatch.setattr(pack_tasks, "get_task_tracker", lambda: tracker)
    metadata = SimpleNamespace(
        task_id=TASK_ID, account_id=ROOT.account_id, user_id=ROOT.user.user_id
    )
    monkeypatch.setattr(pack_tasks, "extract_task_metadata", lambda _: metadata)
    handler = pack_tasks.PackTasks(None)
    handler.full_dump_factory = AsyncMock()
    await handler.on_dequeue(
        {
            "role": str(Role.ROOT),
            "group_ids": [],
            "actor_peer_id": None,
            "from_oauth": False,
            "operation": "restore_full",
            "args": {"files": []},
        }
    )
    handler.full_dump_factory.assert_not_called()
    assert tracker.fail.call_args.kwargs["result"]["target_may_be_partial"]
