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

import pytest
import pytest_asyncio

from openviking.server.account_stores.models import FrozenFileChange, UserCreate
from openviking.server.identity import RequestContext, Role
from openviking.server.store_assembly import build_api_key_manager
from openviking.service.pack_service import PackService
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
from openviking_cli.session.user_id import UserIdentifier
from tests.server.account_store_fakes import InMemoryAGFS


def context(account="default", user="operator", role=Role.ADMIN):
    return RequestContext(user=UserIdentifier(account, user), role=role)


@pytest.fixture
def registry_fs():
    return SimpleNamespace(agfs=InMemoryAGFS())


@pytest_asyncio.fixture
async def manager(registry_fs):
    mgr = build_api_key_manager(root_key="root-secret", viking_fs=registry_fs)
    await mgr.load()
    await mgr.register_user("default", "operator", Role.ADMIN)
    yield mgr
    await mgr.close()


async def seed_registry(mgr):
    await mgr.register_user("default", "userA", Role.ADMIN)
    await mgr.register_user("default", "reader", Role.USER)
    await mgr.create_group("default", "team")
    await mgr.add_group_members("default", "team", ["userA", "reader"])
    await mgr.create_group("default", "empty")
    await mgr.set_frozen_file("default", "reader", "settings/locked.md", True)


def pack_service(fs, mgr, backend=None):
    service = PackService(fs, vector_store=backend)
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
