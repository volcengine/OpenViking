# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Independent account portability and restore authorization regressions."""

import copy
import json
import zipfile
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
import pytest_asyncio

from openviking.server.identity import RequestContext, Role
from openviking.server.store_assembly import build_api_key_manager
from openviking.service.pack_service import PackService
from openviking.storage.ovpack.accounts import (
    AccountRestore,
    capture_account_snapshot,
    read_account_snapshot,
    validate_account_snapshot,
    write_account_snapshot,
)
from openviking_cli.exceptions import (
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


@pytest.mark.asyncio
async def test_capture_live_registry_and_excludes_all_credentials(manager, registry_fs):
    await seed_registry(manager)
    peer = build_api_key_manager(root_key="root-secret", viking_fs=registry_fs)
    await peer.load()
    try:
        await peer.register_user("default", "peer", Role.USER)
        await peer.create_group("default", "peer-team")
        await peer.add_group_members("default", "peer-team", ["peer"])
        await peer.remove_group_members("default", "team", ["reader"])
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
async def test_independent_account_roundtrip_without_content_store(manager, tmp_path):
    await seed_registry(manager)
    service = pack_service(None, manager)
    path = await service.backup_account(str(tmp_path), context())
    records = [json.loads(line) for line in open(path)]
    assert records[0] == {"kind": "openviking.account", "version": 1, "account_id": "default"}
    assert sum(record.get("type") == "membership" for record in records) == 2
    assert "secret" not in json.dumps(records) and "api_key" not in json.dumps(records)
    assert read_account_snapshot(path) == await capture_account_snapshot(manager, context())
    operator_key = await manager.create_account("target", "restore-operator")
    user_b_key = await manager.register_user("target", "userB")
    reader_key = await manager.register_user("target", "reader", Role.ADMIN)
    await manager.create_group("target", "team")
    await manager.add_group_members("target", "team", ["userB", "reader"])
    await manager.create_group("target", "target-only")
    result = await service.restore_account(path, context("target", "restore-operator"))
    assert result == {"account_id": "target", "users": 3, "groups": 2, "memberships": 2}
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
    assert (await manager.get_user_membership("default", "reader"))["role"] == Role.USER


@pytest.mark.asyncio
@pytest.mark.parametrize("multipart", [False, True])
async def test_account_then_data_restore_are_independent(
    indexed_fs,
    manager,
    tmp_path,
    monkeypatch,
    multipart,
):
    fs, backend = indexed_fs
    await seed_registry(manager)
    maintenance = PackService._account_maintenance_ctx(context())
    await fs.write_file_bytes("viking://resources/doc.txt", b"T1", ctx=maintenance)
    await fs.write_file_bytes("viking://user/userA/memories/a.md", b"userA at T1", ctx=maintenance)
    service = pack_service(fs, manager, backend)
    account = await service.backup_account(str(tmp_path / "account.jsonl"), context())
    archive_path = tmp_path / ("bundle" if multipart else "backup.ovpack")
    if multipart:
        manifest = await service.backup_ovpack_bundle(
            context(),
            max_part_size=5,
            output_dir=str(archive_path),
        )
        assert manifest["total_parts"] > 1
    else:
        await service.backup_ovpack(str(archive_path), context())
        with zipfile.ZipFile(archive_path) as archive:
            manifest = json.loads(archive.read(MANIFEST))
    assert "account" not in manifest
    await manager.create_account("target", "restore-operator")
    ctx = context("target", "restore-operator")
    await service.restore_account(account, ctx)
    before = await capture_account_snapshot(manager, ctx)
    monkeypatch.setattr("openviking.storage.ovpack.operations.vectorize_file", AsyncMock())
    monkeypatch.setattr(
        "openviking.storage.ovpack.operations.vectorize_directory_meta", AsyncMock()
    )
    restore = service.restore_ovpack_bundle if multipart else service.restore_ovpack
    assert await restore(str(archive_path), ctx, on_conflict="overwrite") == "viking://"
    assert await capture_account_snapshot(manager, ctx) == before
    assert (
        await fs.read_file_bytes(
            "viking://resources/doc.txt",
            ctx=PackService._account_maintenance_ctx(ctx),
        )
        == b"T1"
    )


@pytest.mark.asyncio
async def test_t1_deleted_a_t2_created_b_t3_restore_recreates_a_without_old_key(manager):
    old_key = await manager.register_user("default", "userA", Role.ADMIN)
    await manager.create_group("default", "team")
    await manager.add_group_members("default", "team", ["userA"])
    snapshot = await capture_account_snapshot(manager, context())
    await manager.begin_deletion(
        "default",
        "userA",
        task_id="delete",
        owner_account_id="default",
        owner_user_id="operator",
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
        lambda rows: rows[0].update(version=True),
        lambda rows: rows[0].update(account_id="../other"),
        lambda rows: rows.append(copy.deepcopy(rows[1])),
        lambda rows: rows[1].update(user_id="../escape"),
        lambda rows: rows[1].update(role="root"),
        lambda rows: rows[1].update(api_key="secret"),
        lambda rows: rows[1].update(frozen_files=["viking://user/other/a.md"]),
        lambda rows: rows.append({"type": "membership", "group_id": "team", "user_id": "missing"}),
        lambda rows: rows.append({"type": "membership", "group_id": "team", "user_id": "reader"}),
        lambda rows: rows.append({"type": "group", "group_id": "team"}),
        lambda rows: rows.append(
            {"type": "membership", "group_id": "unknown", "user_id": "reader"}
        ),
    ],
)
async def test_invalid_snapshot_fails_before_any_write(manager, tmp_path, change, monkeypatch):
    await seed_registry(manager)
    service = pack_service(None, manager)
    path = await service.backup_account(str(tmp_path / "account.jsonl"), context())
    rows = [json.loads(line) for line in open(path)]
    change(rows)
    with open(path, "w") as stream:
        stream.write("\n".join(json.dumps(row) for row in rows))
    before = await capture_account_snapshot(manager, context())
    for name in (
        "restore_user_without_key",
        "set_role",
        "create_group",
        "add_group_members",
        "remove_group_members",
        "set_frozen_file",
    ):
        monkeypatch.setattr(manager, name, AsyncMock(side_effect=AssertionError("registry write")))
    with pytest.raises(InvalidArgumentError):
        await service.restore_account(path, context())
    assert await capture_account_snapshot(manager, context()) == before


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
    await manager.register_user("default", "pending")
    snapshot = await capture_account_snapshot(manager, context())
    await manager.begin_deletion(
        "default",
        "pending",
        task_id="delete",
        owner_account_id="default",
        owner_user_id="operator",
    )
    with pytest.raises(FailedPreconditionError, match="pending deletion"):
        await AccountRestore(manager, context(), snapshot).preflight()
    monkeypatch.setattr(type(manager._store), "read_only", property(lambda self: True))
    with pytest.raises(PermissionDeniedError, match="read-only"):
        await AccountRestore(manager, context(), snapshot).preflight()


@pytest.mark.asyncio
@pytest.mark.parametrize("multipart", [False, True])
async def test_data_restore_ignores_account_file_and_needs_no_registry(
    tmp_path, monkeypatch, multipart
):
    path = tmp_path / ("bundle" if multipart else "backup.ovpack")
    source = PackService(FakeBackupVikingFS())
    if multipart:
        manifest = await source.backup_ovpack_bundle(context(), output_dir=str(path))
    else:
        await source.backup_ovpack(str(path), context())
        with zipfile.ZipFile(path) as archive:
            manifest = json.loads(archive.read(MANIFEST))
    assert "account" not in manifest
    (tmp_path / "openviking-account.jsonl").write_text("invalid independent snapshot")
    fs = FakeVikingFS()
    fs.stat = AsyncMock(side_effect=NotFoundError("viking://resources", "file"))
    monkeypatch.setattr("openviking.storage.ovpack.operations.vectorize_file", AsyncMock())
    monkeypatch.setattr(
        "openviking.storage.ovpack.operations.vectorize_directory_meta", AsyncMock()
    )
    target = PackService(fs)
    restore = target.restore_ovpack_bundle if multipart else target.restore_ovpack
    assert await restore(str(path), context()) == "viking://"
    assert fs.written_files


@pytest.mark.asyncio
async def test_account_operations_require_store_and_privilege(tmp_path):
    service = PackService()
    for role in (Role.USER, Role.GLOBAL):
        with pytest.raises(PermissionDeniedError):
            await service.backup_account(str(tmp_path / "a.jsonl"), context(role=role))
        with pytest.raises(PermissionDeniedError):
            await service.restore_account("missing.jsonl", context(role=role))
    with pytest.raises(FailedPreconditionError, match="configured account store"):
        await service.backup_account(str(tmp_path / "a.jsonl"), context())
    with pytest.raises(FailedPreconditionError, match="configured account store"):
        await service.restore_account("missing.jsonl", context())
    assert list(tmp_path.iterdir()) == []


@pytest.mark.asyncio
async def test_interrupted_registry_restore_can_be_replayed(manager, tmp_path, monkeypatch):
    await seed_registry(manager)
    service = pack_service(None, manager)
    path = await service.backup_account(str(tmp_path / "a.jsonl"), context())
    await manager.create_account("target", "operator")
    create = manager.restore_user_without_key

    async def interrupted(*args):
        await create(*args)
        raise OSError("interrupted registry write")

    monkeypatch.setattr(manager, "restore_user_without_key", interrupted)
    with pytest.raises(OSError):
        await service.restore_account(path, context("target"))
    monkeypatch.setattr(manager, "restore_user_without_key", create)
    await service.restore_account(path, context("target"))
    assert await manager.get_group_members("target", "team") == ["reader", "userA"]


def test_snapshot_size_limits(monkeypatch, tmp_path):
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
    monkeypatch.setattr("openviking.storage.ovpack.accounts.MAX_ACCOUNT_MEMBERSHIPS", 10)
    path = tmp_path / "a.jsonl"
    write_account_snapshot(str(path), snapshot)
    original = path.read_bytes()
    monkeypatch.setattr("openviking.storage.ovpack.accounts.MAX_ACCOUNT_FILE_BYTES", 20)
    with pytest.raises(InvalidArgumentError, match="size limit"):
        write_account_snapshot(str(path), snapshot)
    assert path.read_bytes() == original and list(tmp_path.iterdir()) == [path]
    with pytest.raises(InvalidArgumentError, match="size limit"):
        read_account_snapshot(str(path))


@pytest.mark.parametrize(
    ("limit", "value", "message"),
    [
        ("MAX_ACCOUNT_LINE_BYTES", 20, "size limit"),
        ("MAX_ACCOUNT_IDENTITIES", 1, "registry limits"),
        ("MAX_ACCOUNT_MEMBERSHIPS", 0, "registry limits"),
    ],
)
def test_jsonl_reader_enforces_streaming_limits(monkeypatch, tmp_path, limit, value, message):
    path = tmp_path / "a.jsonl"
    write_account_snapshot(
        str(path),
        {
            "version": 1,
            "account_id": "acme",
            "users": [{"user_id": "a", "role": "user", "frozen_files": []}],
            "groups": [{"group_id": "g", "members": ["a"]}],
        },
    )
    monkeypatch.setattr(f"openviking.storage.ovpack.accounts.{limit}", value)
    with pytest.raises(InvalidArgumentError, match=message):
        read_account_snapshot(str(path))


@pytest.mark.asyncio
async def test_truncated_last_record_fails_before_registry_writes(manager, tmp_path):
    service = pack_service(None, manager)
    path = await service.backup_account(str(tmp_path / "a.jsonl"), context())
    with open(path, "ab") as stream:
        stream.write(b'{"type":"user","user_id":"incomplete"')
    before = await capture_account_snapshot(manager, context())
    with pytest.raises(InvalidArgumentError, match="JSONL record"):
        await service.restore_account(path, context())
    assert await capture_account_snapshot(manager, context()) == before


@pytest.mark.parametrize("content", [b"", b"{", b"[]", b'{"kind":"wrong"}', b"\xff"])
def test_invalid_jsonl(content, tmp_path):
    path = tmp_path / "a.jsonl"
    path.write_bytes(content)
    with pytest.raises(InvalidArgumentError):
        read_account_snapshot(str(path))
