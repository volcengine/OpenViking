# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Account OVPack HTTP and task contracts."""

import json
import zipfile
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import httpx
import pytest
import pytest_asyncio

from openviking.server.identity import RequestContext, Role
from openviking.server.routers import pack
from openviking.server.store_assembly import build_api_key_manager
from openviking.service.pack_service import PackService
from openviking_cli.session.user_id import UserIdentifier
from tests.server.account_store_fakes import InMemoryAGFS


def context(account="default", user="operator", role=Role.ADMIN):
    return RequestContext(user=UserIdentifier(account, user), role=role)


@pytest_asyncio.fixture
async def manager():
    mgr = build_api_key_manager(
        root_key="root-secret", viking_fs=SimpleNamespace(agfs=InMemoryAGFS())
    )
    await mgr.load()
    await mgr.register_user("default", "operator", Role.ADMIN)
    yield mgr
    await mgr.close()


@pytest_asyncio.fixture
async def target_manager():
    targets = []

    async def create():
        target = build_api_key_manager(
            root_key="root-secret", viking_fs=SimpleNamespace(agfs=InMemoryAGFS())
        )
        await target.load()
        await target.register_user("default", "admin", Role.ADMIN)
        targets.append(target)
        return target

    yield create
    for target in targets:
        await target.close()


async def seed_registry(mgr):
    await mgr.register_user("default", "userA", Role.ADMIN)
    await mgr.register_user("default", "reader", Role.USER)
    await mgr.create_group("default", "team")
    await mgr.add_group_members("default", "team", ["userA", "reader"])
    await mgr.create_group("default", "empty")
    await mgr.set_frozen_file("default", "reader", "settings/locked.md", True)


def pack_service(fs, mgr):
    service = PackService(fs)
    service.set_account_manager(mgr)
    return service


async def account_archive(service, directory, bundle=False):
    if bundle:
        directory = directory / "bundle"
        await service.backup_ovpack_bundle(
            context(), backup_type="account", max_part_size=1600, output_dir=str(directory)
        )
        return str(directory / "manifest.json")
    return await service.backup_ovpack(
        str(directory / "account.ovpack"), context(), backup_type="account"
    )


async def data_archive(directory, bundle):
    from tests.misc.test_ovpack_import_policy import FakeBackupVikingFS

    service = PackService(FakeBackupVikingFS())
    if bundle:
        directory = directory / "data-bundle"
        await service.backup_ovpack_bundle(context(), max_part_size=1600, output_dir=str(directory))
        return str(directory / "manifest.json")
    return await service.backup_ovpack(str(directory / "data.ovpack"), context())


@pytest_asyncio.fixture
async def http_pack(manager, tmp_path, monkeypatch):
    from openviking.server.app import create_app

    service = pack_service(None, manager)
    resolved = SimpleNamespace(
        local_path=await account_archive(service, tmp_path), cleanup=AsyncMock()
    )
    store = SimpleNamespace(resolve_for_consume=AsyncMock(return_value=resolved))
    tasks = SimpleNamespace(submit=AsyncMock(return_value={"task_id": "task"}))
    monkeypatch.setattr(pack.TempUploadStore, "build", lambda config: store)
    monkeypatch.setattr(
        pack, "get_service", lambda: SimpleNamespace(pack=service, pack_tasks=tasks)
    )
    app = create_app()
    app.state.api_key_manager = manager
    app.dependency_overrides[pack.get_request_context] = context
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app), base_url="http://test"
    ) as client:
        yield SimpleNamespace(client=client, store=store, resolved=resolved, tasks=tasks, app=app)


@pytest.mark.asyncio
async def test_http_types_options_auth_and_cleanup(http_pack):
    client, tasks, store = http_pack.client, http_pack.tasks, http_pack.store
    for wait in (False, True):
        for endpoint in ("backup", "restore"):
            body = {"type": "full", "wait": wait}
            if endpoint == "restore":
                body["temp_file_id"] = "upload"
            response = await client.post(f"/api/v1/pack/{endpoint}", json=body)
            assert (
                response.status_code == 501 and response.json()["error"]["code"] == "UNIMPLEMENTED"
            )
        for option in (
            {"on_conflict": None},
            {"vector_mode": None},
            {"on_conflict": "overwrite"},
            {"vector_mode": "auto"},
        ):
            response = await client.post(
                "/api/v1/pack/restore",
                json={"temp_file_id": "upload", "type": "account", "wait": wait, **option},
            )
            assert response.status_code == 400
    tasks.submit.assert_not_awaited()
    store.resolve_for_consume.assert_not_awaited()
    manager = http_pack.app.state.api_key_manager
    before = await manager.export_account_state("default")
    for option in ({"on_conflict": None}, {"vector_mode": None}):
        response = await client.post(
            "/api/v1/pack/restore", json={"temp_file_id": "upload", **option}
        )
        assert response.status_code == 400
    assert await manager.export_account_state("default") == before
    assert http_pack.resolved.cleanup.await_count == 2
    store.resolve_for_consume.reset_mock()
    http_pack.resolved.cleanup.reset_mock()
    for flag in (False, True):
        response = await client.post(
            "/api/v1/pack/backup", json={"type": "account", "include_vectors": flag}
        )
        assert response.status_code == (400 if flag else 200)
    for endpoint, old in (
        ("backup", {"include_account": True}),
        ("restore", {"temp_file_id": "upload", "account_mode": "restore"}),
    ):
        assert (await client.post(f"/api/v1/pack/{endpoint}", json=old)).status_code == 400
    response = await client.post("/api/v1/pack/restore", json={"temp_file_id": "upload"})
    assert response.status_code == 200
    store.resolve_for_consume.assert_awaited_once()
    http_pack.resolved.cleanup.assert_awaited_once()
    http_pack.app.dependency_overrides[pack.get_request_context] = lambda: context(
        "other", role=Role.ROOT
    )
    response = await client.post("/api/v1/pack/restore", json={"temp_file_id": "upload"})
    assert response.status_code == 400 and "same account_id" in response.text
    assert http_pack.resolved.cleanup.await_count == 2
    http_pack.app.dependency_overrides[pack.get_request_context] = context
    assert (
        await client.post("/api/v1/pack/backup", json={"type": "account", "wait": False})
    ).status_code == 200
    assert tasks.submit.await_args.args[1]["backup_type"] == "account"
    http_pack.app.dependency_overrides[pack.get_request_context] = lambda: context(role=Role.USER)
    for endpoint, body in (
        ("backup", {"type": "account"}),
        ("restore", {"temp_file_id": "upload"}),
    ):
        assert (await client.post(f"/api/v1/pack/{endpoint}", json=body)).status_code == 403


@pytest.mark.asyncio
@pytest.mark.parametrize("bundle", [False, True])
@pytest.mark.parametrize("manifest_type", ["data", "account"])
async def test_http_rejects_restore_type_mismatch(http_pack, tmp_path, bundle, manifest_type):
    manager = http_pack.app.state.api_key_manager
    before = await manager.export_account_state("default")
    path = (
        await data_archive(tmp_path, bundle)
        if manifest_type == "data"
        else await account_archive(pack_service(None, manager), tmp_path, bundle)
    )
    http_pack.resolved.local_path = path
    requested = "account" if manifest_type == "data" else "data"
    uploads = (
        {"manifest_temp_file_id": "manifest", "part_temp_file_ids": ["part"]}
        if bundle
        else {"temp_file_id": "upload"}
    )
    if bundle:
        uploads["part_temp_file_ids"] *= json.loads(Path(path).read_text())["total_parts"]
    response = await http_pack.client.post(
        "/api/v1/pack/restore", json={"type": requested, **uploads}
    )
    assert response.status_code == 400
    error = response.json()["error"]
    assert error["code"] == "INVALID_ARGUMENT"
    assert "does not match manifest type" in error["message"]
    assert error["details"] == {"requested_type": requested, "manifest_type": manifest_type}
    assert await manager.export_account_state("default") == before
    http_pack.store.resolve_for_consume.assert_awaited_once()
    http_pack.resolved.cleanup.assert_awaited_once()


@pytest.mark.asyncio
@pytest.mark.parametrize("damage", ["non_zip", "truncated", "payload_crc"])
async def test_http_corrupt_zip_is_400_and_cleaned(http_pack, damage):
    path = Path(http_pack.resolved.local_path)
    data = bytearray(path.read_bytes())
    if damage == "non_zip":
        data = b"not a ZIP file"
    elif damage == "truncated":
        data = data[:20]
    else:
        with zipfile.ZipFile(path) as archive:
            name = b"openviking-backup/_ovpack/account.jsonl"
            data[data.index(name, archive.start_dir) - 46 + 16] ^= 1
    path.write_bytes(data)
    response = await http_pack.client.post("/api/v1/pack/restore", json={"temp_file_id": "upload"})
    assert response.status_code == 400 and response.json()["error"]["code"] == "INVALID_ARGUMENT"
    http_pack.store.resolve_for_consume.assert_awaited_once()
    http_pack.resolved.cleanup.assert_awaited_once()


@pytest.mark.asyncio
@pytest.mark.parametrize("raw", [b"not JSON", b"[]", b'{"kind":"invalid"}'])
async def test_http_corrupt_bundle_manifest_hides_host_path(http_pack, raw):
    path = Path(http_pack.resolved.local_path)
    path.write_bytes(raw)
    response = await http_pack.client.post(
        "/api/v1/pack/restore",
        json={"manifest_temp_file_id": "manifest-upload", "part_temp_file_ids": ["part-upload"]},
    )
    assert response.status_code == 400 and response.json()["error"]["code"] == "INVALID_ARGUMENT"
    assert response.json()["error"]["details"]["manifest_path"] == "manifest.json"
    assert str(path) not in response.text and str(path.parent) not in response.text
    http_pack.resolved.cleanup.assert_awaited_once()


@pytest.mark.asyncio
@pytest.mark.parametrize("bundle", [False, True])
@pytest.mark.parametrize("backup_type", [None, "data", "account"])
async def test_async_submission_never_downloads(monkeypatch, bundle, backup_type):
    tasks = SimpleNamespace(submit=AsyncMock(return_value={"task_id": "restore"}))
    store = Mock(side_effect=AssertionError("upload accessed before dequeue"))
    monkeypatch.setattr(pack, "get_service", lambda: SimpleNamespace(pack_tasks=tasks))
    monkeypatch.setattr(pack.TempUploadStore, "build", store)
    args = (
        {"manifest_temp_file_id": "manifest", "part_temp_file_ids": ["part"]}
        if bundle
        else {"temp_file_id": "upload"}
    )
    if backup_type is None:
        args["vector_mode"] = None
    await pack.restore_ovpack(
        Mock(), pack.RestoreRequest(wait=False, type=backup_type, **args), context()
    )
    submitted = tasks.submit.await_args.args[1]
    assert not {"type", "data_options", "wait"} & submitted.keys()
    assert submitted.get("backup_type") == backup_type
    assert submitted.get("vector_mode") == ("auto" if backup_type is None else None)
    store.assert_not_called()


@pytest.mark.asyncio
@pytest.mark.parametrize("bundle", [False, True])
@pytest.mark.parametrize(
    "scenario",
    [
        "success",
        "explicit_type",
        "type_mismatch",
        "data_type_mismatch",
        "interrupt",
        "read_only",
        "deleting",
        "permission",
        "invalid_options",
        "corrupt_manifest",
    ],
)
async def test_worker_preflight_and_partial_write_state(
    target_manager, manager, tmp_path, monkeypatch, bundle, scenario
):
    from openviking.service.pack_tasks import PackTasks
    from openviking.service.task_store import PersistentTaskStore
    from openviking.service.task_tracker import TaskTracker
    from openviking.service.task_work_index import bind_task_context, prepare_task_payload
    from tests.test_task_tracker import _FakeAgfs

    await seed_registry(manager)
    if scenario == "permission":
        await manager.register_user("default", "global-reader", Role.GLOBAL)
    if scenario == "data_type_mismatch":
        path = await data_archive(tmp_path, bundle)
    else:
        path = await account_archive(pack_service(None, manager), tmp_path, bundle)
    parts = [p["filename"] for p in json.loads(Path(path).read_text())["parts"]] if bundle else []
    if scenario == "corrupt_manifest":
        Path(path).write_bytes(b"not JSON" if bundle else b"not ZIP")
    manager = await target_manager()
    await manager.register_user("default", "operator", Role.ADMIN)
    before = await manager.export_account_state("default")
    if scenario == "read_only":
        monkeypatch.setattr(type(manager._store), "read_only", property(lambda self: True))
    elif scenario == "deleting":
        await manager.register_user("default", "reader")
        await manager.begin_deletion(
            "default",
            "reader",
            task_id="delete",
            owner_account_id="default",
            owner_user_id="operator",
        )
    elif scenario == "interrupt":
        original = manager._create_user_identities

        async def fail(*args):
            await original(*args)
            raise OSError("interrupted")

        monkeypatch.setattr(manager, "_create_user_identities", fail)
    owner = {"account_id": "default", "user_id": "operator"}
    tracker = TaskTracker(PersistentTaskStore(_FakeAgfs()))
    await tracker.create("pack_restore", task_id="restore", **owner)
    await tracker.start("restore", **owner)
    monkeypatch.setattr("openviking.service.pack_tasks.get_task_tracker", lambda: tracker)
    cleanup = AsyncMock()

    async def resolve(upload_id, ctx):
        return SimpleNamespace(
            local_path=str(Path(path).parent / upload_id) if bundle else path, cleanup=cleanup
        )

    handler = PackTasks(pack_service(None, manager))
    handler.upload_store = SimpleNamespace(resolve_for_consume=AsyncMock(side_effect=resolve))
    args = (
        {"manifest_temp_file_id": "manifest.json", "part_temp_file_ids": parts}
        if bundle
        else {"temp_file_id": "upload"}
    )
    if scenario == "invalid_options":
        args["vector_mode"] = "auto"
    elif scenario in {"explicit_type", "type_mismatch", "data_type_mismatch"}:
        args["backup_type"] = "data" if scenario == "type_mismatch" else "account"
    with bind_task_context("restore", task_type="pack_restore", **owner):
        payload, _ = prepare_task_payload(
            {
                "operation": "restore",
                "args": args,
                "role": str(Role.ADMIN),
                "group_ids": [],
                "actor_peer_id": None,
                "from_oauth": False,
            }
        )
    await handler.on_dequeue(payload)
    task = await tracker.get("restore", **owner)
    success = scenario in {"success", "explicit_type"}
    assert task.status == ("completed" if success else "failed")
    if success:
        assert await manager.get_group_members("default", "team") == ["reader", "userA"]
    if scenario == "interrupt":
        assert task.result["target_may_be_partial"] is True
    else:
        assert "target_may_be_partial" not in (task.result or {})
        if not success:
            assert task.stage not in {"writing", "files_written"}
    if scenario in {"type_mismatch", "data_type_mismatch"}:
        assert task.result["code"] == "INVALID_ARGUMENT"
        assert "does not match manifest type" in task.error
        assert task.result["details"] == {
            "requested_type": args["backup_type"],
            "manifest_type": "data" if scenario == "data_type_mismatch" else "account",
        }
        assert await manager.export_account_state("default") == before
        assert cleanup.await_count == 1
    if scenario == "corrupt_manifest":
        assert task.result["code"] == "INVALID_ARGUMENT"
        assert str(tmp_path) not in json.dumps(task.result) and str(tmp_path) not in task.error
        if bundle:
            assert task.result["details"]["manifest_path"] == "manifest.json"
    assert cleanup.await_count == handler.upload_store.resolve_for_consume.await_count
