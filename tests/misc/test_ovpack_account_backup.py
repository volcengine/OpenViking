# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Account registry portability and restore authorization regressions."""

import copy
import io
import json
import zipfile
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
import pytest_asyncio

from openviking.server.identity import RequestContext, Role
from openviking.server.store_assembly import build_api_key_manager
from openviking.service.pack_service import PackService
from openviking.service.pack_tasks import PackTasks
from openviking.service.task_domain import TaskStatus
from openviking.service.task_store import PersistentTaskStore
from openviking.service.task_tracker import TaskTracker
from openviking.service.task_work_index import bind_task_context, prepare_task_payload
from openviking.storage.ovpack.accounts import (
    AccountRestore,
    capture_account_snapshot,
    validate_account_snapshot,
)
from openviking_cli.exceptions import (
    ConflictError,
    FailedPreconditionError,
    InvalidArgumentError,
    NotFoundError,
    PermissionDeniedError,
    UnauthenticatedError,
)
from openviking_cli.session.user_id import UserIdentifier
from tests.misc.test_ovpack_import_policy import FakeBackupVikingFS, FakeVikingFS
from tests.server.account_store_fakes import InMemoryAGFS
from tests.storage import test_transfer_merge_binding as transfer_fixtures
from tests.test_task_tracker import _FakeAgfs

# Register shared fixtures explicitly; pytest injects them by parameter name.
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
    manager = build_api_key_manager(root_key="root-secret", viking_fs=registry_fs)
    await manager.load()
    await manager.register_user("default", "operator", Role.ADMIN)
    yield manager
    await manager.close()


async def seed_registry(manager):
    await manager.register_user("default", "userA", Role.ADMIN)
    await manager.register_user("default", "reader", Role.USER)
    await manager.create_group("default", "team")
    await manager.add_group_members("default", "team", ["userA", "reader"])
    await manager.create_group("default", "empty")
    await manager.set_frozen_file("default", "reader", "settings/locked.md", True)


def pack_service(fs, manager, backend=None):
    service = PackService(fs, vector_store=backend)
    service.set_account_manager(manager)
    return service


def rewrite_snapshot(path, mutate):
    with zipfile.ZipFile(path) as archive:
        members = {name: archive.read(name) for name in archive.namelist()}
    manifest = json.loads(members[MANIFEST])
    mutate(manifest)
    members[MANIFEST] = json.dumps(manifest).encode()
    with zipfile.ZipFile(path, "w") as archive:
        for name, data in members.items():
            archive.writestr(name, data)


@pytest.mark.asyncio
async def test_capture_pages_live_registry_and_excludes_all_credentials(
    manager, registry_fs, monkeypatch
):
    await seed_registry(manager)
    # A peer process updates the registry while the first manager has cached state.
    peer = build_api_key_manager(root_key="root-secret", viking_fs=registry_fs)
    await peer.load()
    try:
        await peer.register_user("default", "peer", Role.USER)
        await peer.create_group("default", "peer-team")
        await peer.add_group_members("default", "peer-team", ["peer"])
        await peer.remove_group_members("default", "team", ["reader"])
        monkeypatch.setattr("openviking.storage.ovpack.accounts.PAGE_SIZE", 2)
        snapshot = await capture_account_snapshot(manager, context())
        assert {user["user_id"] for user in snapshot["users"]} == {
            "operator",
            "userA",
            "reader",
            "peer",
        }
        assert snapshot["groups"] == [
            {"group_id": "empty", "members": []},
            {"group_id": "peer-team", "members": ["peer"]},
            {"group_id": "team", "members": ["userA"]},
        ]
        assert "key" not in json.dumps(snapshot)
        assert "secret" not in json.dumps(snapshot)
    finally:
        await peer.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("multipart", [False, True])
async def test_account_backup_restore_real_content_and_registry(
    indexed_fs, manager, tmp_path, monkeypatch, multipart
):
    fs, backend = indexed_fs
    await seed_registry(manager)
    source_ctx = context()
    maintenance = PackService._account_maintenance_ctx(source_ctx)
    await fs.write_file_bytes("viking://resources/doc.txt", b"T1", ctx=maintenance)
    await fs.write_file_bytes("viking://user/userA/memories/a.md", b"userA at T1", ctx=maintenance)
    pack = pack_service(fs, manager, backend)
    archive_path = tmp_path / ("bundle" if multipart else "backup.ovpack")
    if multipart:
        manifest = await pack.backup_ovpack_bundle(
            source_ctx, max_part_size=5, output_dir=str(archive_path), include_account=True
        )
        assert manifest["total_parts"] > 1
        assert manifest["account"]["account_id"] == "default"
    else:
        await pack.backup_ovpack(str(archive_path), source_ctx, include_account=True)
        with zipfile.ZipFile(archive_path) as archive:
            manifest = json.loads(archive.read(MANIFEST))
            assert not any("/_system/" in name for name in archive.namelist())
        assert manifest["account"]["account_id"] == "default"
    assert "api_key" not in json.dumps(manifest["account"])
    assert "key_prefix" not in json.dumps(manifest["account"])

    # Restore into an existing different account: target-only B and its key survive.
    operator_key = await manager.create_account("target", "restore-operator")
    user_b_key = await manager.register_user("target", "userB")
    reader_key = await manager.register_user("target", "reader", Role.ADMIN)
    await manager.create_group("target", "team")
    await manager.add_group_members("target", "team", ["userB", "reader"])
    await manager.create_group("target", "target-only")
    target_ctx = context("target", "restore-operator")
    await fs.write_file_bytes(
        "viking://user/userB/memories/b.md",
        b"T2",
        ctx=PackService._account_maintenance_ctx(target_ctx),
    )
    writes = []
    original_write = fs.write_file_bytes

    async def checked_write(uri, data, **kwargs):
        assert await manager.get_user_membership("target", "userA") is not None
        # Freezes are applied after writes, so the restored settings do not block them.
        assert await manager.get_frozen_files("target", "reader") == ()
        writes.append(uri)
        return await original_write(uri, data, **kwargs)

    monkeypatch.setattr(fs, "write_file_bytes", checked_write)
    monkeypatch.setattr("openviking.storage.ovpack.operations.vectorize_file", AsyncMock())
    monkeypatch.setattr(
        "openviking.storage.ovpack.operations.vectorize_directory_meta", AsyncMock()
    )
    restore = pack.restore_ovpack_bundle if multipart else pack.restore_ovpack
    assert (
        await restore(
            str(archive_path), target_ctx, on_conflict="overwrite", account_mode="restore"
        )
        == "viking://"
    )
    monkeypatch.setattr(fs, "write_file_bytes", original_write)
    assert writes
    assert (await manager.get_user_membership("target", "userA"))["role"] == Role.ADMIN
    assert (await manager.get_user_membership("target", "reader"))["role"] == Role.USER
    assert await manager.get_group_members("target", "team") == ["reader", "userA"]
    assert await manager.get_group_members("target", "empty") == []
    assert {group["group_id"] for group in await manager.get_groups("target")} == {
        "team",
        "empty",
        "target-only",
    }
    assert await manager.get_frozen_files("target", "reader") == (
        "viking://user/reader/settings/locked.md",
    )
    assert (await manager.resolve_identity(operator_key)).role == Role.ADMIN
    assert (await manager.resolve_identity(user_b_key)).user_id == "userB"
    assert (await manager.resolve_identity(reader_key)).role == Role.USER
    assert await manager.get_user_key_fingerprint("target", "userA") is None
    new_key = await manager.regenerate_key("target", "userA")
    assert (await manager.resolve_identity(new_key)).role == Role.ADMIN
    target_maintenance = PackService._account_maintenance_ctx(target_ctx)
    assert await fs.read_file_bytes("viking://resources/doc.txt", ctx=target_maintenance) == b"T1"
    assert (
        await fs.read_file_bytes("viking://user/userA/memories/a.md", ctx=target_maintenance)
        == b"userA at T1"
    )
    assert not await fs.exists("viking://user/userB/memories/b.md", ctx=target_maintenance)
    # The source account is unaffected by the target replay.
    assert (await manager.get_user_membership("default", "reader"))["role"] == Role.USER
    assert await manager.get_group_members("default", "team") == ["reader", "userA"]


@pytest.mark.asyncio
async def test_t1_deleted_a_t2_created_b_t3_restore_recreates_a_without_old_key(manager):
    old_key = await manager.register_user("default", "userA", Role.ADMIN)
    await manager.create_group("default", "team")
    await manager.add_group_members("default", "team", ["userA"])
    snapshot = await capture_account_snapshot(manager, context())
    await manager.begin_deletion(
        "default", "userA", task_id="delete", owner_account_id="default", owner_user_id="operator"
    )
    await manager.finish_deletion("default", "userA", "delete")
    user_b_key = await manager.register_user("default", "userB")
    await manager.add_group_members("default", "team", ["userB"])
    restore = AccountRestore(manager, context(), snapshot)
    await restore.restore_identities()
    assert (await manager.get_user_membership("default", "userA"))["role"] == Role.ADMIN
    assert await manager.get_group_members("default", "team") == ["userA"]
    assert (await manager.resolve_identity(user_b_key)).user_id == "userB"
    with pytest.raises(UnauthenticatedError):
        await manager.resolve_identity(old_key)
    key = await manager.regenerate_key("default", "userA")
    await restore.restore_identities()
    assert (await manager.resolve_identity(key)).user_id == "userA"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "change",
    [
        lambda s: s.update(version=True),
        lambda s: s.update(account_id="../other"),
        lambda s: s["users"].append(copy.deepcopy(s["users"][0])),
        lambda s: s["users"][0].update(user_id="../escape"),
        lambda s: s["users"][0].update(role="root"),
        lambda s: s["users"][0].update(api_key="secret"),
        lambda s: s["users"][0].update(frozen_files=["viking://user/other/a.md"]),
        lambda s: s["groups"][0].update(members=["missing"]),
        lambda s: s["groups"][0].update(members=["userA", "userA"]),
        lambda s: s["groups"].append(copy.deepcopy(s["groups"][0])),
    ],
)
async def test_invalid_snapshot_fails_before_any_write(manager, tmp_path, change):
    await seed_registry(manager)
    archive = tmp_path / "backup.ovpack"
    await pack_service(FakeBackupVikingFS(), manager).backup_ovpack(
        str(archive), context(), include_account=True
    )
    rewrite_snapshot(archive, lambda manifest: change(manifest["account"]))
    fs = FakeVikingFS()
    before = await capture_account_snapshot(manager, context())
    with pytest.raises(InvalidArgumentError):
        await pack_service(fs, manager).restore_ovpack(str(archive), context())
    assert fs.written_files == fs.created_dirs == fs.removed_roots == []
    assert await capture_account_snapshot(manager, context()) == before


@pytest.mark.asyncio
async def test_snapshot_and_vector_preflight_precede_registry_writes(manager, tmp_path):
    archive = tmp_path / "backup.ovpack"
    await manager.register_user("default", "source-user")
    await pack_service(FakeBackupVikingFS(), manager).backup_ovpack(
        str(archive), context(), include_account=True
    )
    await manager.create_account("target", "operator")
    fs = FakeVikingFS()
    with pytest.raises(InvalidArgumentError):
        await pack_service(fs, manager).restore_ovpack(
            str(archive),
            context("target"),
            vector_mode="require",
            on_conflict="overwrite",
            account_mode="restore",
        )
    assert await manager.get_user_membership("target", "source-user") is None
    assert fs.written_files == []


@pytest.mark.asyncio
async def test_overwrite_inventory_failure_does_not_change_registry(
    binding_fs, manager, tmp_path, monkeypatch
):
    await manager.register_user("default", "source-user")
    archive = tmp_path / "backup.ovpack"
    await pack_service(FakeBackupVikingFS(), manager).backup_ovpack(
        str(archive), context(), include_account=True
    )
    await manager.create_account("target", "operator")
    target_ctx = context("target")
    await binding_fs.write_file_bytes(
        "viking://resources/old.txt",
        b"old",
        ctx=PackService._account_maintenance_ctx(target_ctx),
    )
    monkeypatch.setattr(
        "openviking.storage.ovpack.overwrite.OverwriteChanges.prepare",
        AsyncMock(side_effect=InvalidArgumentError("invalid target inventory")),
    )
    with pytest.raises(InvalidArgumentError, match="inventory"):
        await pack_service(binding_fs, manager).restore_ovpack(
            str(archive), target_ctx, on_conflict="overwrite", account_mode="restore"
        )
    assert await manager.get_user_membership("target", "source-user") is None
    assert await binding_fs.read_file_bytes("viking://resources/old.txt", ctx=target_ctx) == b"old"


@pytest.mark.asyncio
@pytest.mark.parametrize("conflict", ["skip", "fail"])
async def test_scope_conflict_does_not_restore_identities(manager, tmp_path, conflict):
    await manager.register_user("default", "source-user")
    archive = tmp_path / "backup.ovpack"
    await pack_service(FakeBackupVikingFS(), manager).backup_ovpack(
        str(archive), context(), include_account=True
    )
    await manager.create_account("target", "operator")
    pack = pack_service(FakeVikingFS({"viking://resources"}), manager)
    if conflict == "fail":
        with pytest.raises(ConflictError):
            await pack.restore_ovpack(
                str(archive), context("target"), on_conflict=conflict, account_mode="restore"
            )
    else:
        assert (
            await pack.restore_ovpack(
                str(archive), context("target"), on_conflict=conflict, account_mode="restore"
            )
            == "viking://"
        )
    assert await manager.get_user_membership("target", "source-user") is None


@pytest.mark.asyncio
async def test_global_restore_permissions_and_no_role_transition(manager):
    await manager.register_user("default", "global", Role.GLOBAL)
    await manager.create_group("default", "team")
    await manager.add_group_members("default", "team", ["global"])
    snapshot = await capture_account_snapshot(manager, context())
    await manager.create_account("target", "operator")
    with pytest.raises(PermissionDeniedError):
        await AccountRestore(manager, context("target"), snapshot).restore_identities()
    assert await manager.get_user_membership("target", "global") is None
    await AccountRestore(manager, context("target", role=Role.ROOT), snapshot).restore_identities()
    # An unchanged GLOBAL identity/group is safe for ADMIN replay.
    await AccountRestore(manager, context("target"), snapshot).restore_identities()
    await manager.remove_group_members("target", "team", ["global"])
    with pytest.raises(PermissionDeniedError):
        await AccountRestore(manager, context("target"), snapshot).restore_identities()
    changed = copy.deepcopy(snapshot)
    next(user for user in changed["users"] if user["user_id"] == "global")["role"] = Role.USER
    with pytest.raises(FailedPreconditionError):
        await AccountRestore(manager, context("target", role=Role.ROOT), changed).preflight()


@pytest.mark.asyncio
async def test_restore_rejects_read_only_deleting_and_operator_demotion(manager, monkeypatch):
    snapshot = await capture_account_snapshot(manager, context())
    snapshot["users"][0]["role"] = Role.USER
    with pytest.raises(FailedPreconditionError, match="demote"):
        await AccountRestore(manager, context(), snapshot).preflight()
    snapshot["users"][0]["role"] = Role.ADMIN
    await manager.register_user("default", "pending")
    snapshot = await capture_account_snapshot(manager, context())
    await manager.begin_deletion(
        "default", "pending", task_id="delete", owner_account_id="default", owner_user_id="operator"
    )
    with pytest.raises(FailedPreconditionError, match="pending deletion"):
        await AccountRestore(manager, context(), snapshot).preflight()
    monkeypatch.setattr(type(manager._store), "read_only", property(lambda self: True))
    with pytest.raises(PermissionDeniedError, match="read-only"):
        await AccountRestore(manager, context(), snapshot).preflight()


@pytest.mark.asyncio
async def test_restore_missing_account_store_rejects_new_snapshot_but_accepts_legacy(
    manager, tmp_path, monkeypatch
):
    archive = tmp_path / "backup.ovpack"
    await pack_service(FakeBackupVikingFS(), manager).backup_ovpack(
        str(archive), context(), include_account=True
    )
    fs = FakeVikingFS()
    fs.stat = AsyncMock(side_effect=NotFoundError("viking://resources", "file"))
    pack = PackService(fs)
    with pytest.raises(FailedPreconditionError, match="no account store"):
        await pack.restore_ovpack(str(archive), context(), account_mode="restore")
    rewrite_snapshot(archive, lambda manifest: manifest.pop("account"))
    monkeypatch.setattr("openviking.storage.ovpack.operations.vectorize_file", AsyncMock())
    monkeypatch.setattr(
        "openviking.storage.ovpack.operations.vectorize_directory_meta", AsyncMock()
    )
    assert await pack.restore_ovpack(str(archive), context()) == "viking://"


@pytest.mark.asyncio
@pytest.mark.parametrize("multipart", [False, True])
async def test_async_backup_download_includes_identity_snapshot(
    binding_fs, manager, monkeypatch, multipart
):
    await seed_registry(manager)
    ctx = context()
    await binding_fs.write_file_bytes(
        "viking://resources/doc.txt", b"doc", ctx=PackService._account_maintenance_ctx(ctx)
    )
    owner = {"account_id": ctx.account_id, "user_id": ctx.user.user_id}
    tracker = TaskTracker(PersistentTaskStore(_FakeAgfs()))
    await tracker.create("pack_backup", task_id="backup", **owner)
    await tracker.start("backup", **owner)
    monkeypatch.setattr("openviking.service.pack_tasks.get_task_tracker", lambda: tracker)
    handler = PackTasks(pack_service(binding_fs, manager))
    handler.resolve_role = manager.get_registered_user_role
    with bind_task_context("backup", task_type="pack_backup", **owner):
        payload, _ = prepare_task_payload(
            {
                "operation": "backup",
                "args": {"include_account": True, **({"max_part_size": 10} if multipart else {})},
                "role": Role.ADMIN,
                "group_ids": [],
                "actor_peer_id": None,
                "from_oauth": False,
            }
        )
    await handler.on_dequeue(payload)
    task = await tracker.get("backup", **owner)
    assert task.status is TaskStatus.COMPLETED, task
    if multipart:
        _, _, data = await handler.download_manifest("backup", ctx)
        manifest = json.loads(data)
    else:
        _, size, stream = await handler.download("backup", ctx)
        data = b"".join([chunk async for chunk in stream])
        assert len(data) == size
        with zipfile.ZipFile(io.BytesIO(data)) as archive:
            manifest = json.loads(archive.read(MANIFEST))
    assert manifest["account"] == await capture_account_snapshot(manager, ctx)


@pytest.mark.asyncio
@pytest.mark.parametrize("multipart,fail_registry", [(False, False), (True, False), (False, True)])
async def test_async_restore_worker_preserves_account_snapshot(
    binding_fs, manager, tmp_path, monkeypatch, multipart, fail_registry
):
    await manager.register_user("default", "source-user")
    source = pack_service(FakeBackupVikingFS(), manager)
    archive_path = tmp_path / ("bundle" if multipart else "backup.ovpack")
    if multipart:
        manifest = await source.backup_ovpack_bundle(
            context(), max_part_size=10, output_dir=str(archive_path), include_account=True
        )
        paths = {"manifest": archive_path / "manifest.json"}
        paths.update(
            {str(p["part_index"]): archive_path / p["filename"] for p in manifest["parts"]}
        )
        args = {"manifest_temp_file_id": "manifest", "part_temp_file_ids": list(paths)[1:]}
    else:
        await source.backup_ovpack(str(archive_path), context(), include_account=True)
        paths = {"upload": archive_path}
        args = {"temp_file_id": "upload"}
    args["on_conflict"] = "overwrite"
    args["account_mode"] = "restore"
    await manager.create_account("target", "operator")
    ctx = context("target")
    owner = {"account_id": ctx.account_id, "user_id": ctx.user.user_id}
    tracker = TaskTracker(PersistentTaskStore(_FakeAgfs()))
    await tracker.create("pack_restore", task_id="restore", **owner)
    await tracker.start("restore", **owner)
    monkeypatch.setattr("openviking.service.pack_tasks.get_task_tracker", lambda: tracker)
    monkeypatch.setattr("openviking.storage.ovpack.operations.vectorize_file", AsyncMock())
    monkeypatch.setattr(
        "openviking.storage.ovpack.operations.vectorize_directory_meta", AsyncMock()
    )
    handler = PackTasks(pack_service(binding_fs, manager))
    handler.resolve_role = manager.get_registered_user_role
    if fail_registry:
        create_user = manager.restore_user_without_key

        async def interrupted_create(*args):
            await create_user(*args)
            raise OSError("registry restore interrupted")

        monkeypatch.setattr(manager, "restore_user_without_key", interrupted_create)

    async def resolve(upload_id, ctx):
        return SimpleNamespace(local_path=str(paths[upload_id]), cleanup=AsyncMock())

    handler.upload_store = SimpleNamespace(resolve_for_consume=resolve)
    with bind_task_context("restore", task_type="pack_restore", **owner):
        payload, _ = prepare_task_payload(
            {
                "operation": "restore",
                "args": args,
                "role": Role.ADMIN,
                "group_ids": [],
                "actor_peer_id": None,
                "from_oauth": False,
            }
        )
    await handler.on_dequeue(payload)
    task = await tracker.get("restore", **owner)
    if fail_registry:
        assert task.status is TaskStatus.FAILED
        assert task.result["target_may_be_partial"] is True
        assert await manager.get_user_membership("target", "source-user") is not None
        assert not await binding_fs.exists("viking://resources/README.md", ctx=ctx)
        monkeypatch.setattr(manager, "restore_user_without_key", create_user)
        assert (
            await handler._pack.restore_ovpack(
                str(archive_path), ctx, on_conflict="overwrite", account_mode="restore"
            )
            == "viking://"
        )
        assert await binding_fs.exists("viking://resources/README.md", ctx=ctx)
        return
    assert task.status is TaskStatus.COMPLETED, task
    assert task.result["uri"] == "viking://"
    assert (await manager.get_user_membership("target", "source-user"))["role"] == Role.USER


def test_snapshot_size_limits(monkeypatch):
    snapshot = {
        "version": 1,
        "account_id": "acme",
        "users": [{"user_id": "a", "role": "user", "frozen_files": []}],
        "groups": [{"group_id": "g", "members": ["a"]}],
    }
    monkeypatch.setattr("openviking.storage.ovpack.accounts.MAX_ACCOUNT_IDENTITIES", 1)
    with pytest.raises(InvalidArgumentError, match="identity limit"):
        validate_account_snapshot(snapshot)
    monkeypatch.setattr("openviking.storage.ovpack.accounts.MAX_ACCOUNT_IDENTITIES", 10)
    monkeypatch.setattr("openviking.storage.ovpack.accounts.MAX_ACCOUNT_MEMBERSHIPS", 0)
    with pytest.raises(InvalidArgumentError, match="membership limit"):
        validate_account_snapshot(snapshot)


@pytest.mark.asyncio
@pytest.mark.parametrize("multipart", [False, True])
@pytest.mark.parametrize("include_account", [False, True])
async def test_default_restore_preserves_registry_and_backup_is_opt_in(
    manager, tmp_path, monkeypatch, multipart, include_account
):
    source = pack_service(FakeBackupVikingFS(), manager)
    archive_path = tmp_path / ("bundle" if multipart else "backup.ovpack")
    if multipart:
        manifest = await source.backup_ovpack_bundle(
            context(), output_dir=str(archive_path), include_account=include_account
        )
    else:
        await source.backup_ovpack(str(archive_path), context(), include_account=include_account)
        with zipfile.ZipFile(archive_path) as archive:
            manifest = json.loads(archive.read(MANIFEST))
    assert ("account" in manifest) is include_account
    await manager.register_user("default", "added-after-backup")
    before = await capture_account_snapshot(manager, context())
    fs = FakeVikingFS()
    fs.stat = AsyncMock(side_effect=NotFoundError("viking://resources", "file"))
    monkeypatch.setattr("openviking.storage.ovpack.operations.vectorize_file", AsyncMock())
    monkeypatch.setattr(
        "openviking.storage.ovpack.operations.vectorize_directory_meta", AsyncMock()
    )
    # Content restore works even without an account store when preserving identities.
    target = PackService(fs)
    restore = target.restore_ovpack_bundle if multipart else target.restore_ovpack
    assert await restore(str(archive_path), context()) == "viking://"
    assert fs.written_files
    assert await capture_account_snapshot(manager, context()) == before
    if not include_account:
        fs.written_files.clear()
        fs.created_dirs.clear()
        with pytest.raises(FailedPreconditionError, match="does not contain an account"):
            await restore(str(archive_path), context(), account_mode="restore")
        assert fs.written_files == fs.created_dirs == []


@pytest.mark.asyncio
@pytest.mark.parametrize("multipart", [False, True])
async def test_explicit_account_backup_requires_store(tmp_path, multipart):
    pack = PackService(FakeBackupVikingFS())
    with pytest.raises(FailedPreconditionError, match="configured account store"):
        if multipart:
            await pack.backup_ovpack_bundle(
                context(), output_dir=str(tmp_path / "bundle"), include_account=True
            )
        else:
            await pack.backup_ovpack(
                str(tmp_path / "backup.ovpack"), context(), include_account=True
            )
    assert list(tmp_path.iterdir()) == []


@pytest.mark.asyncio
@pytest.mark.parametrize("multipart", [False, True])
async def test_invalid_account_mode_rejected_before_reading_archive(multipart):
    pack = PackService(FakeVikingFS())
    restore = pack.restore_ovpack_bundle if multipart else pack.restore_ovpack
    with pytest.raises(InvalidArgumentError, match="account_mode"):
        await restore("missing.ovpack", context(), account_mode="replace")
