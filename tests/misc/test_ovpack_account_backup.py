# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Account OVPack portability, authorization, batching, and HTTP/task contracts."""

import asyncio
import json
import os
import threading
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest
import pytest_asyncio

from openviking.server.identity import RequestContext, Role
from openviking.server.store_assembly import build_api_key_manager
from openviking.service.pack_service import PackService
from openviking.storage.errors import ResourceBusyError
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
from tests.storage import test_transfer_merge_binding as transfer_fixtures

binding_fs = transfer_fixtures.binding_fs
indexed_fs = transfer_fixtures.indexed_fs
MANIFEST = "openviking-backup/_ovpack/manifest.json"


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
            context(), backup_type="account", max_part_size=101, output_dir=str(directory)
        )
        return str(directory / "manifest.json")
    return await service.backup_ovpack(
        str(directory / "account.ovpack"), context(), backup_type="account"
    )


@pytest.mark.parametrize(
    "content",
    [
        b"",
        b'{"kind":"wrong"}\n',
        b"\xff",
        b'{"kind":"openviking.account","version":1,"account_id":"acme"}\n{"type":"user"',
    ],
)
def test_invalid_jsonl(content, tmp_path):
    path = tmp_path / "bad.jsonl"
    path.write_bytes(content)
    with pytest.raises(InvalidArgumentError):
        read_account_snapshot(str(path))


@pytest.mark.asyncio
async def test_preflight_blocks_all_admin_demotions_before_any_batch(manager, monkeypatch):
    await manager.restore_batch(
        "default",
        "create_user",
        [{"user_id": f"admin{i:03}", "role": "admin"} for i in range(100)],
    )
    before = (await manager.export_account_state("default"))["users"]
    snapshot = {
        "version": 1,
        "account_id": "source",
        "users": [{"user_id": user_id, "role": "user", "frozen_files": []} for user_id in before],
        "groups": [],
    }
    write = AsyncMock(wraps=manager.restore_batch)
    before_write = AsyncMock()
    monkeypatch.setattr(manager, "restore_batch", write)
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
        "account_id": "source",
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
        "account_id": "source",
        "users": [
            *[{"user_id": f"u{i:03}", "role": "user", "frozen_files": []} for i in range(101)],
            {"user_id": "z" * 65, "role": "user", "frozen_files": []},
        ],
        "groups": [],
    }
    write, before_write = AsyncMock(wraps=manager.restore_batch), AsyncMock()
    monkeypatch.setattr(manager, "restore_batch", write)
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
@pytest.mark.parametrize("failure", ["size", "finalize", "cancel"])
async def test_failed_backup_preserves_previous_archive(manager, tmp_path, monkeypatch, failure):
    service = pack_service(None, manager)
    path = await account_archive(service, tmp_path)
    original = Path(path).read_bytes()
    await seed_registry(manager)
    error = InvalidArgumentError
    if failure == "size":
        service.max_single_file_bytes = 1
    else:
        error = RuntimeError if failure == "finalize" else asyncio.CancelledError
        monkeypatch.setattr(_PartArchiveBuilder, "finalize", AsyncMock(side_effect=error()))
    with pytest.raises(error):
        await service.backup_ovpack(path, context(), backup_type="account")
    assert Path(path).read_bytes() == original
    assert sorted(p.name for p in tmp_path.iterdir()) == ["account.ovpack"]


@pytest.mark.asyncio
async def test_bundle_rejects_overwrite_and_preserves_restorable_backup(
    manager, tmp_path, monkeypatch
):
    await seed_registry(manager)
    service = pack_service(None, manager)
    archive = await account_archive(service, tmp_path, bundle=True)
    directory = Path(archive).parent
    original = {path.name: path.read_bytes() for path in directory.iterdir()}
    assert len(original) > 2  # Manifest and multiple account fragments.
    await manager.register_user("default", "new-user", Role.USER)
    with monkeypatch.context() as patch:
        open_part = Mock()
        patch.setattr(_PartArchiveBuilder, "__init__", open_part)
        with pytest.raises(ConflictError, match="Choose a new directory"):
            await account_archive(service, tmp_path, bundle=True)
        open_part.assert_not_called()
    assert {path.name: path.read_bytes() for path in directory.iterdir()} == original

    await manager.create_account("fresh", "admin")
    await service.restore_ovpack_bundle(archive, context("fresh", role=Role.ROOT))
    restored = await manager.export_account_state("fresh")
    assert restored["groups"]["team"] == ["reader", "userA"]
    assert restored["users"]["reader"]["frozen_files"] == (
        "viking://user/reader/settings/locked.md",
    )
    assert "new-user" not in restored["users"]


@pytest.mark.asyncio
@pytest.mark.parametrize("existing", ["directory", "file", "symlink"])
async def test_bundle_rejects_existing_output_path(manager, tmp_path, existing):
    directory = tmp_path / "bundle"
    if existing == "directory":
        directory.mkdir()
    elif existing == "file":
        directory.write_bytes(b"existing file")
    else:
        directory.symlink_to(tmp_path, target_is_directory=True)
    with pytest.raises(ConflictError, match="Choose a new directory"):
        await pack_service(None, manager).backup_ovpack_bundle(
            context(), backup_type="account", output_dir=str(directory)
        )
    if existing == "directory":
        assert list(directory.iterdir()) == []
    elif existing == "file":
        assert directory.read_bytes() == b"existing file"
    else:
        assert directory.is_symlink()
        assert list(tmp_path.iterdir()) == [directory]


@pytest.mark.asyncio
async def test_concurrent_bundle_backups_claim_output_directory_once(manager, tmp_path):
    service = pack_service(None, manager)
    results = await asyncio.gather(
        account_archive(service, tmp_path, bundle=True),
        account_archive(service, tmp_path, bundle=True),
        return_exceptions=True,
    )
    archives = [result for result in results if isinstance(result, str)]
    assert len(archives) == 1
    assert sum(isinstance(result, ConflictError) for result in results) == 1
    await manager.create_account("fresh", "admin")
    await service.restore_ovpack_bundle(archives[0], context("fresh", role=Role.ROOT))
    assert (await manager.export_account_state("fresh"))["users"]["operator"]["role"] == Role.ADMIN


@pytest.mark.asyncio
async def test_backup_creates_parent_and_replaces_completed_archive(manager, tmp_path):
    service = pack_service(None, manager)
    directory = tmp_path / "new"
    path = await account_archive(service, directory)
    original = Path(path).read_bytes()
    await seed_registry(manager)
    assert await service.backup_ovpack(path, context(), backup_type="account") == path
    assert Path(path).read_bytes() != original
    await manager.create_account("fresh", "admin")
    await service.restore_ovpack(path, context("fresh", role=Role.ROOT))
    assert (await manager.export_account_state("fresh"))["groups"]["team"] == ["reader", "userA"]


@pytest.mark.asyncio
@pytest.mark.parametrize("bundle", [False, True])
@pytest.mark.parametrize("existing", [False, True])
async def test_freeze_promote_backup_restore(manager, tmp_path, bundle, existing):
    await manager.register_user("default", "reader", Role.USER)
    await manager.set_frozen_file("default", "reader", "settings/locked.md", True)
    await manager.set_role("default", "reader", Role.ADMIN)
    service = pack_service(None, manager)
    archive = await account_archive(service, tmp_path, bundle)
    await manager.create_account("fresh", "admin")
    if existing:
        await manager.register_user("fresh", "reader", Role.ADMIN)
    restore = service.restore_ovpack_bundle if bundle else service.restore_ovpack
    await restore(archive, context("fresh", role=Role.ROOT))
    user = (await manager.export_account_state("fresh"))["users"]["reader"]
    assert user["role"] == "admin"
    assert user["frozen_files"] == ("viking://user/reader/settings/locked.md",)
    with pytest.raises(PermissionDeniedError):
        await manager.set_frozen_file("fresh", "reader", "settings/new.md", True)


@pytest.mark.asyncio
async def test_single_restore_retains_validated_snapshot_after_path_replacement(
    manager, tmp_path, monkeypatch
):
    await seed_registry(manager)
    service = pack_service(None, manager)
    first = await account_archive(service, tmp_path / "first")
    await manager.register_user("default", "replacement-user", Role.USER)
    await manager.remove_group_members("default", "team", ["reader"])
    second = await account_archive(service, tmp_path / "second")
    await manager.create_account("fresh", "admin")
    validate = operations.validate_manifest_content

    def replace_after_validation(zf, manifest, *args):
        result = validate(zf, manifest, *args)
        # Uppercase hashes remain legal in both validation and the copied snapshot.
        manifest["account"]["sha256"] = manifest["account"]["sha256"].upper()
        os.replace(second, first)
        return result

    monkeypatch.setattr(operations, "validate_manifest_content", replace_after_validation)
    await service.restore_ovpack(first, context("fresh", role=Role.ROOT))
    restored = await manager.export_account_state("fresh")
    assert "replacement-user" not in restored["users"]
    assert restored["groups"]["team"] == ["reader", "userA"]
    assert restored["users"]["reader"]["frozen_files"] == (
        "viking://user/reader/settings/locked.md",
    )


@pytest.mark.asyncio
@pytest.mark.parametrize("field", ["size", "sha256"])
async def test_single_restore_rechecks_copied_snapshot_before_mutation(
    manager, tmp_path, monkeypatch, field
):
    service = pack_service(None, manager)
    archive = await account_archive(service, tmp_path)
    await manager.create_account("fresh", "admin")
    before = await manager.export_account_state("fresh")
    validate = operations.validate_manifest_content

    def change_expected_after_validation(zf, manifest, *args):
        result = validate(zf, manifest, *args)
        if field == "size":
            manifest["account"]["size"] += 1
        else:
            digest = manifest["account"]["sha256"]
            manifest["account"]["sha256"] = ("0" if digest[0] != "0" else "1") + digest[1:]
        return result

    write = AsyncMock(wraps=manager.restore_batch)
    monkeypatch.setattr(operations, "validate_manifest_content", change_expected_after_validation)
    monkeypatch.setattr(manager, "restore_batch", write)
    with pytest.raises(InvalidArgumentError, match="account checksum"):
        await service.restore_ovpack(archive, context("fresh", role=Role.ROOT))
    write.assert_not_awaited()
    assert await manager.export_account_state("fresh") == before


@pytest.mark.asyncio
async def test_cancelled_single_restore_keeps_reader_open_until_copy_finishes(
    manager, tmp_path, monkeypatch
):
    service = pack_service(None, manager)
    archive = await account_archive(service, tmp_path)
    await manager.create_account("fresh", "admin")
    before = await manager.export_account_state("fresh")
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
    task = asyncio.create_task(service.restore_ovpack(archive, context("fresh", role=Role.ROOT)))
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
    assert await manager.export_account_state("fresh") == before


@pytest.mark.asyncio
@pytest.mark.parametrize("bundle", [False, True])
async def test_account_restores_exclude_peers_until_all_batches_finish(
    manager, registry_fs, tmp_path, bundle
):
    await seed_registry(manager)
    service = pack_service(None, manager)
    archive = await account_archive(service, tmp_path, bundle)
    await manager.create_account("fresh", "admin")
    peer = build_api_key_manager(root_key="root-secret", viking_fs=registry_fs)
    await peer.load()
    peer_service = pack_service(None, peer)
    entered, release = asyncio.Event(), asyncio.Event()

    async def hold_first_write(*args):
        entered.set()
        await release.wait()

    restore = service.restore_ovpack_bundle if bundle else service.restore_ovpack
    peer_restore = peer_service.restore_ovpack_bundle if bundle else peer_service.restore_ovpack
    task = asyncio.create_task(
        restore(archive, context("fresh", role=Role.ROOT), on_write=hold_first_write)
    )
    try:
        await asyncio.wait_for(entered.wait(), 5)
        with pytest.raises((ResourceBusyError, TimeoutError)):
            await peer_restore(archive, context("fresh", role=Role.ROOT))
        # Another account is independent, including through a different manager.
        await peer_restore(archive, context(role=Role.ROOT))
        release.set()
        await task
        await peer_restore(archive, context("fresh", role=Role.ROOT))
        assert (await peer.export_account_state("fresh"))["groups"]["team"] == ["reader", "userA"]
        assert not registry_fs.agfs._leases
    finally:
        release.set()
        await task
        await peer.close()


@pytest.mark.asyncio
async def test_overlapping_different_membership_snapshots_cannot_both_succeed(manager):
    for user_id in ("alice", "bob"):
        await manager.register_user("default", user_id, Role.USER)
    await manager.create_group("default", "team")

    def snapshot(member):
        return {
            "version": 1,
            "account_id": "source",
            "users": [
                {"user_id": user_id, "role": "user", "frozen_files": []}
                for user_id in ("alice", "bob")
            ],
            "groups": [{"group_id": "team", "members": [member]}],
        }

    entered, release = asyncio.Event(), asyncio.Event()

    async def hold():
        entered.set()
        await release.wait()

    task = asyncio.create_task(
        AccountRestore(manager, context(), snapshot("alice"), before_write=hold).restore()
    )
    try:
        await asyncio.wait_for(entered.wait(), 5)
        with pytest.raises((ResourceBusyError, TimeoutError)):
            await AccountRestore(manager, context(), snapshot("bob")).restore()
    finally:
        release.set()
        await task
    assert (await manager.export_account_state("default"))["groups"]["team"] == ["alice"]
    await AccountRestore(manager, context(), snapshot("bob")).restore()
    assert (await manager.export_account_state("default"))["groups"]["team"] == ["bob"]


@pytest.mark.asyncio
async def test_cancelled_restore_releases_account_lock(manager, registry_fs):
    entered = asyncio.Event()
    snapshot = {
        "version": 1,
        "account_id": "source",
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
    manager, tmp_path, corrupt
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
    await manager.create_account("fresh", "admin")
    if corrupt:
        with pytest.raises(InvalidArgumentError, match="account checksum"):
            await service.restore_ovpack_bundle(archive, context("fresh", role=Role.ROOT))
        assert "operator" not in (await manager.export_account_state("fresh"))["users"]
    else:
        await service.restore_ovpack_bundle(archive, context("fresh", role=Role.ROOT))
        assert "operator" in (await manager.export_account_state("fresh"))["users"]
