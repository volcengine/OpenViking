"""Data/account domain selection and preflight before mutation."""

import json
import zipfile
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from openviking.server.routers import pack
from openviking.storage.ovpack.accounts import capture_account_snapshot
from openviking.storage.ovpack.domains import restore_type
from openviking_cli.exceptions import InvalidArgumentError, UnimplementedError
from tests.misc import test_ovpack_account_backup as fixtures
from tests.misc.test_ovpack_account_backup import (
    MANIFEST,
    REGISTRY_WRITE_METHODS,
    context,
    pack_service,
    seed_registry,
)

binding_fs = fixtures.binding_fs
indexed_fs = fixtures.indexed_fs
manager = fixtures.manager
registry_fs = fixtures.registry_fs


@pytest.mark.asyncio
@pytest.mark.parametrize("bundle", [False, True])
async def test_account_ovpack_without_content_or_vector_stores(manager, tmp_path, bundle):
    await seed_registry(manager)
    service = pack_service(None, manager)
    if bundle:
        manifest = await service.backup_ovpack_bundle(
            context(), backup_type="account", max_part_size=101, output_dir=str(tmp_path)
        )
        assert manifest["total_parts"] > 1
        assert manifest["scopes"] == []
        for part in manifest["parts"]:
            with zipfile.ZipFile(tmp_path / part["filename"]) as archive:
                m = json.loads(archive.read(MANIFEST))
                assert m["account"]["size"] <= 101
                assert m["type"] == "account" and "dense" not in m["index"]
        restore = service.restore_ovpack_bundle
        path = str(tmp_path)
    else:
        path = await service.backup_ovpack(
            str(tmp_path / "account"), context(), backup_type="account"
        )
        restore = service.restore_ovpack
    await manager.create_account("target", "restore-operator")
    assert await restore(path, context("target", "restore-operator")) == "viking://"
    source = await capture_account_snapshot(manager, context())
    target = await capture_account_snapshot(manager, context("target", "restore-operator"))
    assert target["groups"] == source["groups"]
    assert {u["user_id"] for u in target["users"]} >= {u["user_id"] for u in source["users"]}


@pytest.mark.asyncio
@pytest.mark.parametrize("bundle", [False, True])
async def test_full_backup_not_supported(manager, tmp_path, bundle):
    service = pack_service(None, manager)
    with pytest.raises(UnimplementedError, match="full is not implemented"):
        if bundle:
            await service.backup_ovpack_bundle(
                context(), backup_type="full", output_dir=str(tmp_path)
            )
        else:
            await service.backup_ovpack(
                str(tmp_path / "full.ovpack"), context(), backup_type="full"
            )
    assert list(tmp_path.iterdir()) == []


@pytest.mark.asyncio
@pytest.mark.parametrize("bundle", [False, True])
async def test_explicit_full_restore_fails_before_reading_package(manager, tmp_path, bundle):
    service = pack_service(None, manager)
    restore = service.restore_ovpack_bundle if bundle else service.restore_ovpack
    with pytest.raises(UnimplementedError, match="full is not implemented"):
        await restore(str(tmp_path / "missing"), context(), backup_type="full")


@pytest.mark.parametrize("requested", [None, "data", "account", "full"])
def test_full_package_not_supported(requested):
    with pytest.raises(UnimplementedError, match="full is not implemented"):
        restore_type({"type": "full"}, requested)


@pytest.mark.parametrize("model", [pack.BackupRequest, pack.RestoreRequest])
def test_http_full_type_reserved(model):
    assert model(type="full").type == "full"


@pytest.mark.parametrize("source,requested", [("data", "account"), ("account", "data")])
def test_restore_domain_must_match_package(source, requested):
    with pytest.raises(InvalidArgumentError, match="Cannot restore type"):
        restore_type({"type": source}, requested)


@pytest.mark.asyncio
async def test_account_late_part_corruption_never_mutates_registry(
    manager, tmp_path, monkeypatch
):
    await seed_registry(manager)
    service = pack_service(None, manager)
    manifest = await service.backup_ovpack_bundle(
        context(), backup_type="account", max_part_size=101, output_dir=str(tmp_path)
    )
    part_path = tmp_path / manifest["parts"][-1]["filename"]
    part_path.write_bytes(part_path.read_bytes() + b"corrupt")
    for name in REGISTRY_WRITE_METHODS:
        monkeypatch.setattr(manager, name, AsyncMock(side_effect=AssertionError("registry write")))
    with pytest.raises(InvalidArgumentError):
        await service.restore_ovpack_bundle(str(tmp_path), context())


@pytest.mark.asyncio
@pytest.mark.parametrize("wait", [False, True])
@pytest.mark.parametrize(
    "option",
    [
        {"on_conflict": None},
        {"vector_mode": None},
        {"on_conflict": "overwrite"},
        {"vector_mode": "auto"},
    ],
)
async def test_account_restore_options_rejected_before_task_submission(
    manager, tmp_path, monkeypatch, wait, option
):
    service = pack_service(None, manager)
    path = await service.backup_ovpack(
        str(tmp_path / "account.ovpack"), context(), backup_type="account"
    )
    tasks = SimpleNamespace(submit=AsyncMock(side_effect=AssertionError("queued invalid request")))
    monkeypatch.setattr(
        pack, "get_service", lambda: SimpleNamespace(pack=service, pack_tasks=tasks)
    )
    resolved = SimpleNamespace(local_path=path, cleanup=AsyncMock())
    store = SimpleNamespace(resolve_for_consume=AsyncMock(return_value=resolved))
    monkeypatch.setattr(pack.TempUploadStore, "build", lambda config: store)
    request = SimpleNamespace(
        app=SimpleNamespace(state=SimpleNamespace(config=None, api_key_manager=object()))
    )
    with pytest.raises(InvalidArgumentError, match="type account"):
        await pack.restore_ovpack(
            request, pack.RestoreRequest(temp_file_id="upload", wait=wait, **option), context()
        )
    resolved.cleanup.assert_awaited_once()


@pytest.mark.asyncio
@pytest.mark.parametrize("vectors", [False, True])
async def test_account_backup_explicit_vectors_rejected(manager, tmp_path, vectors):
    with pytest.raises(InvalidArgumentError, match="type account"):
        await pack_service(None, manager).backup_ovpack(
            str(tmp_path / "a.ovpack"), context(), backup_type="account", include_vectors=vectors
        )


@pytest.mark.asyncio
async def test_production_http_account_contract(manager, tmp_path, monkeypatch):
    import httpx

    from openviking.server.app import create_app

    service = pack_service(None, manager)
    tasks = SimpleNamespace(
        submit=AsyncMock(return_value={"task_id": "task", "status": "accepted"})
    )
    monkeypatch.setattr(
        pack, "get_service", lambda: SimpleNamespace(pack=service, pack_tasks=tasks)
    )
    app = create_app()
    app.state.api_key_manager = manager
    app.dependency_overrides[pack.get_request_context] = lambda: context()
    path = await service.backup_ovpack(
        str(tmp_path / "account.ovpack"), context(), backup_type="account"
    )
    resolved = SimpleNamespace(local_path=path, cleanup=AsyncMock())
    monkeypatch.setattr(
        pack.TempUploadStore,
        "build",
        lambda config: SimpleNamespace(resolve_for_consume=AsyncMock(return_value=resolved)),
    )
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app), base_url="http://test"
    ) as client:
        for endpoint in ["backup", "restore"]:
            for wait in [False, True]:
                response = await client.post(
                    f"/api/v1/pack/{endpoint}",
                    json={"type": "full", "temp_file_id": "upload", "wait": wait}
                    if endpoint == "restore"
                    else {"type": "full", "wait": wait},
                )
                assert response.status_code == 501, response.text
                assert response.json()["error"]["code"] == "UNIMPLEMENTED"
                assert "full is not implemented" in response.json()["error"]["message"]
        for flag in [False, True]:
            response = await client.post(
                "/api/v1/pack/backup", json={"type": "account", "include_vectors": flag}
            )
            assert response.status_code == 400, response.text
            assert response.json()["error"]["code"] == "INVALID_ARGUMENT"
        for wait in [False, True]:
            for options in [{"vector_mode": None}, {"on_conflict": None}, {"vector_mode": "auto"}]:
                response = await client.post(
                    "/api/v1/pack/restore", json={"temp_file_id": "upload", "wait": wait, **options}
                )
                assert response.status_code == 400, response.text
        tasks.submit.assert_not_awaited()
        response = await client.post("/api/v1/pack/restore", json={"temp_file_id": "upload"})
        assert response.status_code == 200, response.text
        response = await client.post("/api/v1/pack/backup", json={"type": "account", "wait": False})
        assert response.status_code == 200, response.text
        assert tasks.submit.await_args.args[1]["backup_type"] == "account"
        response = await client.post(
            "/api/v1/pack/restore", json={"temp_file_id": "upload", "wait": False}
        )
        assert response.status_code == 200, response.text
        assert tasks.submit.await_args.args[1]["data_options"] == []
        assert {route.path for route in app.routes}.isdisjoint(
            {"/api/v1/pack/account/backup", "/api/v1/pack/account/restore"}
        )


@pytest.mark.asyncio
@pytest.mark.parametrize("interrupt", [False, True])
async def test_account_async_restore_without_content_storage(
    manager, tmp_path, monkeypatch, interrupt
):
    from openviking.server.identity import Role
    from openviking.service.pack_tasks import PackTasks
    from openviking.service.task_store import PersistentTaskStore
    from openviking.service.task_tracker import TaskTracker
    from openviking.service.task_work_index import bind_task_context, prepare_task_payload
    from tests.test_task_tracker import _FakeAgfs

    await seed_registry(manager)
    service = pack_service(None, manager)
    path = await service.backup_ovpack(
        str(tmp_path / "account.ovpack"), context(), backup_type="account"
    )
    await manager.create_account("target", "operator")
    owner = {"account_id": "target", "user_id": "operator"}
    tracker = TaskTracker(PersistentTaskStore(_FakeAgfs()))
    await tracker.create("pack_restore", task_id="restore", **owner)
    await tracker.start("restore", **owner)
    monkeypatch.setattr("openviking.service.pack_tasks.get_task_tracker", lambda: tracker)
    if interrupt:
        original = manager.restore_batch

        async def fail(*args):
            await original(*args)
            raise OSError("interrupted identity restore")

        monkeypatch.setattr(manager, "restore_batch", fail)
    handler = PackTasks(service)
    cleanup = AsyncMock()
    handler.upload_store = SimpleNamespace(
        resolve_for_consume=AsyncMock(
            return_value=SimpleNamespace(local_path=path, cleanup=cleanup)
        )
    )
    with bind_task_context("restore", task_type="pack_restore", **owner):
        payload, _ = prepare_task_payload(
            {
                "operation": "restore",
                "args": {"temp_file_id": "upload"},
                "role": str(Role.ADMIN),
                "group_ids": [],
                "actor_peer_id": None,
                "from_oauth": False,
            }
        )
    await handler.on_dequeue(payload)
    task = await tracker.get("restore", **owner)
    if interrupt:
        assert task.status == "failed"
        assert task.result["target_may_be_partial"] is True
    else:
        assert task.status == "completed"
        assert "target_may_be_partial" not in task.result
        assert await manager.get_group_members("target", "team") == ["reader", "userA"]
    cleanup.assert_awaited_once()
