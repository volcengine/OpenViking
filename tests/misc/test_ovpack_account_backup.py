# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Account OVPack portability, authorization, batching, and HTTP/task contracts."""

import asyncio
import copy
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
from openviking.service.pack_service import PackService
from openviking.storage.ovpack import operations
from openviking.storage.ovpack.accounts import (
    AccountRestore,
    capture_account_snapshot,
    read_account_snapshot,
    write_account_snapshot,
)
from openviking.storage.ovpack.domains import restore_type
from openviking.storage.ovpack.operations import _PartArchiveBuilder
from openviking_cli.exceptions import (
    ConflictError,
    FailedPreconditionError,
    InvalidArgumentError,
    PermissionDeniedError,
    UnauthenticatedError,
    UnimplementedError,
)
from tests.server.account_store_fakes import InMemoryAGFS
from tests.server.ovpack_test_helpers import (
    account_archive,
    context,
    pack_service,
    seed_registry,
)
from tests.server.ovpack_test_helpers import (
    manager as manager,
)
from tests.server.ovpack_test_helpers import (
    registry_fs as registry_fs,
)
from tests.storage import test_transfer_merge_binding as transfer_fixtures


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


binding_fs = transfer_fixtures.binding_fs

indexed_fs = transfer_fixtures.indexed_fs

MANIFEST = "openviking-backup/_ovpack/manifest.json"


@pytest.mark.asyncio
@pytest.mark.parametrize("state", [None, {"status": "deleting", "users": {}, "groups": {}}])
@pytest.mark.parametrize("operation", ["backup", "restore"])
async def test_missing_and_deleting_account_exports_block_before_writes(
    manager, monkeypatch, state, operation
):
    export = AsyncMock(return_value=state)
    monkeypatch.setattr(manager, "export_account_state", export)
    with pytest.raises(FailedPreconditionError, match="active registered"):
        if operation == "backup":
            await capture_account_snapshot(manager, context())
        else:
            snapshot = {"version": 1, "account_id": "default", "users": [], "groups": []}
            before_write = AsyncMock()
            await AccountRestore(
                manager, context(), snapshot, before_write=before_write
            ).restore_identities()
    if operation == "restore":
        before_write.assert_not_awaited()
    export.assert_awaited_once_with("default")


@pytest.mark.asyncio
@pytest.mark.parametrize("bundle", [False, True])
async def test_roundtrip_peer_freshness_credentials_and_write_markers(
    target_manager, manager, registry_fs, tmp_path, monkeypatch, bundle
):
    await seed_registry(manager)
    peer = build_api_key_manager(root_key="root-secret", viking_fs=registry_fs)
    await peer.load()
    try:
        await peer.register_user("default", "peer")
        await peer.create_group("default", "peer-team")
        await peer.add_group_members("default", "peer-team", ["peer"])
        service = pack_service(None, manager)
        path = await account_archive(service, tmp_path, bundle)
    finally:
        await peer.close()
    parts = (
        [
            Path(path).parent / part["filename"]
            for part in json.loads(Path(path).read_text())["parts"]
        ]
        if bundle
        else [Path(path)]
    )
    raw = b""
    for part in parts:
        with zipfile.ZipFile(part) as archive:
            manifest = json.loads(archive.read(MANIFEST))
            assert manifest["type"] == "account" and manifest["scopes"] == []
            assert "dense" not in manifest["index"]
            raw += archive.read("openviking-backup/_ovpack/account.jsonl")
    records = [json.loads(line) for line in raw.splitlines()]
    assert records[0] == {"kind": "openviking.account", "version": 1, "account_id": "default"}
    assert "api_key" not in raw.decode() and "secret" not in raw.decode()

    manager = await target_manager()
    service = pack_service(None, manager)
    operator_key = await manager.register_user("default", "restore-operator", Role.ADMIN)
    old_key = await manager.register_user("default", "userA", Role.ADMIN)
    await manager.begin_deletion(
        "default",
        "userA",
        task_id="delete",
        owner_account_id="default",
        owner_user_id="restore-operator",
    )
    await manager.finish_deletion("default", "userA", "delete")
    keys = {
        user: await manager.register_user("default", user, role)
        for user, role in [("userB", Role.USER), ("peer", Role.USER), ("reader", Role.ADMIN)]
    }
    await manager.set_frozen_file("default", "peer", "settings/stale.md", True)
    await manager.set_frozen_file("default", "userB", "settings/keep.md", True)
    await manager.create_group("default", "team")
    await manager.add_group_members("default", "team", ["userB", "reader"])
    await manager.create_group("default", "target-only")
    export = AsyncMock(wraps=manager.export_account_state)
    monkeypatch.setattr(manager, "export_account_state", export)
    monkeypatch.setattr(
        manager, "list_frozen_files", AsyncMock(side_effect=AssertionError("reread"))
    )
    original, loop_thread = operations.read_archive_account, threading.get_ident()

    def inspect(*args, **kwargs):
        assert threading.get_ident() != loop_thread
        return original(*args, **kwargs)

    monkeypatch.setattr(operations, "read_archive_account", inspect)
    restore = service.restore_ovpack_bundle if bundle else service.restore_ovpack
    ctx, on_write = context("default", "restore-operator"), AsyncMock()
    assert await restore(path, ctx, on_write=on_write) == "viking://"
    export.assert_awaited_once_with("default")
    on_write.assert_awaited_once_with("viking://", False)
    assert await manager.get_group_members("default", "team") == ["reader", "userA"]
    assert await manager.get_group_members("default", "empty") == []
    assert {g["group_id"] for g in await manager.get_groups("default")} == {
        "team",
        "empty",
        "peer-team",
        "target-only",
    }
    assert await manager.get_frozen_files("default", "reader") == (
        "viking://user/reader/settings/locked.md",
    )
    assert await manager.get_frozen_files("default", "peer") == ()
    assert await manager.get_frozen_files("default", "userB") == (
        "viking://user/userB/settings/keep.md",
    )
    assert (await manager.resolve_identity(operator_key)).role == Role.ADMIN
    for user, key in keys.items():
        identity = await manager.resolve_identity(key)
        assert identity.user_id == user and identity.role == Role.USER
    assert await manager.get_user_key_fingerprint("default", "userA") is None
    with pytest.raises(UnauthenticatedError):
        await manager.resolve_identity(old_key)
    new_key = await manager.regenerate_key("default", "userA")
    on_write.reset_mock()
    await restore(path, ctx, on_write=on_write)
    on_write.assert_not_awaited()
    assert (await manager.resolve_identity(new_key)).role == Role.ADMIN
    await manager.set_frozen_file("default", "reader", "settings/locked.md", False)
    await restore(path, ctx, on_write=on_write)
    on_write.assert_awaited_once_with("viking://", False)
    if bundle:
        parts[-1].write_bytes(parts[-1].read_bytes() + b"corrupt")
        on_write.reset_mock()
        with pytest.raises(InvalidArgumentError):
            await restore(path, ctx, on_write=on_write)
        on_write.assert_not_awaited()


@pytest.mark.asyncio
async def test_account_and_data_restore_are_independent(
    target_manager, indexed_fs, manager, tmp_path, monkeypatch
):
    fs, backend = indexed_fs
    await seed_registry(manager)
    await fs.write_file_bytes(
        "viking://resources/doc.txt", b"T1", ctx=PackService._account_maintenance_ctx(context())
    )
    service = pack_service(fs, manager, backend)
    account = await account_archive(service, tmp_path)
    data = await service.backup_ovpack(str(tmp_path / "data.ovpack"), context())
    with zipfile.ZipFile(data) as archive:
        assert "account" not in json.loads(archive.read(MANIFEST))
    manager = await target_manager()
    await manager.register_user("default", "operator", Role.ADMIN)
    service = pack_service(fs, manager, backend)
    ctx = context("default")
    await service.restore_ovpack(account, ctx)
    before = await capture_account_snapshot(manager, ctx)
    for name in ("vectorize_file", "vectorize_directory_meta"):
        monkeypatch.setattr(f"openviking.storage.ovpack.operations.{name}", AsyncMock())
    await service.restore_ovpack(data, ctx, on_conflict="overwrite")
    assert await capture_account_snapshot(manager, ctx) == before
    assert (
        await fs.read_file_bytes(
            "viking://resources/doc.txt", ctx=PackService._account_maintenance_ctx(ctx)
        )
        == b"T1"
    )


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "mutate",
    [
        lambda rows: rows[0].update(version=True),
        lambda rows: rows[0].update(account_id="../other"),
        lambda rows: rows.append(copy.deepcopy(rows[1])),
        lambda rows: rows[1].update(role="root"),
        lambda rows: rows[1].update(api_key="secret"),
        lambda rows: rows[1].update(frozen_files=["viking://user/other/a.md"]),
        lambda rows: rows.append({"type": "membership", "group_id": "team", "user_id": "missing"}),
        lambda rows: rows.append(
            {"type": "membership", "group_id": "unknown", "user_id": "reader"}
        ),
    ],
)
async def test_invalid_snapshot_never_writes(manager, tmp_path, mutate, monkeypatch):
    await seed_registry(manager)
    path = write_account_snapshot(
        str(tmp_path / "account.jsonl"), await capture_account_snapshot(manager, context())
    )
    rows = [json.loads(line) for line in Path(path).read_text().splitlines()]
    mutate(rows)
    Path(path).write_text("\n".join(json.dumps(row) for row in rows))
    write = AsyncMock(side_effect=AssertionError("registry write"))
    monkeypatch.setattr(manager, "_create_user_identities", write)
    with pytest.raises(InvalidArgumentError):
        await AccountRestore(manager, context(), read_account_snapshot(path)).restore_identities()
    write.assert_not_awaited()


@pytest.mark.asyncio
async def test_global_authority_and_peer_deletion_guards(
    target_manager, manager, registry_fs, tmp_path
):
    await manager.register_user("default", "global", Role.GLOBAL)
    await manager.create_group("default", "team")
    await manager.add_group_members("default", "team", ["global"])
    snapshot = await capture_account_snapshot(manager, context())
    source = manager
    manager = await target_manager()
    await manager.register_user("default", "operator", Role.ADMIN)
    restore = AccountRestore(manager, context("default"), snapshot)
    with pytest.raises(PermissionDeniedError):
        await restore.restore_identities()
    await AccountRestore(manager, context("default", role=Role.ROOT), snapshot).restore_identities()
    await restore.restore_identities()
    await manager.remove_group_members("default", "team", ["global"])
    with pytest.raises(PermissionDeniedError):
        await restore.preflight()
    changed = copy.deepcopy(snapshot)
    next(u for u in changed["users"] if u["user_id"] == "global")["role"] = Role.USER
    with pytest.raises(FailedPreconditionError):
        await AccountRestore(manager, context("default", role=Role.ROOT), changed).preflight()
    manager = source
    changed = copy.deepcopy(snapshot)
    next(u for u in changed["users"] if u["user_id"] == "operator")["role"] = Role.USER
    with pytest.raises(FailedPreconditionError, match="demote"):
        await AccountRestore(manager, context(), changed).preflight()
    await manager.register_user("default", "pending")
    path = await account_archive(pack_service(None, manager), tmp_path)
    peer = build_api_key_manager(root_key="root-secret", viking_fs=registry_fs)
    await peer.load()
    try:
        await peer.begin_deletion(
            "default",
            "pending",
            task_id="delete",
            owner_account_id="default",
            owner_user_id="operator",
        )
        with pytest.raises(FailedPreconditionError, match="pending deletion"):
            await capture_account_snapshot(manager, context())
        marker = AsyncMock()
        with pytest.raises(FailedPreconditionError, match="pending deletion"):
            await pack_service(None, manager).restore_ovpack(path, context(), on_write=marker)
        marker.assert_not_awaited()
    finally:
        await peer.close()


@pytest.mark.asyncio
async def test_batch_bounds_and_commit_pacing(manager, monkeypatch):
    users = [{"user_id": f"u{i:03}", "role": "user", "frozen_files": []} for i in range(201)]
    snapshot = {
        "version": 1,
        "account_id": "default",
        "users": users,
        "groups": [
            {"group_id": "large", "members": [u["user_id"] for u in users]},
            {"group_id": "empty", "members": []},
        ],
    }
    events = []

    def observe(name, original):
        async def write(account_id, *args):
            await original(account_id, *args)
            events.append((name, len(args[-1])))

        return write

    async def sleep(seconds):
        events.append(("sleep", seconds))

    for name, method in (
        ("create_user", "_create_user_identities"),
        ("create_group", "create_groups"),
        ("add_member", "add_group_members"),
    ):
        monkeypatch.setattr(manager, method, observe(name, getattr(manager, method)))
    monkeypatch.setattr("openviking.storage.ovpack.accounts.asyncio.sleep", sleep)
    await AccountRestore(manager, context(), snapshot).restore_identities()
    batches = [
        ("create_user", 100),
        ("create_user", 100),
        ("create_user", 1),
        ("create_group", 2),
        ("add_member", 100),
        ("add_member", 100),
        ("add_member", 1),
    ]
    assert events == [e for batch in batches for e in (batch, ("sleep", 0.1))]
    assert await manager.get_group_members("default", "large") == [u["user_id"] for u in users]
    assert await manager.get_group_members("default", "empty") == []


@pytest.mark.asyncio
@pytest.mark.parametrize("trusted_account", [False, True])
async def test_account_backup_roundtrip_without_registered_admin(
    registry_fs, tmp_path, trusted_account
):
    mgr = build_api_key_manager(root_key="root-secret", viking_fs=registry_fs)
    await mgr.load()
    try:
        if trusted_account:
            await mgr.ensure_trusted_identities({"trusted": {"gateway-admin"}})
            # Trusted ingress asserts ADMIN; the registry independently stores USER.
            ctx = context("trusted", "gateway-admin", Role.ADMIN)
            assert (
                ((await mgr.export_account_state("trusted"))["users"])["gateway-admin"]["role"]
                == Role.USER
            )
        else:
            ctx = context(role=Role.ROOT)
            assert (await mgr.export_account_state("default"))["users"] == {}
        service = pack_service(None, mgr)
        backup = await service.backup_ovpack(
            str(tmp_path / "account.ovpack"), ctx, backup_type="account"
        )
        before = await capture_account_snapshot(mgr, ctx)
        on_write = AsyncMock()
        assert await service.restore_ovpack(backup, ctx, on_write=on_write) == "viking://"
        on_write.assert_not_awaited()
        assert await capture_account_snapshot(mgr, ctx) == before
    finally:
        await mgr.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("replacement", ["create", "promote"])
async def test_file_restore_promotes_replacement_before_demoting_sole_admin(manager, replacement):
    await manager.create_account("target", "a-admin")
    users = [{"user_id": f"z{i:03}", "role": "admin", "frozen_files": []} for i in range(101)]
    if replacement == "promote":
        for start in range(0, len(users), 100):
            await manager._create_user_identities(
                "target",
                [UserCreate(user["user_id"], "user") for user in users[start : start + 100]],
            )
    snapshot = {
        "version": 1,
        "account_id": "target",
        "groups": [],
        "users": [{"user_id": "a-admin", "role": "user", "frozen_files": []}, *users],
    }
    await AccountRestore(
        manager, context("target", "a-admin", Role.ROOT), snapshot
    ).restore_identities()
    states = (await manager.export_account_state("target"))["users"]
    assert states["a-admin"]["role"] == "user"
    assert all(states[user["user_id"]]["role"] == "admin" for user in users)


@pytest.mark.asyncio
async def test_service_domain_and_initialization_guards(tmp_path):
    bare = PackService()
    for role in (Role.USER, Role.GLOBAL):
        with pytest.raises(PermissionDeniedError):
            await bare.backup_ovpack(str(tmp_path / "a"), context(role=role), backup_type="account")
        with pytest.raises(PermissionDeniedError):
            await bare.restore_ovpack("missing", context(role=role))
    with pytest.raises(FailedPreconditionError, match="configured account store"):
        await bare.backup_ovpack(str(tmp_path / "a"), context(), backup_type="account")
    for restore in (bare.restore_ovpack, bare.restore_ovpack_bundle):
        with pytest.raises(FileNotFoundError):
            await restore("missing", context(), backup_type="full")
    for requested in (None, "data", "account", "full"):
        with pytest.raises(UnimplementedError):
            restore_type({"type": "full"}, requested)
    for source, requested in (("data", "account"), ("account", "data")):
        with pytest.raises(InvalidArgumentError):
            restore_type({"type": source}, requested)


@pytest_asyncio.fixture
async def http_pack(manager, tmp_path, monkeypatch):
    from openviking.server.app import create_app

    service = pack_service(None, manager)
    path = await account_archive(service, tmp_path)
    resolved = SimpleNamespace(local_path=path, cleanup=AsyncMock())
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
        yield SimpleNamespace(
            client=client, service=service, store=store, resolved=resolved, tasks=tasks, app=app
        )


@pytest.mark.asyncio
async def test_http_types_options_auth_and_cleanup(http_pack):
    client = http_pack.client
    for endpoint in ("backup", "restore"):
        for wait in (False, True):
            body = {"type": "full", "wait": wait}
            if endpoint == "restore":
                body["temp_file_id"] = "upload"
            response = await client.post(f"/api/v1/pack/{endpoint}", json=body)
            assert (
                response.status_code == 501 and response.json()["error"]["code"] == "UNIMPLEMENTED"
            )
    for flag in (False, True):
        response = await client.post(
            "/api/v1/pack/backup", json={"type": "account", "include_vectors": flag}
        )
        assert response.status_code == (400 if flag else 200)
    http_pack.tasks.submit.reset_mock()
    for wait in (False, True):
        for option in (
            {"on_conflict": None},
            {"vector_mode": None},
            {"on_conflict": "overwrite"},
            {"vector_mode": "auto"},
        ):
            response = await client.post(
                "/api/v1/pack/restore",
                json={
                    "temp_file_id": "upload",
                    "type": "account",
                    "wait": wait,
                    **option,
                },
            )
            assert response.status_code == 400
    http_pack.tasks.submit.assert_not_awaited()
    http_pack.store.resolve_for_consume.assert_not_awaited()
    for endpoint, old in (
        ("backup", {"include_account": True}),
        ("restore", {"temp_file_id": "upload", "account_mode": "restore"}),
    ):
        assert (await client.post(f"/api/v1/pack/{endpoint}", json=old)).status_code == 400
    response = await client.post("/api/v1/pack/restore", json={"temp_file_id": "upload"})
    assert response.status_code == 200
    http_pack.store.resolve_for_consume.assert_awaited_once()
    http_pack.resolved.cleanup.assert_awaited_once()
    http_pack.app.dependency_overrides[pack.get_request_context] = lambda: context(
        "other", role=Role.ROOT
    )
    cross_account = await client.post("/api/v1/pack/restore", json={"temp_file_id": "upload"})
    assert cross_account.status_code == 400 and "same account_id" in cross_account.text
    http_pack.app.dependency_overrides[pack.get_request_context] = context
    response = await client.post("/api/v1/pack/backup", json={"type": "account", "wait": False})
    assert (
        response.status_code == 200
        and http_pack.tasks.submit.await_args.args[1]["backup_type"] == "account"
    )
    http_pack.app.dependency_overrides[pack.get_request_context] = lambda: context(role=Role.USER)
    assert (await client.post("/api/v1/pack/backup", json={"type": "account"})).status_code == 403
    assert (
        await client.post("/api/v1/pack/restore", json={"temp_file_id": "upload"})
    ).status_code == 403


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
            name = "openviking-backup/_ovpack/account.jsonl"
            central_name = data.index(name.encode(), archive.start_dir)
        data[central_name - 46 + 16] ^= 1
    path.write_bytes(data)
    response = await http_pack.client.post("/api/v1/pack/restore", json={"temp_file_id": "upload"})
    assert response.status_code == 400 and response.json()["error"]["code"] == "INVALID_ARGUMENT"
    http_pack.store.resolve_for_consume.assert_awaited_once()
    http_pack.resolved.cleanup.assert_awaited_once()


@pytest.mark.asyncio
@pytest.mark.parametrize("field", ["index", "records"])
@pytest.mark.parametrize("value", [None, [], "invalid", False])
async def test_http_invalid_index_shape_is_400_before_writes(
    http_pack, manager, monkeypatch, field, value
):
    path = Path(http_pack.resolved.local_path)
    with zipfile.ZipFile(path) as archive:
        members = {info.filename: archive.read(info) for info in archive.infolist()}
    manifest = json.loads(members[MANIFEST])
    if field == "index":
        manifest["index"] = value
    else:
        manifest["index"]["records"] = value
    members[MANIFEST] = json.dumps(manifest).encode()
    with zipfile.ZipFile(path, "w") as archive:
        for name, raw in members.items():
            archive.writestr(name, raw)
    write = AsyncMock(wraps=manager._create_user_identities)
    monkeypatch.setattr(manager, "_create_user_identities", write)
    response = await http_pack.client.post("/api/v1/pack/restore", json={"temp_file_id": "upload"})
    assert response.status_code == 400 and response.json()["error"]["code"] == "INVALID_ARGUMENT"
    assert response.json()["error"]["details"]["field"] == (
        "index" if field == "index" else "index.records"
    )
    write.assert_not_awaited()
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
    monkeypatch.setattr(pack, "get_service", lambda: SimpleNamespace(pack_tasks=tasks))

    def unexpected_store(config):
        raise AssertionError("upload accessed before dequeue")

    monkeypatch.setattr(pack.TempUploadStore, "build", unexpected_store)
    req = SimpleNamespace(
        app=SimpleNamespace(state=SimpleNamespace(config=None, api_key_manager=object()))
    )
    args = (
        {"manifest_temp_file_id": "manifest", "part_temp_file_ids": ["part"]}
        if bundle
        else {"temp_file_id": "upload"}
    )
    if backup_type is None:
        args["vector_mode"] = None
    await pack.restore_ovpack(
        req, pack.RestoreRequest(wait=False, type=backup_type, **args), context()
    )
    submitted = tasks.submit.await_args.args[1]
    assert submitted["backup_type"] == backup_type
    assert submitted["data_options"] == (["vector_mode"] if backup_type is None else [])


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
    service = pack_service(None, manager)
    path = await account_archive(service, tmp_path, bundle)
    if scenario == "corrupt_manifest":
        if bundle:
            part_names = [p["filename"] for p in json.loads(Path(path).read_text())["parts"]]
            Path(path).write_bytes(b"not JSON")
        else:
            Path(path).write_bytes(b"not ZIP")
    manager = await target_manager()
    await manager.register_user("default", "operator", Role.ADMIN)
    service = pack_service(None, manager)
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
    owner = {"account_id": "default", "user_id": "operator"}
    tracker = TaskTracker(PersistentTaskStore(_FakeAgfs()))
    await tracker.create("pack_restore", task_id="restore", **owner)
    await tracker.start("restore", **owner)
    monkeypatch.setattr("openviking.service.pack_tasks.get_task_tracker", lambda: tracker)
    if scenario == "interrupt":
        original = manager._create_user_identities

        async def fail(*args):
            await original(*args)
            raise OSError("interrupted")

        monkeypatch.setattr(manager, "_create_user_identities", fail)
    cleanup = AsyncMock()

    async def resolve(upload_id, ctx):
        return SimpleNamespace(
            local_path=str(Path(path).parent / upload_id) if bundle else path, cleanup=cleanup
        )

    handler = PackTasks(service)
    handler.upload_store = SimpleNamespace(resolve_for_consume=AsyncMock(side_effect=resolve))
    args = (
        {
            "manifest_temp_file_id": "manifest.json",
            "part_temp_file_ids": [
                p["filename"] for p in json.loads(Path(path).read_text())["parts"]
            ]
            if scenario != "corrupt_manifest"
            else part_names,
        }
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
    if scenario == "success":
        assert task.status == "completed"
        assert await manager.get_group_members("default", "team") == ["reader", "userA"]
    else:
        assert task.status == "failed"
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
