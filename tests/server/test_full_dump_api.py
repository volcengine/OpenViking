# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

import asyncio
import hashlib
import io
import json
import threading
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
from openviking.service.pack import full_dump as full_dump_tasks
from openviking.service.pack import tasks as pack_tasks
from openviking.service.task.domain import TaskRecord, TaskStatus
from openviking.service.task.store_file import FileTaskWorkStore
from openviking.service.task.tracker import TaskTracker
from openviking.service.task.work_index import prepare_task_payload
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


def pack_app(role=Role.ROOT, *, auth_mode="api_key"):
    if auth_mode == "trusted":
        app = _build_auth_http_test_app(None, auth_mode="trusted", root_api_key=ROOT_KEY)
        for router in (pack.router, pack.full_router, resources.router, tasks.router):
            app.include_router(router)
        return app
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
    agfs = _FakeAgfs()
    tracker = TaskTracker(FileTaskWorkStore(agfs))
    queued = []

    async def enqueue(queue, data):
        payload, _ = prepare_task_payload(data)
        queued.append(payload)

    monkeypatch.setattr(pack_tasks, "get_task_tracker", lambda: tracker)
    monkeypatch.setattr(tasks, "get_task_tracker", lambda: tracker)
    monkeypatch.setattr(pack_tasks, "get_queue_manager", lambda: SimpleNamespace(enqueue=enqueue))
    handler = pack_tasks.PackTasks(SimpleNamespace(_ensure_initialized=lambda: vfs))
    handler.full_dump_config = PackConfig()
    handler.full_restore_exclusive = lambda: True
    handler.upload_store = TempUploadStore(
        ServerConfig(temp_upload=TempUploadConfig(ttl_seconds=0))
    )
    monkeypatch.setattr(pack, "get_service", lambda: SimpleNamespace(pack_tasks=handler))
    return SimpleNamespace(handler=handler, tracker=tracker, queued=queued, agfs=agfs)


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
@pytest.mark.parametrize(
    "endpoint", ["/api/v1/resources/temp_upload", "/api/v1/admin/full-restore/upload"]
)
async def test_temp_upload_rejects_credentials_before_reading_multipart(credential, endpoint):
    app = pack_app()
    app.dependency_overrides.clear()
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
            endpoint,
            headers=headers,
            params={"token": "invalid"} if credential == "invalid_token" else None,
            content=body(),
        )
    assert response.status_code == 401, response.text
    assert not body_read


@pytest.mark.asyncio
@pytest.mark.parametrize("auth_mode", ["api_key", "trusted", "trusted_tenant"])
async def test_full_backup_task_download(full_runtime, auth_mode, monkeypatch):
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
    app = pack_app(auth_mode="trusted" if auth_mode.startswith("trusted") else "api_key")
    async with pack_client(app=app) as client:
        if auth_mode == "trusted_tenant":
            client.headers.update(
                {
                    "X-OpenViking-Account": "acct",
                    "X-OpenViking-User": "admin",
                    "X-OpenViking-Role": "admin",
                }
            )
        response = await client.post("/api/v1/admin/full-backup", json={})
        assert response.status_code == 202, response.text
        task_id = response.json()["result"]["task_id"]
        task_path = f"/api/v1/tasks/{task_id}"
        path = f"/api/v1/pack/download/{task_id}"
        response = await client.get(task_path)
        if auth_mode == "trusted_tenant":
            assert response.status_code == 404, response.text
            assert (await client.get(path)).status_code == 403
            for header in ("X-OpenViking-Account", "X-OpenViking-User", "X-OpenViking-Role"):
                del client.headers[header]
            response = await client.get(task_path)
        assert response.status_code == 200, response.text
        await handler.on_dequeue(queued.pop())
        if auth_mode != "trusted_tenant":
            # Same-owner reads load persisted records without the submitter's cache.
            reader = TaskTracker(FileTaskWorkStore(full_runtime.agfs))
            monkeypatch.setattr(tasks, "get_task_tracker", lambda: reader)
            monkeypatch.setattr(pack_tasks, "get_task_tracker", lambda: reader)
        response = await client.get(task_path, params={"include_events": True})
        assert response.status_code == 200, response.text
        assert response.json()["result"]["status"] == "completed"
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
        if auth_mode.startswith("trusted"):
            for endpoint in (task_path, path, *(item["download_path"] for item in files)):
                response = await client.get(endpoint, headers={"X-API-Key": "wrong"})
                assert response.status_code == 401, response.text
            for headers in (
                {"X-OpenViking-Account": "other", "X-OpenViking-User": "admin"},
                {"X-OpenViking-Account": "acct", "X-OpenViking-User": "other"},
            ):
                for endpoint in (task_path, path, *(item["download_path"] for item in files)):
                    response = await client.get(endpoint, headers=headers)
                    assert response.status_code == 404, response.text
            assert (await client.post(f"{task_path}/cancel")).status_code == 403
            assert (await client.get("/api/v1/tasks")).status_code == 200


@pytest.mark.asyncio
@pytest.mark.parametrize("task_type", ["pack_export", "pack_backup", "session_commit"])
async def test_trusted_root_fallback_does_not_expose_ordinary_tasks(full_runtime, task_type):
    task = await full_runtime.tracker.create(task_type, account_id="acct", user_id="admin")
    async with pack_client(app=pack_app(auth_mode="trusted")) as client:
        for endpoint in (
            f"/api/v1/tasks/{task.task_id}",
            f"/api/v1/tasks/{task.task_id}?include_events=true",
            f"/api/v1/pack/download/{task.task_id}",
            f"/api/v1/pack/download/{task.task_id}/manifest",
            f"/api/v1/pack/download/{task.task_id}/parts/1",
        ):
            response = await client.get(endpoint)
            assert response.status_code == 404, response.text


class InterruptedRestore(BaseException):
    """Simulate a worker stopping after its write state has been persisted."""


@pytest.mark.asyncio
@pytest.mark.parametrize("tenant_headers", [False, True])
@pytest.mark.parametrize("upload_mode", ["local", "shared"])
async def test_root_cannot_upload_tenant_data(
    full_runtime, tenant_headers, upload_mode, monkeypatch
):
    app = pack_app()
    app.dependency_overrides.clear()
    app.state.api_key_manager.resolve_identity.return_value = ResolvedIdentity(Role.ROOT)
    body_read = False
    build_store = AsyncMock()
    monkeypatch.setattr(TempUploadStore, "build", build_store)

    async def body():
        nonlocal body_read
        body_read = True
        yield (
            f'--upload\r\nContent-Disposition: form-data; name="upload_mode"\r\n\r\n'
            f"{upload_mode}\r\n--upload--\r\n"
        ).encode()

    headers = {"Content-Type": "multipart/form-data; boundary=upload"}
    if tenant_headers:
        headers.update({"X-OpenViking-Account": "default", "X-OpenViking-User": "default"})
    async with pack_client(app=app) as client:
        response = await client.post(
            "/api/v1/resources/temp_upload", headers=headers, content=body()
        )
    assert response.status_code == 403, response.text
    assert response.json()["error"]["code"] == "PERMISSION_DENIED"
    assert not body_read
    build_store.assert_not_called()


@pytest.mark.asyncio
async def test_full_restore_validation_yields_to_event_loop(full_runtime, monkeypatch):
    handler, store = full_runtime.handler, full_runtime.handler.upload_store
    dump = SimpleNamespace(restore=AsyncMock())
    handler.full_dump_factory = lambda: dump
    uploads = []
    for name, blob in (
        (MANIFEST, json.dumps({"files": {PART: {"size": len(CONTENT)}}}).encode()),
        (PART, CONTENT),
    ):
        uploads.append(
            await store.save_full_restore_upload(UploadFile(io.BytesIO(blob), filename=name), ROOT)
        )
    metadata_reads = AsyncMock(wraps=store._read_shared_meta)
    monkeypatch.setattr(store, "_read_shared_meta", metadata_reads)
    transfer = handler._full_transfer("restore_full", ROOT)
    files = await transfer.bundle_uploads(uploads[0], uploads[1:], ROOT)
    metadata_reads.assert_awaited_once()

    loop = asyncio.get_running_loop()
    started, release = asyncio.Event(), threading.Event()
    validate = full_dump_tasks.validate_paths
    validations = []

    def slow_validation(names, limit):
        validations.append(names)
        loop.call_soon_threadsafe(started.set)
        assert release.wait(5), "Path validation blocked the event loop"
        validate(names, limit)

    monkeypatch.setattr(full_dump_tasks, "validate_paths", slow_validation)
    for operation in (
        lambda: handler.submit("restore_full", {"files": files}, ROOT),
        lambda: handler.on_dequeue(full_runtime.queued.pop()),
    ):
        started.clear()
        release.clear()
        task = asyncio.create_task(operation())
        try:
            await asyncio.wait_for(started.wait(), timeout=2)
            # The loop can run while path validation is deliberately blocked.
            assert not task.done()
            await asyncio.sleep(0)
        finally:
            release.set()
            await task
    assert len(validations) == 2  # Once at admission and once in the worker.
    dump.restore.assert_awaited_once()


@pytest.mark.asyncio
@pytest.mark.parametrize("interrupted", [False, True])
@pytest.mark.parametrize("auth_mode", ["api_key", "trusted", "trusted_tenant"])
async def test_full_restore_upload_isolation_and_replay(full_runtime, interrupted, auth_mode):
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
    if auth_mode.startswith("trusted"):
        app = pack_app(auth_mode="trusted")
        root = (
            ROOT
            if auth_mode == "trusted_tenant"
            else RequestContext(UserIdentifier("trusted", "trusted"), Role.ROOT)
        )
    else:
        app = pack_app()
        root = ROOT
    # No tenant headers and the default upload mode is local.
    async with pack_client(app=app) as client:
        if auth_mode == "trusted_tenant":
            client.headers.update(
                {
                    "X-OpenViking-Account": root.account_id,
                    "X-OpenViking-User": root.user.user_id,
                    "X-OpenViking-Role": "admin",
                }
            )
        response = await client.post(
            "/api/v1/admin/full-restore/upload",
            files={"file": ("part", CONTENT)},
            data={"upload_mode": "local"},
        )
        assert response.status_code == 400, response.text
        uploads = {}
        for name, blob in expected.items():
            response = await client.post(
                "/api/v1/admin/full-restore/upload",
                files={"file": ("part", blob)},
                data={"telemetry": "true"} if name == MANIFEST else {"upload_mode": "shared"},
            )
            assert response.status_code == 200, response.text
            if name == MANIFEST:
                assert (
                    response.json()["telemetry"]["summary"]["operation"]
                    == "pack.full_restore.upload"
                )
            uploads[name] = response.json()["result"]["temp_file_id"]
        for ctx in (
            RequestContext(root.user, Role.ADMIN),
            RequestContext(UserIdentifier(root.account_id, "other"), Role.ROOT),
            RequestContext(UserIdentifier("other", root.user.user_id), Role.ROOT),
        ):
            with pytest.raises(PermissionDeniedError):
                await handler.upload_store.resolve_for_consume(uploads[PART], ctx)
            with pytest.raises(PermissionDeniedError):
                await handler.submit_full_restore(uploads[MANIFEST], [uploads[PART]], ctx)
        ordinary = await handler.upload_store.save_upload(
            UploadFile(io.BytesIO(b"ordinary"), filename="part"),
            "shared",
            root,
        )
        with pytest.raises(PermissionDeniedError):
            await handler.submit_full_restore(ordinary, [uploads[PART]], root)
        with pytest.raises(PermissionDeniedError):
            await handler.submit_full_restore(uploads[MANIFEST], [ordinary], root)
        response = await client.post(
            "/api/v1/admin/full-restore",
            json={
                "manifest_temp_file_id": uploads[MANIFEST],
                "part_temp_file_ids": [uploads[PART]],
            },
        )
        assert response.status_code == 202, response.text
        task_id = response.json()["result"]["task_id"]
        if auth_mode == "trusted_tenant":
            response = await client.get(f"/api/v1/tasks/{task_id}")
            assert response.status_code == 404, response.text
            for header in ("X-OpenViking-Account", "X-OpenViking-User", "X-OpenViking-Role"):
                del client.headers[header]
        response = await client.get(f"/api/v1/tasks/{task_id}")
        assert response.status_code == 200, response.text
        payload = queued.pop()
        owner = {"account_id": root.account_id, "user_id": root.user.user_id}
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
        response = await client.get(f"/api/v1/tasks/{task_id}", params={"include_events": True})
        assert response.status_code == 200, response.text
        assert response.json()["result"]["status"] == task.status
        dump.restore.assert_awaited_once()
        assert sources and not any(path.exists() for path in sources)


@pytest.mark.asyncio
@pytest.mark.parametrize("upload_mode", ["local", "shared"])
async def test_dev_ordinary_upload_and_consume(full_runtime, tmp_path, monkeypatch, upload_mode):
    from openviking.server import temp_upload_store

    app = _build_auth_http_test_app(None, auth_enabled=False)
    app.include_router(resources.router)
    monkeypatch.setattr(
        temp_upload_store,
        "get_openviking_config",
        lambda: SimpleNamespace(storage=SimpleNamespace(get_upload_temp_dir=lambda: tmp_path)),
    )
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app), base_url="http://test"
    ) as client:
        response = await client.post(
            "/api/v1/resources/temp_upload",
            files={"file": ("legacy.md", CONTENT)},
            data={"upload_mode": upload_mode},
        )
    assert response.status_code == 200, response.text
    upload_id = response.json()["result"]["temp_file_id"]
    ctx = RequestContext(UserIdentifier.the_default_user(), Role.ROOT)
    resolved = await TempUploadStore(app.state.config).resolve_for_consume(upload_id, ctx)
    try:
        assert Path(resolved.local_path).read_bytes() == CONTENT
    finally:
        await resolved.cleanup()


@pytest.mark.asyncio
@pytest.mark.parametrize("role", [None, Role.ROOT, Role.ADMIN])
async def test_legacy_shared_upload_remains_consumable_by_root(full_runtime, role):
    store = full_runtime.handler.upload_store
    upload_id = await store.save_upload(
        UploadFile(io.BytesIO(CONTENT), filename="part"), "shared", ROOT
    )
    meta = await store.shared_upload_metadata(upload_id, ROOT)
    if role is not None:
        meta["role"] = role
    resolved = await store.resolve_for_consume(upload_id, ROOT, _shared_meta=meta)
    try:
        assert Path(resolved.local_path).read_bytes() == CONTENT
    finally:
        await resolved.cleanup()
    with pytest.raises(PermissionDeniedError):
        await store.full_restore_upload_metadata(upload_id, ROOT)


@pytest.mark.asyncio
@pytest.mark.parametrize("role", [Role.ADMIN, Role.USER])
async def test_full_restore_upload_rejects_non_root_before_multipart(role):
    body_read = False

    async def body():
        nonlocal body_read
        body_read = True
        yield b"invalid multipart"

    async with pack_client(role) as client:
        response = await client.post(
            "/api/v1/admin/full-restore/upload",
            headers={"Content-Type": "multipart/form-data; boundary=test"},
            content=body(),
        )
    assert response.status_code == 403, response.text
    assert not body_read
