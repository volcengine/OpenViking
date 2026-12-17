# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

import hashlib
import io
import json
import time
from contextlib import asynccontextmanager
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch
from uuid import uuid4

import anyio
import httpx
import pytest
from starlette.datastructures import UploadFile

from openviking.server.config import PackConfig, ServerConfig, TempUploadConfig
from openviking.server.identity import RequestContext, ResolvedIdentity, Role
from openviking.server.routers import pack, resources, tasks
from openviking.server.temp_upload_store import TempUploadStore
from openviking.service import full_dump_tasks, pack_tasks
from openviking.service.full_dump_tasks import FullDumpTransfer
from openviking.service.task_domain import TaskRecord, TaskStatus
from openviking.service.task_store import PersistentTaskStore
from openviking.service.task_tracker import TaskTracker
from openviking.service.task_work_index import prepare_task_payload
from openviking.storage.viking_fs import VikingFS
from openviking_cli.exceptions import (
    FailedPreconditionError,
    InvalidArgumentError,
    NotInitializedError,
    PermissionDeniedError,
    UnauthenticatedError,
)
from openviking_cli.session.user_id import UserIdentifier
from tests.server.test_auth import ROOT_KEY, _build_auth_http_test_app
from tests.test_task_tracker import _FakeAgfs
from tests.utils.mock_agfs import MockLocalAGFS
from tests.utils.watch_fixtures import local_viking_fs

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


def pack_app(role=Role.ROOT, *, include_tasks=False, include_resources=False):
    app = _build_auth_http_test_app(
        ResolvedIdentity(role, account_id="acct", user_id="admin", group_ids=()),
        root_api_key=ROOT_KEY,
    )
    app.include_router(pack.router)
    app.include_router(pack.full_router)
    if include_tasks:
        app.include_router(tasks.router)
    if include_resources:
        app.include_router(resources.router)
        app.state.api_key_manager = SimpleNamespace(
            resolve_identity=AsyncMock(
                return_value=ResolvedIdentity(
                    role, account_id="acct", user_id="admin", group_ids=()
                )
            )
        )
    return app


def pack_client(role=Role.ROOT, **kwargs):
    app = pack_app(role, **kwargs)
    return httpx.AsyncClient(
        transport=httpx.ASGITransport(app), base_url="http://test", headers={"X-API-Key": ROOT_KEY}
    )


def task_record(task_type="pack_backup_full", **kwargs):
    return TaskRecord(
        task_id=TASK_ID, account_id="acct", user_id="admin", task_type=task_type, **kwargs
    )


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
    monkeypatch.setattr(resources, "get_service", lambda: SimpleNamespace(pack_tasks=handler))
    record = task_record(f"pack_{operation}_full")
    tracker = SimpleNamespace(
        get=AsyncMock(return_value=record), list_tasks=AsyncMock(return_value=[record])
    )
    monkeypatch.setattr(tasks, "get_task_tracker", lambda: tracker)
    body = {}
    if operation == "restore":
        body.update(manifest_temp_file_id="shared_1", part_temp_file_ids=[])
    async with pack_client(role, include_tasks=True, include_resources=True) as client:
        response = await client.post(f"/api/v1/admin/full-{operation}", json=body)
        assert response.status_code == (202 if role == Role.ROOT else 403), response.text
        if role == Role.ROOT:
            assert response.json()["result"] == submitted
            ordinary = await client.post("/api/v1/pack/backup", json={"full": False})
            assert ordinary.status_code == 403
        else:
            handler.submit.assert_not_awaited()
            handler.submit_full_restore.assert_not_awaited()
            assert (await client.get("/api/v1/tasks?include_internal=true")).json()["result"] == []
            assert (await client.post(f"/api/v1/tasks/{TASK_ID}/cancel")).status_code == 404
        status = await client.get(f"/api/v1/tasks/{TASK_ID}")
        assert status.status_code == (200 if role == Role.ROOT else 404)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "operation,options",
    [("backup", {"wait": True}), ("backup", {"include_vectors": False})]
    + [
        ("restore", options)
        for options in (
            {"wait": True},
            {"on_conflict": "overwrite"},
            {"vector_mode": "recompute"},
            {"manifest_temp_file_id": " "},
            {"part_temp_file_ids": [""]},
        )
    ],
)
async def test_full_dump_rejects_conflicting_options(monkeypatch, operation, options):
    handler = SimpleNamespace(submit=AsyncMock(), submit_full_restore=AsyncMock())
    monkeypatch.setattr(pack, "get_service", lambda: SimpleNamespace(pack_tasks=handler))
    body = {}
    if operation == "restore":
        body.update(manifest_temp_file_id="manifest", part_temp_file_ids=[])
    async with pack_client() as client:
        response = await client.post(f"/api/v1/admin/full-{operation}", json={**body, **options})
    assert response.status_code in {400, 422}, response.text
    handler.submit.assert_not_awaited()
    handler.submit_full_restore.assert_not_awaited()


@pytest.mark.asyncio
async def test_full_backup_requires_config():
    handler = pack_tasks.PackTasks(SimpleNamespace())
    handler.full_dump_factory = SimpleNamespace
    handler.upload_store = TempUploadStore(ServerConfig())
    with pytest.raises(NotInitializedError, match="Full dump task storage"):
        await handler.submit("backup_full", {}, ROOT)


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
            "/api/v1/admin/full-backup", json={"wait": False, "include_vectors": True}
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


@pytest.mark.asyncio
async def test_full_restore_cancellation_cleans_up_resolved_uploads(tmp_path, monkeypatch):
    manifest = tmp_path / "uploaded-manifest"
    manifest.write_text(json.dumps({"files": {PART: {"size": len(CONTENT)}}}))
    files = [{"path": MANIFEST, "temp_file_id": "manifest"}, {"path": PART, "temp_file_id": "part"}]
    dump = SimpleNamespace(restore=AsyncMock())
    transfer = FullDumpTransfer(dump, None, PackConfig())
    monkeypatch.setattr(
        transfer,
        "uploaded_sizes",
        AsyncMock(return_value={MANIFEST: manifest.stat().st_size, PART: len(CONTENT)}),
    )

    async def cleanup():
        await anyio.lowlevel.checkpoint()
        manifest.unlink()

    with anyio.CancelScope() as scope:

        async def resolve(upload_id, *args, **kwargs):
            if upload_id == "manifest":
                return SimpleNamespace(local_path=str(manifest), cleanup=cleanup)
            scope.cancel()
            await anyio.lowlevel.checkpoint()
            raise AssertionError("Cancelled resolver resumed unexpectedly")

        transfer.store = SimpleNamespace(resolve_for_consume=resolve)
        await transfer.restore(
            files, ROOT, AsyncMock(), resolver_factory=pack_tasks.build_store_part_resolver
        )
    assert scope.cancelled_caught
    assert not manifest.exists()
    dump.restore.assert_not_awaited()


@pytest.mark.asyncio
@pytest.mark.parametrize("credential", ["missing", "invalid_key", "invalid_token"])
async def test_temp_upload_rejects_credentials_before_reading_multipart(credential):
    app = pack_app(include_resources=True)
    app.state.api_key_manager.resolve_identity.side_effect = UnauthenticatedError("Invalid API key")
    body_read = False

    async def body():
        nonlocal body_read
        body_read = True
        yield b"malformed multipart data"

    headers = {"Content-Type": "multipart/form-data; boundary=upload"}
    if credential == "invalid_key":
        headers["X-API-Key"] = "invalid"
    params = {"token": "invalid"} if credential == "invalid_token" else None
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app), base_url="http://test"
    ) as client:
        response = await client.post(
            "/api/v1/resources/temp_upload", headers=headers, params=params, content=body()
        )
    assert response.status_code == 401, response.text
    assert not body_read


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "paths,max_files,duplicate_id",
    [
        ([MANIFEST, "../escape"], 10, False),
        ([MANIFEST, "/absolute"], 10, False),
        ([MANIFEST, "a\\b"], 10, False),
        ([MANIFEST, "a", "a/b"], 10, False),
        ([MANIFEST, "part", "part"], 10, False),
        (["part"], 10, False),
        ([MANIFEST, PART], 1, False),
        ([MANIFEST, PART], 10, True),
    ],
)
async def test_full_restore_rejects_invalid_upload_list_without_storage_reads(
    monkeypatch, paths, max_files, duplicate_id
):
    store = SimpleNamespace(_read_shared_meta=AsyncMock(), hold_pack_uploads=AsyncMock())
    handler = pack_tasks.PackTasks(SimpleNamespace())
    handler.upload_store = store
    handler.full_dump_factory = lambda: None
    handler.full_dump_config = PackConfig(full_dump_max_files=max_files)
    handler.full_restore_exclusive = lambda: True
    files = [
        {"path": path, "temp_file_id": f"shared-{0 if duplicate_id else index}"}
        for index, path in enumerate(paths)
    ]
    with pytest.raises(InvalidArgumentError):
        await handler.submit("restore_full", {"files": files}, ROOT)
    store._read_shared_meta.assert_not_awaited()
    store.hold_pack_uploads.assert_not_called()


@pytest.mark.asyncio
@pytest.mark.parametrize("directory_count", [1, 24])
@pytest.mark.parametrize("budget", [None, "total", "manifest"])
async def test_full_restore_admission_reads_metadata_once_under_locks(
    tmp_path, monkeypatch, caplog, directory_count, budget
):
    vfs = local_viking_fs(tmp_path / "store")
    monkeypatch.setattr("openviking.server.temp_upload_store.get_viking_fs", lambda: vfs)
    tracker = SimpleNamespace(create=AsyncMock(return_value=task_record()))
    queue = SimpleNamespace(enqueue=AsyncMock())
    monkeypatch.setattr(pack_tasks, "get_task_tracker", lambda: tracker)
    monkeypatch.setattr(pack_tasks, "get_queue_manager", lambda: queue)
    handler = pack_tasks.PackTasks(SimpleNamespace(_ensure_initialized=lambda: vfs))
    handler.full_dump_factory = lambda: None
    file_count = 1000 if budget is None else 3
    handler.full_dump_config = PackConfig(
        full_dump_max_bytes=file_count - 1 if budget == "total" else 1024,
        full_dump_manifest_max_bytes=1 if budget == "manifest" else 1024,
    )
    handler.full_restore_exclusive = lambda: True
    store = TempUploadStore(ServerConfig(temp_upload=TempUploadConfig(ttl_seconds=0)))
    handler.upload_store = store
    files = []
    for index in range(file_count):
        bucket = f"202612{16 + (index % directory_count) // 24:02d}{index % directory_count:02d}"
        leaf = f"{index:032x}"
        upload_id = f"{bucket}-{leaf}"
        temp_file_id = f"shared_{upload_id}"
        files.append(
            {
                "path": MANIFEST if index == 0 else f"part-{index}.ovpack",
                "temp_file_id": temp_file_id,
            }
        )
        await vfs.write_file(
            f"viking://upload/{bucket}/{leaf}/meta",
            json.dumps(
                {
                    "temp_file_id": temp_file_id,
                    "account": ROOT.account_id,
                    "user": ROOT.user.user_id,
                    "role": Role.ROOT,
                    "created_at": time.time(),
                    "size": 2 if budget == "manifest" and index == 0 else 1,
                }
            ),
            ctx=ROOT,
        )
    expected_directories = min(directory_count, file_count)
    active = set()
    lock_dir = store._lock_shared_upload_dir
    release = AsyncMock(wraps=vfs._async_agfs.pathlock_release)
    monkeypatch.setattr(vfs._async_agfs, "pathlock_release", release)

    @asynccontextmanager
    async def tracked_lock(uri, ctx):
        async with lock_dir(uri, ctx) as lease:
            assert lease is not None
            active.add(uri)
            try:
                yield lease
            finally:
                active.remove(uri)

    monkeypatch.setattr(store, "_lock_shared_upload_dir", tracked_lock)
    read_meta = store._read_shared_meta

    async def read_under_locks(upload_id, ctx):
        assert len(active) == expected_directories
        tracker.create.assert_not_awaited()
        return await read_meta(upload_id, ctx)

    reader = AsyncMock(side_effect=read_under_locks)
    monkeypatch.setattr(store, "_read_shared_meta", reader)
    caplog.set_level("INFO", logger="openviking.server.temp_upload_store")
    if budget:
        with pytest.raises(InvalidArgumentError, match="size limit"):
            await handler.submit("restore_full", {"files": files}, ROOT)
        tracker.create.assert_not_awaited()
        queue.enqueue.assert_not_awaited()
    else:
        assert (await handler.submit("restore_full", {"files": files}, ROOT))[
            "status"
        ] == "accepted"
        tracker.create.assert_awaited_once()
        queue.enqueue.assert_awaited_once()
    assert reader.await_count == len(files)
    assert not active
    assert release.await_count == expected_directories
    assert f"file_count={file_count} directory_count={expected_directories}" in caplog.text
    assert f"metadata_reads={file_count}" in caplog.text
    assert "acquire_ms=" in caplog.text and "hold_ms=" in caplog.text


@pytest.mark.asyncio
@pytest.mark.parametrize("bad", [None, "missing", "size"])
async def test_full_restore_task_and_upload_isolation(tmp_path, monkeypatch, bad):
    vfs = VikingFS(agfs=MockLocalAGFS(root_path=tmp_path / "store"))
    monkeypatch.setattr("openviking.server.temp_upload_store.get_viking_fs", lambda: vfs)
    tracker = TaskTracker(PersistentTaskStore(_FakeAgfs()))
    monkeypatch.setattr(pack_tasks, "get_task_tracker", lambda: tracker)
    queued = []
    expected_files = {
        MANIFEST: b"",
        PART: CONTENT,
        "accounts/acct/data/part-0000.ovpack": b"second",
    }
    expected_files[MANIFEST] = json.dumps(
        {
            "files": {
                name: {"size": len(data)}
                for name, data in expected_files.items()
                if name != MANIFEST
            }
        }
    ).encode()

    async def enqueue(queue, data):
        assert queue == "Pack"
        payload, _ = prepare_task_payload(data)
        queued.append(payload)

    async def restore(manifest_path, ctx, *, maintenance, before_write, file_paths):
        assert ctx.role == Role.ROOT and maintenance
        paths = {MANIFEST: Path(manifest_path), **file_paths}
        assert {name: path.read_bytes() for name, path in paths.items()} == expected_files
        assert all(path.name.startswith("ov_shared_upload_") for path in paths.values())
        await before_write()

    monkeypatch.setattr(pack_tasks, "get_queue_manager", lambda: SimpleNamespace(enqueue=enqueue))
    handler = pack_tasks.PackTasks(SimpleNamespace(_ensure_initialized=lambda: vfs))
    dump = SimpleNamespace(restore=AsyncMock(side_effect=restore))
    handler.full_dump_factory = lambda: dump
    handler.full_dump_config = PackConfig()
    handler.full_restore_exclusive = lambda: True
    handler.upload_store = TempUploadStore(
        ServerConfig(temp_upload=TempUploadConfig(ttl_seconds=0))
    )
    monkeypatch.setattr(pack, "get_service", lambda: SimpleNamespace(pack_tasks=handler))
    monkeypatch.setattr(resources, "get_service", lambda: SimpleNamespace(pack_tasks=handler))
    app = pack_app(include_resources=True)
    app.state.config.temp_upload.default_mode = "shared"
    client = httpx.AsyncClient(
        transport=httpx.ASGITransport(app), base_url="http://test", headers={"X-API-Key": ROOT_KEY}
    )
    if bad is None:
        for options in ({"upload_mode": "local"},):
            response = await client.post(
                "/api/v1/resources/temp_upload", files={"file": ("part", CONTENT)}, data=options
            )
            assert response.status_code == 403, response.text
    uploads = []
    for name, blob in expected_files.items():
        if bad == "size" and name == PART:
            blob += b"changed"
        response = await client.post(
            "/api/v1/resources/temp_upload",
            files={"file": ("part", blob)},
            data={} if name == MANIFEST else {"upload_mode": "shared"},
        )
        assert response.status_code == 200, response.text
        upload = response.json()["result"]["temp_file_id"]
        uploads.append({"path": name, "temp_file_id": upload})
    if bad:
        if bad == "missing":
            uploads.pop()
        with pytest.raises(InvalidArgumentError):
            await handler._full_transfer("restore_full", ROOT).restore(
                uploads, ROOT, AsyncMock(), resolver_factory=pack_tasks.build_store_part_resolver
            )
        dump.restore.assert_not_awaited()
        await client.aclose()
        return
    for item in uploads:
        with pytest.raises(PermissionDeniedError):
            await handler.upload_store.resolve_for_consume(
                item["temp_file_id"], RequestContext(ROOT.user, Role.ADMIN)
            )

    stranger = RequestContext(UserIdentifier(ROOT.account_id, "other"), Role.ROOT)
    with pytest.raises(PermissionDeniedError):
        await handler.submit("restore_full", {"files": uploads}, stranger)
    ordinary_id = await handler.upload_store.save_upload(
        UploadFile(io.BytesIO(b"ordinary"), filename="part"),
        "shared",
        RequestContext(ROOT.user, Role.ADMIN),
    )
    with pytest.raises(PermissionDeniedError):
        await handler.submit(
            "restore_full",
            {"files": [{**uploads[0], "temp_file_id": ordinary_id}, *uploads[1:]]},
            ROOT,
        )
    with monkeypatch.context() as patches:
        read_meta = handler.upload_store._read_shared_meta

        async def read_expired(*args):
            return {**await read_meta(*args), "created_at": time.time() - 60}

        patches.setattr(handler.upload_store, "_read_shared_meta", read_expired)
        patches.setattr(handler.upload_store.temp_cfg, "ttl_seconds", 30)
        with pytest.raises(PermissionDeniedError, match="expired"):
            await handler.submit("restore_full", {"files": uploads}, ROOT)

    manifest_id = uploads[0]["temp_file_id"]
    part_ids = [item["temp_file_id"] for item in sorted(uploads[1:], key=lambda item: item["path"])]
    with monkeypatch.context() as patches:
        patches.setattr(handler, "full_restore_exclusive", lambda: False)
        with pytest.raises(FailedPreconditionError, match="exclusive"):
            await handler.submit_full_restore(manifest_id, part_ids, ROOT)
    with pytest.raises(InvalidArgumentError, match="count"):
        await handler.submit_full_restore(manifest_id, [], ROOT)
    response = await client.post(
        "/api/v1/admin/full-restore",
        json={
            "wait": False,
            "manifest_temp_file_id": manifest_id,
            "part_temp_file_ids": part_ids,
        },
    )
    assert response.status_code == 202, response.text
    restored = response.json()["result"]
    owner = {"account_id": ROOT.account_id, "user_id": ROOT.user.user_id}
    assert (await tracker.get(restored["task_id"], **owner)).status == TaskStatus.PENDING
    with (
        patch.object(
            handler.upload_store, "_read_shared_meta", wraps=handler.upload_store._read_shared_meta
        ) as read_meta,
        patch.object(vfs, "exists", wraps=vfs.exists) as exists,
    ):
        await handler.on_dequeue(queued.pop())
    assert read_meta.await_count == len(uploads)
    assert not any("/content" in call.args[0] for call in exists.await_args_list)
    assert (await tracker.get(restored["task_id"], **owner)).result == {"restored": True}
    assert not Path(dump.restore.call_args.args[0]).exists()
    assert not any(path.exists() for path in dump.restore.call_args.kwargs["file_paths"].values())

    await client.aclose()


@pytest.mark.asyncio
@pytest.mark.parametrize("bad", ["missing-content", "wrong-owner", "wrong-role", "wrong-account"])
async def test_full_restore_cached_metadata_still_rejects_invalid_uploads(
    tmp_path, monkeypatch, bad
):
    vfs = SimpleNamespace(
        exists=AsyncMock(), read_file_bytes=AsyncMock(side_effect=FileNotFoundError())
    )
    monkeypatch.setattr("openviking.server.temp_upload_store.get_viking_fs", lambda: vfs)
    download = tmp_path / "download"
    download.touch()
    monkeypatch.setattr(
        "openviking.server.temp_upload_store._create_temp_file", lambda **_: str(download)
    )
    store = TempUploadStore(ServerConfig())
    reader = AsyncMock()
    monkeypatch.setattr(store, "_read_shared_meta", reader)
    meta = {
        "temp_file_id": "shared_part",
        "account": "other" if bad == "wrong-account" else ROOT.account_id,
        "user": "other" if bad == "wrong-owner" else ROOT.user.user_id,
        "role": Role.ADMIN if bad == "wrong-role" else Role.ROOT,
        "storage_uri": "viking://upload/part/content",
    }
    with pytest.raises(PermissionDeniedError):
        await store.resolve_for_consume("shared_part", ROOT, _shared_meta=meta)
    reader.assert_not_awaited()
    vfs.exists.assert_not_awaited()
    if bad == "missing-content":
        assert not download.exists()
    else:
        vfs.read_file_bytes.assert_not_awaited()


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
