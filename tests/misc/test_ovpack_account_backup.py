# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Account OVPack portability, authorization, batching, and HTTP/task contracts."""

import asyncio
import json
import os
import random
import string
import threading
import zipfile
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import httpx
import pytest
import pytest_asyncio

from openviking.server.account_stores.models import FrozenFileChange, UserCreate
from openviking.server.identity import Role
from openviking.server.routers import pack
from openviking.server.store_assembly import build_api_key_manager
from openviking.storage.ovpack import operations
from openviking.storage.ovpack.accounts import (
    AccountRestore,
    read_account_snapshot,
)
from openviking.storage.ovpack.operations import _PartArchiveBuilder
from openviking_cli.exceptions import (
    ConflictError,
    FailedPreconditionError,
    InvalidArgumentError,
    PermissionDeniedError,
)
from tests.server import ovpack_test_helpers as account_fixtures
from tests.server.account_store_fakes import InMemoryAGFS
from tests.server.ovpack_test_helpers import (
    account_archive,
    context,
    pack_service,
    seed_registry,
)

manager = account_fixtures.manager
registry_fs = account_fixtures.registry_fs


@pytest.mark.asyncio
@pytest.mark.parametrize("bundle", [False, True])
async def test_account_restore_accepts_exported_snapshot(manager, tmp_path, bundle):
    service = pack_service(None, manager)
    path = await account_archive(service, tmp_path, bundle)
    operation = service.restore_ovpack_bundle if bundle else service.restore_ovpack
    assert await operation(path, context()) == "viking://"
    assert (await manager.export_account_state("default"))["users"]["operator"][
        "role"
    ] == Role.ADMIN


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


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "content",
    [
        b"",
        b'{"kind":"wrong"}\n',
        b"\xff",
        b'{"kind":"openviking.account","version":1,"account_id":"acme"}\n{"type":"user"',
    ],
)
async def test_restore_rejects_invalid_account_jsonl(content, tmp_path):
    path = tmp_path / "bad.jsonl"
    path.write_bytes(content)
    with pytest.raises(InvalidArgumentError):
        read_account_snapshot(str(path))


@pytest.mark.asyncio
async def test_restore_frozen_changes_batch_removals_before_additions(monkeypatch):
    manager = SimpleNamespace(set_frozen_files=AsyncMock())
    users = [
        {
            "user_id": f"u{i}",
            "role": "user",
            "frozen_files": [f"viking://user/u{i}/settings/new.md"],
        }
        for i in range(101)
    ]
    current = {
        user["user_id"]: {
            "role": "user",
            "deleting": False,
            "frozen_files": (f"viking://user/{user['user_id']}/settings/old.md",),
        }
        for user in users
    }
    before_write = AsyncMock()
    sleep = AsyncMock()
    monkeypatch.setattr("openviking.storage.ovpack.accounts.asyncio.sleep", sleep)
    restore = AccountRestore(
        manager,
        context(role=Role.ROOT),
        {"version": 1, "account_id": "default", "users": users, "groups": []},
        before_write=before_write,
    )
    await restore.restore_frozen_files(current)
    calls = manager.set_frozen_files.await_args_list
    assert [len(call.args[1]) for call in calls] == [100, 1, 100, 1]
    assert [call.args[1][0].frozen for call in calls] == [False, False, True, True]
    before_write.assert_awaited_once()
    assert sleep.await_count == 4


@pytest.mark.asyncio
async def test_preflight_blocks_all_admin_demotions_before_any_batch(manager, monkeypatch):
    await manager._create_user_identities(
        "default", [UserCreate(f"admin{i:03}", "admin") for i in range(100)]
    )
    before = (await manager.export_account_state("default"))["users"]
    snapshot = {
        "version": 1,
        "account_id": "default",
        "users": [{"user_id": user_id, "role": "user", "frozen_files": []} for user_id in before],
        "groups": [],
    }
    write = AsyncMock(wraps=manager._create_user_identities)
    before_write = AsyncMock()
    monkeypatch.setattr(manager, "_create_user_identities", write)
    with pytest.raises(FailedPreconditionError, match="last active account admin"):
        await AccountRestore(
            manager, context(role=Role.ROOT), snapshot, before_write=before_write
        ).restore_identities()
    write.assert_not_awaited()
    before_write.assert_not_awaited()
    assert (await manager.export_account_state("default"))["users"] == before


@pytest.mark.asyncio
async def test_preflight_does_not_count_an_admin_pending_deletion(manager):
    await manager.register_user("default", "pending-admin", Role.ADMIN)
    await manager.begin_deletion(
        "default",
        "pending-admin",
        task_id="delete",
        owner_account_id="default",
        owner_user_id="operator",
    )
    before = (await manager.export_account_state("default"))["users"]
    snapshot = {
        "version": 1,
        "account_id": "default",
        "groups": [],
        "users": [{"user_id": "operator", "role": "user", "frozen_files": []}],
    }
    before_write = AsyncMock()
    with pytest.raises(FailedPreconditionError, match="last active account admin"):
        await AccountRestore(
            manager, context(role=Role.ROOT), snapshot, before_write=before_write
        ).restore_identities()
    before_write.assert_not_awaited()
    assert (await manager.export_account_state("default"))["users"] == before


@pytest.mark.asyncio
async def test_preflight_rejects_long_new_user_before_creating_prior_batches(manager, monkeypatch):
    before = (await manager.export_account_state("default"))["users"]
    snapshot = {
        "version": 1,
        "account_id": "default",
        "users": [
            *[{"user_id": f"u{i:03}", "role": "user", "frozen_files": []} for i in range(101)],
            {"user_id": "z" * 65, "role": "user", "frozen_files": []},
        ],
        "groups": [],
    }
    write, before_write = AsyncMock(wraps=manager._create_user_identities), AsyncMock()
    monkeypatch.setattr(manager, "_create_user_identities", write)
    with pytest.raises(InvalidArgumentError, match="64 characters"):
        await AccountRestore(
            manager, context(), snapshot, before_write=before_write
        ).restore_identities()
    write.assert_not_awaited()
    before_write.assert_not_awaited()
    assert (await manager.export_account_state("default"))["users"] == before
    snapshot["users"] = [{"user_id": "z" * 64, "role": "user", "frozen_files": []}]
    await AccountRestore(manager, context(), snapshot).restore_identities()
    assert "z" * 64 in (await manager.export_account_state("default"))["users"]


@pytest.mark.asyncio
async def test_bundle_rejects_overwrite_and_preserves_restorable_backup(
    target_manager, manager, tmp_path, monkeypatch
):
    await seed_registry(manager)
    service = pack_service(None, manager)
    archive = await account_archive(service, tmp_path, bundle=True)
    directory = Path(archive).parent
    original = {path.name: path.read_bytes() for path in directory.iterdir()}
    assert len(original) >= 2  # Manifest and account fragments.
    await manager.register_user("default", "new-user", Role.USER)
    with monkeypatch.context() as patch:
        open_part = Mock()
        patch.setattr(_PartArchiveBuilder, "__init__", open_part)
        with pytest.raises(ConflictError, match="Choose a new directory"):
            await account_archive(service, tmp_path, bundle=True)
        open_part.assert_not_called()
    assert {path.name: path.read_bytes() for path in directory.iterdir()} == original

    manager = await target_manager()
    service = pack_service(None, manager)
    await service.restore_ovpack_bundle(archive, context(role=Role.ROOT))
    restored = await manager.export_account_state("default")
    assert restored["groups"]["team"] == ["reader", "userA"]
    assert restored["users"]["reader"]["frozen_files"] == (
        "viking://user/reader/settings/locked.md",
    )
    assert "new-user" not in restored["users"]


@pytest.mark.asyncio
async def test_concurrent_bundle_backups_claim_output_directory_once(
    target_manager, manager, tmp_path
):
    service = pack_service(None, manager)
    results = await asyncio.gather(
        account_archive(service, tmp_path, bundle=True),
        account_archive(service, tmp_path, bundle=True),
        return_exceptions=True,
    )
    archives = [result for result in results if isinstance(result, str)]
    assert len(archives) == 1
    assert sum(isinstance(result, ConflictError) for result in results) == 1
    manager = await target_manager()
    service = pack_service(None, manager)
    await service.restore_ovpack_bundle(archives[0], context(role=Role.ROOT))
    assert (await manager.export_account_state("default"))["users"]["operator"][
        "role"
    ] == Role.ADMIN


@pytest.mark.asyncio
async def test_backup_creates_parent_and_replaces_completed_archive(
    target_manager, manager, tmp_path
):
    service = pack_service(None, manager)
    directory = tmp_path / "new"
    path = await account_archive(service, directory)
    original = Path(path).read_bytes()
    await seed_registry(manager)
    assert await service.backup_ovpack(path, context(), backup_type="account") == path
    assert Path(path).read_bytes() != original
    manager = await target_manager()
    service = pack_service(None, manager)
    await service.restore_ovpack(path, context(role=Role.ROOT))
    assert (await manager.export_account_state("default"))["groups"]["team"] == ["reader", "userA"]


@pytest.mark.asyncio
async def test_resplit_account_record_restores_all_frozen_files(target_manager, manager, tmp_path):
    await seed_registry(manager)
    rng = random.Random(42)
    changes = [
        FrozenFileChange(
            "reader",
            "settings/"
            + "/".join("".join(rng.choices(string.ascii_letters, k=200)) for _ in range(10)),
            True,
        )
        for _ in range(9)
    ]
    await manager.set_frozen_files("default", changes)
    expected = await manager.export_account_state("default")
    directory = tmp_path / "bundle"
    manifest = await pack_service(None, manager).backup_ovpack_bundle(
        context(), backup_type="account", max_part_size=4096, output_dir=str(directory)
    )
    fragments = []
    for part in manifest["parts"]:
        archive_path = directory / part["filename"]
        assert archive_path.stat().st_size <= 4096
        with zipfile.ZipFile(archive_path) as archive:
            fragments.append(archive.read("openviking-backup/_ovpack/account.jsonl"))
    assert len(fragments) > 1
    assert any(not fragment.endswith(b"\n") for fragment in fragments)
    target = await target_manager()
    await pack_service(None, target).restore_ovpack_bundle(
        str(directory / "manifest.json"), context(role=Role.ROOT)
    )
    restored = await target.export_account_state("default")
    assert restored["users"]["reader"] == expected["users"]["reader"]
    assert restored["groups"] == expected["groups"]


@pytest.mark.asyncio
@pytest.mark.parametrize("bundle", [False, True])
@pytest.mark.parametrize("existing", [False, True])
async def test_freeze_promote_backup_restore(target_manager, manager, tmp_path, bundle, existing):
    await manager.register_user("default", "reader", Role.USER)
    await manager.set_frozen_file("default", "reader", "settings/locked.md", True)
    await manager.set_role("default", "reader", Role.ADMIN)
    service = pack_service(None, manager)
    archive = await account_archive(service, tmp_path, bundle)
    manager = await target_manager()
    service = pack_service(None, manager)
    if existing:
        await manager.register_user("default", "reader", Role.ADMIN)
    restore = service.restore_ovpack_bundle if bundle else service.restore_ovpack
    await restore(archive, context(role=Role.ROOT))
    user = (await manager.export_account_state("default"))["users"]["reader"]
    assert user["role"] == "admin"
    assert user["frozen_files"] == ("viking://user/reader/settings/locked.md",)
    with pytest.raises(PermissionDeniedError):
        await manager.set_frozen_file("default", "reader", "settings/new.md", True)


@pytest.mark.asyncio
async def test_single_restore_retains_validated_snapshot_after_path_replacement(
    target_manager, manager, tmp_path, monkeypatch
):
    await seed_registry(manager)
    service = pack_service(None, manager)
    first = await account_archive(service, tmp_path / "first")
    await manager.register_user("default", "replacement-user", Role.USER)
    await manager.remove_group_members("default", "team", ["reader"])
    second = await account_archive(service, tmp_path / "second")
    manager = await target_manager()
    service = pack_service(None, manager)
    validate = operations.validate_manifest_content

    def replace_after_validation(zf, manifest, *args):
        result = validate(zf, manifest, *args)
        # Uppercase hashes remain legal in both validation and the copied snapshot.
        manifest["account"]["sha256"] = manifest["account"]["sha256"].upper()
        os.replace(second, first)
        return result

    monkeypatch.setattr(operations, "validate_manifest_content", replace_after_validation)
    await service.restore_ovpack(first, context(role=Role.ROOT))
    restored = await manager.export_account_state("default")
    assert "replacement-user" not in restored["users"]
    assert restored["groups"]["team"] == ["reader", "userA"]
    assert restored["users"]["reader"]["frozen_files"] == (
        "viking://user/reader/settings/locked.md",
    )


@pytest.mark.asyncio
@pytest.mark.parametrize("field", ["size", "sha256"])
async def test_single_restore_rechecks_copied_snapshot_before_mutation(
    target_manager, manager, tmp_path, monkeypatch, field
):
    service = pack_service(None, manager)
    archive = await account_archive(service, tmp_path)
    manager = await target_manager()
    service = pack_service(None, manager)
    before = await manager.export_account_state("default")
    validate = operations.validate_manifest_content

    def change_expected_after_validation(zf, manifest, *args):
        result = validate(zf, manifest, *args)
        if field == "size":
            manifest["account"]["size"] += 1
        else:
            digest = manifest["account"]["sha256"]
            manifest["account"]["sha256"] = ("0" if digest[0] != "0" else "1") + digest[1:]
        return result

    write = AsyncMock(wraps=manager._create_user_identities)
    monkeypatch.setattr(operations, "validate_manifest_content", change_expected_after_validation)
    monkeypatch.setattr(manager, "_create_user_identities", write)
    with pytest.raises(InvalidArgumentError, match="account checksum"):
        await service.restore_ovpack(archive, context(role=Role.ROOT))
    write.assert_not_awaited()
    assert await manager.export_account_state("default") == before


@pytest.mark.asyncio
async def test_cancelled_single_restore_keeps_reader_open_until_copy_finishes(
    target_manager, manager, tmp_path, monkeypatch
):
    service = pack_service(None, manager)
    archive = await account_archive(service, tmp_path)
    manager = await target_manager()
    service = pack_service(None, manager)
    before = await manager.export_account_state("default")
    entered, release = threading.Event(), threading.Event()
    read = operations.read_archive_account
    readers = []

    def hold_copy(sources, **kwargs):
        readers.append(sources[0][0])
        entered.set()
        assert release.wait(5)
        assert readers[0].fp is not None
        return read(sources, **kwargs)

    monkeypatch.setattr(operations, "read_archive_account", hold_copy)
    task = asyncio.create_task(service.restore_ovpack(archive, context(role=Role.ROOT)))
    try:
        assert await asyncio.to_thread(entered.wait, 5)
        task.cancel()
        await asyncio.sleep(0)
        assert not task.done()
        assert readers[0].fp is not None
    finally:
        release.set()
        with pytest.raises(asyncio.CancelledError):
            await task
    assert readers[0].fp is None
    assert await manager.export_account_state("default") == before


@pytest.mark.asyncio
@pytest.mark.parametrize("bundle", [False, True])
async def test_cancelled_restore_recomputes_remaining_changes(
    manager, target_manager, tmp_path, bundle
):
    await seed_registry(manager)
    archive = await account_archive(pack_service(None, manager), tmp_path, bundle)
    manager = await target_manager()
    service = pack_service(None, manager)
    create = manager._create_user_identities
    committed = asyncio.Event()

    async def cancel_after_commit(*args):
        await create(*args)
        committed.set()
        raise asyncio.CancelledError()

    manager._create_user_identities = cancel_after_commit
    restore = service.restore_ovpack_bundle if bundle else service.restore_ovpack
    with pytest.raises(asyncio.CancelledError):
        await restore(archive, context(role=Role.ROOT))
    assert committed.is_set()
    manager._create_user_identities = create
    keys_before = await manager.list_users_page("default", limit=100)
    await restore(archive, context(role=Role.ROOT))
    assert (await manager.export_account_state("default"))["groups"]["team"] == ["reader", "userA"]
    create = AsyncMock(wraps=create)
    manager._create_user_identities = create
    await restore(archive, context(role=Role.ROOT))
    create.assert_not_awaited()
    assert await manager.list_users_page("default", limit=100) == keys_before


@pytest.mark.asyncio
@pytest.mark.parametrize("role", [Role.ADMIN, Role.ROOT])
async def test_cross_account_restore_rejected_before_target_read(manager, monkeypatch, role):
    snapshot = {"version": 1, "account_id": "other", "users": [], "groups": []}
    read = AsyncMock()
    monkeypatch.setattr(manager, "export_account_state", read)
    with pytest.raises(InvalidArgumentError, match="same account_id"):
        await AccountRestore(manager, context(role=role), snapshot).restore()
    read.assert_not_awaited()


@pytest.mark.asyncio
@pytest.mark.parametrize("bundle", [False, True])
@pytest.mark.parametrize("on_conflict", ["fail", "overwrite", "skip"])
async def test_account_restore_rejects_explicit_conflict_option(
    manager, tmp_path, bundle, on_conflict
):
    service = pack_service(None, manager)
    archive = await account_archive(service, tmp_path, bundle)
    before = await manager.export_account_state("default")
    restore = service.restore_ovpack_bundle if bundle else service.restore_ovpack
    with pytest.raises(InvalidArgumentError, match="on_conflict"):
        await restore(archive, context(), on_conflict=on_conflict)
    assert await manager.export_account_state("default") == before


@pytest.mark.asyncio
async def test_cancelled_restore_before_mutation_can_retry(manager, registry_fs):
    entered = asyncio.Event()
    snapshot = {
        "version": 1,
        "account_id": "default",
        "users": [{"user_id": "reader", "role": "user", "frozen_files": []}],
        "groups": [],
    }

    async def hold():
        entered.set()
        await asyncio.Event().wait()

    task = asyncio.create_task(
        AccountRestore(manager, context(), snapshot, before_write=hold).restore()
    )
    await asyncio.wait_for(entered.wait(), 5)
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task
    assert not registry_fs.agfs._leases
    await AccountRestore(manager, context(), snapshot).restore()


@pytest.mark.asyncio
@pytest.mark.parametrize("corrupt", [False, True])
async def test_bundle_account_checksum_accepts_uppercase_but_rejects_corruption(
    target_manager, manager, tmp_path, corrupt
):
    service = pack_service(None, manager)
    archive = await account_archive(service, tmp_path, bundle=True)
    manifest = json.loads(Path(archive).read_bytes())
    digest = manifest["account"]["sha256"].upper()
    assert digest != digest.lower()
    manifest["account"]["sha256"] = (
        ("0" if digest[0] != "0" else "1") + digest[1:] if corrupt else digest
    )
    Path(archive).write_text(json.dumps(manifest))
    manager = await target_manager()
    service = pack_service(None, manager)
    if corrupt:
        with pytest.raises(InvalidArgumentError, match="account checksum"):
            await service.restore_ovpack_bundle(archive, context(role=Role.ROOT))
        assert "operator" not in (await manager.export_account_state("default"))["users"]
    else:
        await service.restore_ovpack_bundle(archive, context(role=Role.ROOT))
        assert "operator" in (await manager.export_account_state("default"))["users"]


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
    assert submitted["backup_type"] == backup_type
    assert submitted["data_options"] == (["vector_mode"] if backup_type is None else [])
    store.assert_not_called()


@pytest.mark.asyncio
@pytest.mark.parametrize("bundle", [False, True])
@pytest.mark.parametrize(
    "scenario",
    [
        "success",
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
    path = await account_archive(pack_service(None, manager), tmp_path, bundle)
    parts = [p["filename"] for p in json.loads(Path(path).read_text())["parts"]] if bundle else []
    if scenario == "corrupt_manifest":
        Path(path).write_bytes(b"not JSON" if bundle else b"not ZIP")
    manager = await target_manager()
    await manager.register_user("default", "operator", Role.ADMIN)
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
        args["data_options"] = ["vector_mode"]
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
    assert task.status == ("completed" if scenario == "success" else "failed")
    if scenario == "success":
        assert await manager.get_group_members("default", "team") == ["reader", "userA"]
    if scenario == "interrupt":
        assert task.result["target_may_be_partial"] is True
    else:
        assert "target_may_be_partial" not in (task.result or {})
        if scenario != "success":
            assert task.stage not in {"writing", "files_written"}
    if scenario == "corrupt_manifest":
        assert task.result["code"] == "INVALID_ARGUMENT"
        assert str(tmp_path) not in json.dumps(task.result) and str(tmp_path) not in task.error
        if bundle:
            assert task.result["details"]["manifest_path"] == "manifest.json"
    assert cleanup.await_count == handler.upload_store.resolve_for_consume.await_count
