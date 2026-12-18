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
from openviking.service.pack import tasks as pack_tasks
from openviking.service.task.domain import TaskRecord, TaskStatus
from openviking.service.task.store_file import FileTaskWorkStore
from openviking.service.task.tracker import TaskTracker
from openviking.service.task.work_index import prepare_task_payload
from openviking_cli.exceptions import PermissionDeniedError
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
    tracker = TaskTracker(FileTaskWorkStore(_FakeAgfs()))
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
    return SimpleNamespace(handler=handler, tracker=tracker, queued=queued, vfs=vfs)


@pytest.mark.asyncio
@pytest.mark.parametrize("role", [Role.ROOT, Role.ADMIN])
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
            assert (await client.post("/api/v1/pack/backup", json={})).status_code == 403
            # Auth runs before multipart parsing: reject ROOT on tenant uploads and missing creds.
            resp = await client.post(
                "/api/v1/resources/temp_upload", headers=mp_headers, content=unread_multipart()
            )
            assert resp.status_code == 403 and not body_read
            resp = await client.post(
                "/api/v1/resources/temp_upload",
                headers={**mp_headers, "X-API-Key": ""},
                content=unread_multipart(),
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

        assert (await client.get(f"/api/v1/tasks/{TASK_ID}")).status_code == (
            200 if role == Role.ROOT else 404
        )


@pytest.mark.asyncio
async def test_full_backup_task_download_and_trusted_isolation(full_runtime, monkeypatch):
    handler, tracker, queued, vfs = (
        full_runtime.handler,
        full_runtime.tracker,
        full_runtime.queued,
        full_runtime.vfs,
    )

    async def backup(directory, ctx, **options):
        part = Path(directory) / PART
        part.parent.mkdir(parents=True)
        part.write_bytes(CONTENT)
        (Path(directory) / MANIFEST).write_text(
            json.dumps(
                {
                    "kind": "openviking.full-dump",
                    "version": 2,
                    "accounts": [],
                    "files": {
                        PART: {"size": len(CONTENT), "sha256": hashlib.sha256(CONTENT).hexdigest()}
                    },
                }
            )
        )

    handler.full_dump_factory = lambda: SimpleNamespace(backup=backup)
    async with pack_client(app=pack_app(auth_mode="trusted")) as client:
        client.headers.update(TENANT_HEADERS)
        resp = await client.post("/api/v1/admin/full-backup", json={})
        assert resp.status_code == 202, resp.text
        task_id = resp.json()["result"]["task_id"]
        task_path, download_path = f"/api/v1/tasks/{task_id}", f"/api/v1/pack/download/{task_id}"

        # Tenant headers cannot read full dump tasks; stripping them uses control-plane ROOT.
        assert (await client.get(task_path)).status_code == 404
        assert (await client.get(download_path)).status_code == 403
        for header in TENANT_HEADERS:
            del client.headers[header]
        assert (await client.get(task_path)).status_code == 200

        await handler.on_dequeue(queued.pop())
        status = await client.get(task_path, params={"include_events": True})
        assert status.status_code == 200 and status.json()["result"]["status"] == "completed"
        files = (await client.get(download_path)).json()["result"]["files"]
        assert [item["path"] for item in files] == [MANIFEST, PART]
        for item in files:
            blob = (await client.get(item["download_path"])).content
            assert len(blob) == item["size"] and hashlib.sha256(blob).hexdigest() == item["sha256"]
            if item["path"] == PART:
                assert blob == CONTENT

        assert (await client.get(task_path, headers={"X-API-Key": "wrong"})).status_code == 401
        assert (
            await client.get(
                download_path,
                headers={"X-OpenViking-Account": "other", "X-OpenViking-User": "admin"},
            )
        ).status_code == 404
        assert (await client.post(f"{task_path}/cancel")).status_code == 403
        # Control-plane ROOT fallback must never expose ordinary tenant tasks.
        ordinary = await tracker.create("pack_export", account_id="acct", user_id="admin")
        assert (await client.get(f"/api/v1/tasks/{ordinary.task_id}")).status_code == 404
        assert (await client.get(f"/api/v1/pack/download/{ordinary.task_id}")).status_code == 404

        monkeypatch.setattr(tracker, "TTL_COMPLETED", -1)
        assert (await client.get(download_path)).status_code == 404
    tracker.pack_artifact_cleanup = handler.cleanup_expired
    await tracker.delete_expired()
    assert not await vfs.exists(f"{pack_tasks.FULL_DUMP_ARTIFACT_DIR}/{task_id}", ctx=ROOT)


class InterruptedRestore(BaseException):
    """Simulate a worker stopping after its write state has been persisted."""


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("kind", "version", "message"),
    [
        ("openviking.full-dump", 1, "Unsupported full dump version"),
        ("wrong-kind", 2, "Invalid full dump manifest"),
    ],
)
async def test_full_restore_rejects_invalid_manifest_before_queueing(
    full_runtime, kind, version, message
):
    full_runtime.handler.full_dump_factory = lambda: SimpleNamespace()
    manifest = {"kind": kind, "version": version, "accounts": [], "files": {PART: {"size": 1}}}
    async with pack_client() as client:
        upload = await client.post(
            "/api/v1/admin/full-restore/upload",
            files={"file": (MANIFEST, json.dumps(manifest))},
        )
        assert upload.status_code == 200, upload.text
        response = await client.post(
            "/api/v1/admin/full-restore",
            json={
                "manifest_temp_file_id": upload.json()["result"]["temp_file_id"],
                "part_temp_file_ids": ["unavailable-part"],
            },
        )
    assert response.status_code == 400, response.text
    error = response.json()["error"]
    assert error["code"] == "INVALID_ARGUMENT"
    assert message in error["message"]
    assert not full_runtime.queued


@pytest.mark.asyncio
@pytest.mark.parametrize("interrupted", [False, True])
async def test_full_restore_upload_isolation_and_replay(full_runtime, interrupted):
    handler, tracker, queued = full_runtime.handler, full_runtime.tracker, full_runtime.queued
    expected = {
        MANIFEST: json.dumps(
            {
                "kind": "openviking.full-dump",
                "version": 2,
                "accounts": [],
                "files": {PART: {"size": len(CONTENT)}},
            }
        ).encode(),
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

    async with pack_client() as client:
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
                "/api/v1/admin/full-restore/upload", files={"file": ("part", blob)}
            )
            assert resp.status_code == 200, resp.text
            uploads[name] = resp.json()["result"]["temp_file_id"]

        with pytest.raises(PermissionDeniedError):
            await handler.upload_store.resolve_for_consume(
                uploads[PART], RequestContext(ROOT.user, Role.ADMIN)
            )
        for wrong_ctx in (
            RequestContext(UserIdentifier("acct", "other"), Role.ROOT),
            RequestContext(UserIdentifier("other", "admin"), Role.ROOT),
        ):
            with pytest.raises(PermissionDeniedError):
                await handler.submit_full_restore(uploads[MANIFEST], [uploads[PART]], wrong_ctx)

        ordinary = await handler.upload_store.save_upload(
            UploadFile(io.BytesIO(b"ordinary"), filename="part"), "shared", ROOT
        )
        with pytest.raises(PermissionDeniedError):
            await handler.submit_full_restore(uploads[MANIFEST], [ordinary], ROOT)

        resp = await client.post(
            "/api/v1/admin/full-restore",
            json={
                "manifest_temp_file_id": uploads[MANIFEST],
                "part_temp_file_ids": [uploads[PART]],
            },
        )
        assert resp.status_code == 202, resp.text
        task_id = resp.json()["result"]["task_id"]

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
        else:
            assert task.status == TaskStatus.COMPLETED and task.result == {"restored": True}
        dump.restore.assert_awaited_once()
        assert sources and not any(path.exists() for path in sources)
