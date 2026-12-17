# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

import hashlib
import io
import json
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock
from uuid import uuid4

import anyio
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
from openviking_cli.exceptions import (
    FailedPreconditionError,
    PermissionDeniedError,
    UnauthenticatedError,
)
from openviking_cli.session.user_id import UserIdentifier
from tests.server.test_auth import ROOT_KEY, _build_auth_http_test_app
from tests.test_task_tracker import _FakeAgfs
from tests.utils.watch_fixtures import local_viking_fs

TASK_ID = str(uuid4())
ROOT = RequestContext(UserIdentifier("acct", "admin"), Role.ROOT)
MANIFEST = "full-dump.json"
PART = "accounts/acct/data/part-0001.ovpack"
CONTENT = b"portable data"
TENANT_HEADERS = {
    "X-OpenViking-Account": "acct",
    "X-OpenViking-User": "admin",
    "X-OpenViking-Role": "admin",
}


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


def pack_app(role=Role.ROOT, *, auth_mode="api_key"):
    identity = (
        None
        if auth_mode == "trusted"
        else ResolvedIdentity(role, account_id="acct", user_id="admin", group_ids=())
    )
    app = _build_auth_http_test_app(identity, auth_mode=auth_mode, root_api_key=ROOT_KEY)
    for router in (pack.router, pack.full_router, resources.router, tasks.router):
        app.include_router(router)
    if identity is not None:
        app.state.api_key_manager = SimpleNamespace(
            resolve_identity=AsyncMock(return_value=identity)
        )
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
    return SimpleNamespace(handler=handler, tracker=tracker, queued=queued, agfs=agfs, vfs=vfs)


@pytest.mark.asyncio
@pytest.mark.parametrize("role", [Role.ROOT, Role.ADMIN, Role.USER])
async def test_full_dump_http_boundary(monkeypatch, role):
    submitted = {"task_id": TASK_ID, "status": "accepted"}
    handler = SimpleNamespace(
        submit=AsyncMock(return_value=submitted),
        submit_full_restore=AsyncMock(return_value=submitted),
    )
    monkeypatch.setattr(pack, "get_service", lambda: SimpleNamespace(pack_tasks=handler))
    record = TaskRecord(
        task_id=TASK_ID, account_id="acct", user_id="admin", task_type="pack_restore_full"
    )
    monkeypatch.setattr(
        tasks,
        "get_task_tracker",
        lambda: SimpleNamespace(
            get=AsyncMock(return_value=record), list_tasks=AsyncMock(return_value=[record])
        ),
    )
    body_read = False

    async def unread_multipart():
        nonlocal body_read
        body_read = True
        yield b"malformed multipart"

    mp_headers = {"Content-Type": "multipart/form-data; boundary=upload"}
    async with pack_client(role) as client:
        for op, body in (
            ("backup", {}),
            ("restore", {"manifest_temp_file_id": "shared_1", "part_temp_file_ids": []}),
        ):
            resp = await client.post(f"/api/v1/admin/full-{op}", json=body)
            assert resp.status_code == (202 if role == Role.ROOT else 403), resp.text
            if role == Role.ROOT:
                assert resp.json()["result"] == submitted

        if role == Role.ROOT:
            assert (await client.post("/api/v1/pack/backup", json={})).status_code == 403
            for url, bad in (
                ("/api/v1/admin/full-backup", {"wait": True}),
                ("/api/v1/admin/full-backup", {"include_vectors": False}),
                (
                    "/api/v1/admin/full-restore",
                    {"manifest_temp_file_id": "shared_1", "part_temp_file_ids": [], "wait": True},
                ),
                (
                    "/api/v1/admin/full-restore",
                    {"manifest_temp_file_id": " ", "part_temp_file_ids": []},
                ),
            ):
                resp = await client.post(url, json=bad)
                assert (
                    resp.status_code == 400 and resp.json()["error"]["code"] == "INVALID_ARGUMENT"
                )

            # Auth runs before multipart parsing: reject ROOT on tenant uploads and invalid creds.
            real_app = pack_app()
            real_app.dependency_overrides.clear()
            build_store = AsyncMock()
            monkeypatch.setattr(TempUploadStore, "build", build_store)
            real_app.state.api_key_manager.resolve_identity.return_value = ResolvedIdentity(
                Role.ROOT
            )
            async with pack_client(app=real_app) as root_client:
                resp = await root_client.post(
                    "/api/v1/resources/temp_upload",
                    headers={
                        **mp_headers,
                        "X-OpenViking-Account": "default",
                        "X-OpenViking-User": "default",
                    },
                    content=unread_multipart(),
                )
                assert (
                    resp.status_code == 403 and resp.json()["error"]["code"] == "PERMISSION_DENIED"
                )
                assert not body_read
            build_store.assert_not_called()

            real_app.state.api_key_manager.resolve_identity.side_effect = UnauthenticatedError(
                "Invalid API key"
            )
            async with httpx.AsyncClient(
                transport=httpx.ASGITransport(real_app), base_url="http://test"
            ) as anon:
                for endpoint, headers, params in (
                    ("/api/v1/resources/temp_upload", mp_headers, {"token": "invalid"}),
                    (
                        "/api/v1/admin/full-restore/upload",
                        {**mp_headers, "X-API-Key": "invalid"},
                        None,
                    ),
                    ("/api/v1/admin/full-restore/upload", mp_headers, None),
                ):
                    resp = await anon.post(
                        endpoint, headers=headers, params=params, content=unread_multipart()
                    )
                    assert resp.status_code == 401 and not body_read
        else:
            handler.submit.assert_not_awaited()
            handler.submit_full_restore.assert_not_awaited()
            resp = await client.post(
                "/api/v1/admin/full-restore/upload", headers=mp_headers, content=unread_multipart()
            )
            assert resp.status_code == 403 and not body_read
            assert (await client.get("/api/v1/tasks?include_internal=true")).json()["result"] == []
            assert (await client.post(f"/api/v1/tasks/{TASK_ID}/cancel")).status_code == 404
            if role == Role.ADMIN:
                for op in ("backup", "restore"):
                    assert (
                        await client.post(f"/api/v1/pack/{op}", json={"full": True})
                    ).status_code == 422

        assert (await client.get(f"/api/v1/tasks/{TASK_ID}")).status_code == (
            200 if role == Role.ROOT else 404
        )


@pytest.mark.asyncio
@pytest.mark.parametrize("auth_mode", ["api_key", "trusted_tenant"])
async def test_full_backup_task_download_and_expiry(full_runtime, auth_mode, monkeypatch):
    handler, tracker, queued, vfs = (
        full_runtime.handler,
        full_runtime.tracker,
        full_runtime.queued,
        full_runtime.vfs,
    )

    async def backup(directory, ctx, **options):
        assert ctx.role == Role.ROOT and options["include_vectors"]
        write_dump(directory)

    handler.full_dump_factory = lambda: SimpleNamespace(backup=backup)
    trusted = auth_mode == "trusted_tenant"
    app = pack_app(auth_mode="trusted" if trusted else "api_key")
    async with pack_client(app=app) as client:
        if trusted:
            client.headers.update(TENANT_HEADERS)
        resp = await client.post("/api/v1/admin/full-backup", json={})
        assert resp.status_code == 202, resp.text
        task_id = resp.json()["result"]["task_id"]
        task_path = f"/api/v1/tasks/{task_id}"
        download_path = f"/api/v1/pack/download/{task_id}"

        if trusted:
            assert (await client.get(task_path)).status_code == 404
            assert (await client.get(download_path)).status_code == 403
            for header in TENANT_HEADERS:
                del client.headers[header]

        assert (await client.get(task_path)).status_code == 200
        assert (await client.get(download_path)).json()["error"]["code"] == "FAILED_PRECONDITION"
        await handler.on_dequeue(queued.pop())

        if not trusted:
            tracker = TaskTracker(FileTaskWorkStore(full_runtime.agfs))
            monkeypatch.setattr(tasks, "get_task_tracker", lambda: tracker)
            monkeypatch.setattr(pack_tasks, "get_task_tracker", lambda: tracker)

        status = await client.get(task_path, params={"include_events": True})
        assert status.status_code == 200 and status.json()["result"]["status"] == "completed"
        files = (await client.get(download_path)).json()["result"]["files"]
        assert [item["path"] for item in files] == [MANIFEST, PART]
        for item in files:
            part_resp = await client.get(item["download_path"])
            assert part_resp.status_code == 200 and len(part_resp.content) == item["size"]
            assert hashlib.sha256(part_resp.content).hexdigest() == item["sha256"]
            if item["path"] == PART:
                assert part_resp.content == CONTENT

        if trusted:
            for endpoint in (task_path, download_path, files[1]["download_path"]):
                assert (
                    await client.get(endpoint, headers={"X-API-Key": "wrong"})
                ).status_code == 401
                assert (
                    await client.get(
                        endpoint,
                        headers={"X-OpenViking-Account": "other", "X-OpenViking-User": "admin"},
                    )
                ).status_code == 404
            assert (await client.post(f"{task_path}/cancel")).status_code == 403
            assert (await client.get("/api/v1/tasks")).status_code == 200
            # Control-plane ROOT fallback must never expose ordinary tenant tasks.
            ordinary = await tracker.create("pack_export", account_id="acct", user_id="admin")
            for endpoint in (
                f"/api/v1/tasks/{ordinary.task_id}",
                f"/api/v1/pack/download/{ordinary.task_id}",
                f"/api/v1/pack/download/{ordinary.task_id}/parts/1",
            ):
                assert (await client.get(endpoint)).status_code == 404
        else:
            monkeypatch.setattr(tracker, "TTL_COMPLETED", -1)
            assert (await client.get(download_path)).status_code == 404
            tracker.pack_artifact_cleanup = handler.cleanup_expired
            await tracker.delete_expired()
            assert not await vfs.exists(f"{pack_tasks.FULL_DUMP_ARTIFACT_DIR}/{task_id}", ctx=ROOT)


class InterruptedRestore(BaseException):
    """Simulate a worker stopping after its write state has been persisted."""


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("auth_mode", "interrupted"), [("api_key", False), ("trusted_tenant", True)]
)
async def test_full_restore_upload_isolation_and_replay(full_runtime, auth_mode, interrupted):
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
    trusted = auth_mode == "trusted_tenant"
    app = pack_app(auth_mode="trusted" if trusted else "api_key")

    async with pack_client(app=app) as client:
        if trusted:
            client.headers.update(TENANT_HEADERS)
        assert (
            await client.post(
                "/api/v1/admin/full-restore/upload",
                files={"file": ("part", CONTENT)},
                data={"upload_mode": "local"},
            )
        ).status_code == 400

        uploads = {}
        for name, blob in expected.items():
            resp = await client.post(
                "/api/v1/admin/full-restore/upload",
                files={"file": ("part", blob)},
                data={"telemetry": "true"} if name == MANIFEST else {"upload_mode": "shared"},
            )
            assert resp.status_code == 200, resp.text
            if name == MANIFEST:
                assert (
                    resp.json()["telemetry"]["summary"]["operation"] == "pack.full_restore.upload"
                )
            uploads[name] = resp.json()["result"]["temp_file_id"]

        for wrong_ctx in (
            RequestContext(ROOT.user, Role.ADMIN),
            RequestContext(UserIdentifier("acct", "other"), Role.ROOT),
            RequestContext(UserIdentifier("other", "admin"), Role.ROOT),
        ):
            with pytest.raises(PermissionDeniedError):
                await handler.upload_store.resolve_for_consume(uploads[PART], wrong_ctx)
            with pytest.raises(PermissionDeniedError):
                await handler.submit_full_restore(uploads[MANIFEST], [uploads[PART]], wrong_ctx)

        ordinary = await handler.upload_store.save_upload(
            UploadFile(io.BytesIO(b"ordinary"), filename="part"), "shared", ROOT
        )
        for pair in ((ordinary, [uploads[PART]]), (uploads[MANIFEST], [ordinary])):
            with pytest.raises(PermissionDeniedError):
                await handler.submit_full_restore(*pair, ROOT)

        handler.full_restore_exclusive = lambda: False
        with pytest.raises(FailedPreconditionError, match="exclusive workspace process lock"):
            await handler.submit_full_restore(uploads[MANIFEST], [uploads[PART]], ROOT)
        handler.full_restore_exclusive = lambda: True

        resp = await client.post(
            "/api/v1/admin/full-restore",
            json={
                "manifest_temp_file_id": uploads[MANIFEST],
                "part_temp_file_ids": [uploads[PART]],
            },
        )
        assert resp.status_code == 202, resp.text
        task_id = resp.json()["result"]["task_id"]
        if trusted:
            assert (await client.get(f"/api/v1/tasks/{task_id}")).status_code == 404
            for header in TENANT_HEADERS:
                del client.headers[header]
        assert (await client.get(f"/api/v1/tasks/{task_id}")).status_code == 200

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
            assert task.status == TaskStatus.FAILED and task.result["target_may_be_partial"]
            assert "interrupted" in task.error.lower()
        else:
            assert task.status == TaskStatus.COMPLETED and task.result == {"restored": True}
        status = await client.get(f"/api/v1/tasks/{task_id}", params={"include_events": True})
        assert status.status_code == 200 and status.json()["result"]["status"] == task.status
        dump.restore.assert_awaited_once()
        assert sources and not any(path.exists() for path in sources)


@pytest.mark.asyncio
async def test_single_archive_http_download_loads_task_once(monkeypatch):
    record = TaskRecord(
        task_id=TASK_ID,
        account_id="acct",
        user_id="admin",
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

    assert scope.cancelled_caught and not directory.exists() and not objects
    vfs.write_file_bytes.assert_not_awaited()
