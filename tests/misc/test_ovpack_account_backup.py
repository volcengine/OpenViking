# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Unified account OVPack portability, authorization, and batch contracts."""

import copy
import json
import zipfile
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
import pytest_asyncio
from pydantic import ValidationError

from openviking.server.identity import RequestContext, Role
from openviking.server.routers import pack
from openviking.server.store_assembly import build_api_key_manager
from openviking.service.pack_service import PackService
from openviking.storage.ovpack.accounts import (
    AccountRestore,
    capture_account_snapshot,
    read_account_snapshot,
    write_account_snapshot,
)
from openviking_cli.exceptions import (
    FailedPreconditionError,
    InvalidArgumentError,
    PermissionDeniedError,
    UnauthenticatedError,
)
from openviking_cli.session.user_id import UserIdentifier
from tests.server.account_store_fakes import InMemoryAGFS
from tests.storage import test_transfer_merge_binding as transfer_fixtures

binding_fs = transfer_fixtures.binding_fs
indexed_fs = transfer_fixtures.indexed_fs
MANIFEST = "openviking-backup/_ovpack/manifest.json"
REGISTRY_WRITE_METHODS = (
    "restore_batch",
    "restore_user_without_key",
    "set_role",
    "create_group",
    "add_group_members",
    "remove_group_members",
    "set_frozen_file",
)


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


@pytest.mark.asyncio
async def test_independent_account_roundtrip_peer_freshness_and_single_preflight(
    manager, registry_fs, tmp_path, monkeypatch
):
    await seed_registry(manager)
    peer = build_api_key_manager(root_key="root-secret", viking_fs=registry_fs)
    await peer.load()
    try:
        await peer.register_user("default", "peer", Role.USER)
        await peer.create_group("default", "peer-team")
        await peer.add_group_members("default", "peer-team", ["peer"])
        service = pack_service(None, manager)
        path = await service.backup_ovpack(str(tmp_path), context(), backup_type="account")
    finally:
        await peer.close()

    with zipfile.ZipFile(path) as archive:
        records = [
            json.loads(line)
            for line in archive.read("openviking-backup/_ovpack/account.jsonl").splitlines()
        ]
        assert json.loads(archive.read(MANIFEST))["type"] == "account"
    assert records[0] == {"kind": "openviking.account", "version": 1, "account_id": "default"}
    assert "secret" not in json.dumps(records) and "api_key" not in json.dumps(records)

    operator_key = await manager.create_account("target", "restore-operator")
    user_b_key = await manager.register_user("target", "userB")
    peer_key = await manager.register_user("target", "peer", Role.USER)
    reader_key = await manager.register_user("target", "reader", Role.ADMIN)
    await manager.set_frozen_file("target", "peer", "settings/stale.md", True)
    await manager.set_frozen_file("target", "userB", "settings/keep.md", True)
    await manager.create_group("target", "team")
    await manager.add_group_members("target", "team", ["userB", "reader"])
    await manager.create_group("target", "target-only")

    # Restore reuses preflight state without re-reading list_frozen_files.
    states = AsyncMock(wraps=manager.get_account_user_states)
    groups = AsyncMock(wraps=manager.get_group_memberships)
    monkeypatch.setattr(manager, "get_account_user_states", states)
    monkeypatch.setattr(manager, "get_group_memberships", groups)
    monkeypatch.setattr(
        manager,
        "list_frozen_files",
        AsyncMock(side_effect=AssertionError("redundant frozen state read")),
    )

    result = await service.restore_ovpack(path, context("target", "restore-operator"))
    assert result == "viking://"
    states.assert_awaited_once()
    groups.assert_awaited_once()
    assert (await manager.get_user_membership("target", "userA"))["role"] == Role.ADMIN
    assert (await manager.get_user_membership("target", "reader"))["role"] == Role.USER
    assert await manager.get_group_members("target", "team") == ["reader", "userA"]
    assert await manager.get_group_members("target", "empty") == []
    assert {g["group_id"] for g in await manager.get_groups("target")} == {
        "team",
        "empty",
        "peer-team",
        "target-only",
    }
    assert await manager.get_frozen_files("target", "reader") == (
        "viking://user/reader/settings/locked.md",
    )
    assert await manager.get_frozen_files("target", "peer") == ()
    assert await manager.get_frozen_files("target", "userB") == (
        "viking://user/userB/settings/keep.md",
    )
    assert (await manager.resolve_identity(operator_key)).role == Role.ADMIN
    assert (await manager.resolve_identity(user_b_key)).user_id == "userB"
    assert (await manager.resolve_identity(peer_key)).user_id == "peer"
    assert (await manager.resolve_identity(reader_key)).role == Role.USER
    assert await manager.get_user_key_fingerprint("target", "userA") is None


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
async def test_account_and_data_backup_restore_are_independent(
    indexed_fs, manager, tmp_path, monkeypatch
):
    fs, backend = indexed_fs
    await seed_registry(manager)
    maintenance = PackService._account_maintenance_ctx(context())
    await fs.write_file_bytes("viking://resources/doc.txt", b"T1", ctx=maintenance)
    service = pack_service(fs, manager, backend)
    account = await service.backup_ovpack(
        str(tmp_path / "account.ovpack"), context(), backup_type="account"
    )
    archive_path = tmp_path / "backup.ovpack"
    await service.backup_ovpack(str(archive_path), context())
    with zipfile.ZipFile(archive_path) as archive:
        manifest = json.loads(archive.read(MANIFEST))
    assert "account" not in manifest

    await manager.create_account("target", "restore-operator")
    ctx = context("target", "restore-operator")
    await service.restore_ovpack(account, ctx)
    before = await capture_account_snapshot(manager, ctx)
    monkeypatch.setattr("openviking.storage.ovpack.operations.vectorize_file", AsyncMock())
    monkeypatch.setattr(
        "openviking.storage.ovpack.operations.vectorize_directory_meta", AsyncMock()
    )
    assert await service.restore_ovpack(str(archive_path), ctx, on_conflict="overwrite") == (
        "viking://"
    )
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
async def test_invalid_snapshot_fails_before_any_write(manager, tmp_path, mutate, monkeypatch):
    await seed_registry(manager)
    path = write_account_snapshot(
        str(tmp_path / "account.jsonl"), await capture_account_snapshot(manager, context())
    )
    with open(path, encoding="utf-8") as stream:
        rows = [json.loads(line) for line in stream]
    mutate(rows)
    with open(path, "w", encoding="utf-8") as stream:
        stream.write("\n".join(json.dumps(row) for row in rows))
    for name in REGISTRY_WRITE_METHODS:
        monkeypatch.setattr(manager, name, AsyncMock(side_effect=AssertionError("registry write")))
    with pytest.raises(InvalidArgumentError):
        await AccountRestore(manager, context(), read_account_snapshot(path)).restore_identities()


@pytest.mark.parametrize(
    "content",
    [
        b"",
        b'{"kind":"wrong"}\n',
        b"\xff",
        b'{"kind":"openviking.account","version":1,"account_id":"acme"}\n{"type":"user"',
    ],
)
def test_malformed_and_truncated_jsonl_rejected(content, tmp_path):
    path = tmp_path / "a.jsonl"
    path.write_bytes(content)
    with pytest.raises(InvalidArgumentError):
        read_account_snapshot(str(path))


@pytest.mark.asyncio
async def test_restore_authorization_global_and_precondition_guards(
    manager, registry_fs, tmp_path, monkeypatch
):
    # Unconfigured store and non-admin callers.
    bare = PackService()
    for role in (Role.USER, Role.GLOBAL):
        with pytest.raises(PermissionDeniedError):
            await bare.backup_ovpack(
                str(tmp_path / "a.ovpack"), context(role=role), backup_type="account"
            )
        with pytest.raises(PermissionDeniedError):
            await bare.restore_ovpack("missing.ovpack", context(role=role))
    with pytest.raises(FailedPreconditionError, match="configured account store"):
        await bare.backup_ovpack(str(tmp_path / "a.ovpack"), context(), backup_type="account")

    # GLOBAL creation/membership requires ROOT; GLOBAL role transitions are forbidden.
    await manager.register_user("default", "global", Role.GLOBAL)
    await manager.create_group("default", "team")
    await manager.add_group_members("default", "team", ["global"])
    snapshot = await capture_account_snapshot(manager, context())
    await manager.create_account("target", "operator")
    with pytest.raises(PermissionDeniedError):
        await AccountRestore(manager, context("target"), snapshot).restore_identities()
    await AccountRestore(manager, context("target", role=Role.ROOT), snapshot).restore_identities()
    await AccountRestore(manager, context("target"), snapshot).restore_identities()
    await manager.remove_group_members("target", "team", ["global"])
    with pytest.raises(PermissionDeniedError):
        await AccountRestore(manager, context("target"), snapshot).restore_identities()
    changed = copy.deepcopy(snapshot)
    next(u for u in changed["users"] if u["user_id"] == "global")["role"] = Role.USER
    with pytest.raises(FailedPreconditionError):
        await AccountRestore(manager, context("target", role=Role.ROOT), changed).preflight()

    # Executing admin cannot demote self.
    demote = copy.deepcopy(snapshot)
    next(u for u in demote["users"] if u["user_id"] == "operator")["role"] = Role.USER
    with pytest.raises(FailedPreconditionError, match="demote"):
        await AccountRestore(manager, context(), demote).preflight()

    # Peer pending deletion blocks capture and restore before any write.
    await manager.register_user("default", "pending")
    archive = await pack_service(None, manager).backup_ovpack(
        str(tmp_path / "snap.ovpack"), context(), backup_type="account"
    )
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
        for name in REGISTRY_WRITE_METHODS:
            monkeypatch.setattr(
                manager, name, AsyncMock(side_effect=AssertionError("registry write"))
            )
        with pytest.raises(FailedPreconditionError, match="pending deletion"):
            await pack_service(None, manager).restore_ovpack(archive, context())
    finally:
        await peer.close()

    # Read-only store rejects restore.
    monkeypatch.setattr(type(manager._store), "read_only", property(lambda self: True))
    with pytest.raises(PermissionDeniedError, match="read-only"):
        await AccountRestore(manager, context(), snapshot).preflight()


@pytest.mark.asyncio
async def test_interrupted_restore_replay_and_atomic_publish_failure(
    manager, tmp_path, monkeypatch
):
    await seed_registry(manager)
    path = write_account_snapshot(
        str(tmp_path / "a.jsonl"), await capture_account_snapshot(manager, context())
    )
    original = Path(path).read_bytes()

    def fail_replace(*args):
        raise OSError("publish failed")

    with monkeypatch.context() as patch:
        patch.setattr("openviking.storage.ovpack.accounts.os.replace", fail_replace)
        with pytest.raises(OSError, match="publish failed"):
            write_account_snapshot(path, read_account_snapshot(path))
    assert Path(path).read_bytes() == original and list(tmp_path.iterdir()) == [Path(path)]

    await manager.create_account("target", "operator")
    create = manager.restore_batch
    sleep = AsyncMock()
    monkeypatch.setattr("openviking.storage.ovpack.accounts.asyncio.sleep", sleep)

    async def interrupted(*args):
        await create(*args)
        raise OSError("interrupted registry write")

    monkeypatch.setattr(manager, "restore_batch", interrupted)
    with pytest.raises(OSError):
        await AccountRestore(
            manager, context("target"), read_account_snapshot(path)
        ).restore_identities()
    sleep.assert_not_awaited()
    monkeypatch.setattr(manager, "restore_batch", create)
    restore = AccountRestore(manager, context("target"), read_account_snapshot(path))
    current_users = await restore.restore_identities()
    await restore.restore_frozen_files(current_users)
    assert await manager.get_group_members("target", "team") == ["reader", "userA"]


@pytest.mark.asyncio
async def test_restore_bounds_users_and_large_group_members_to_100(manager, tmp_path, monkeypatch):
    users = [
        {"user_id": f"u{index:03}", "role": "user", "frozen_files": []} for index in range(201)
    ]
    snapshot = {
        "version": 1,
        "account_id": "source",
        "users": users,
        "groups": [
            {"group_id": "large", "members": [user["user_id"] for user in users]},
            {"group_id": "empty", "members": []},
        ],
    }
    path = write_account_snapshot(str(tmp_path / "batch.jsonl"), snapshot)
    batches = []
    events = []
    original = manager.restore_batch

    async def observed(account_id, operation, records):
        batches.append((operation, len(records)))
        await original(account_id, operation, records)
        events.append(("committed", operation, len(records)))

    async def sleep(seconds):
        events.append(("sleep", seconds))

    monkeypatch.setattr(manager, "restore_batch", observed)
    monkeypatch.setattr("openviking.storage.ovpack.accounts.asyncio.sleep", sleep)
    await AccountRestore(manager, context(), read_account_snapshot(path)).restore_identities()
    assert batches == [
        ("create_user", 100),
        ("create_user", 100),
        ("create_user", 1),
        ("create_group", 2),
        ("add_member", 100),
        ("add_member", 100),
        ("add_member", 1),
    ]
    assert events == [
        event
        for operation, rows in batches
        for event in [("committed", operation, rows), ("sleep", 0.1)]
    ]
    assert await manager.get_group_members("default", "large") == [
        user["user_id"] for user in users
    ]
    assert await manager.get_group_members("default", "empty") == []


@pytest.mark.asyncio
@pytest.mark.parametrize("fail", [False, True])
async def test_account_http_routes_auth_and_temp_cleanup(monkeypatch, fail):
    req = SimpleNamespace(
        app=SimpleNamespace(state=SimpleNamespace(config=None, api_key_manager=object()))
    )
    with pytest.raises(PermissionDeniedError):
        await pack.backup_ovpack(req, pack.BackupRequest(type="account"), context(role=Role.USER))
    with pytest.raises(PermissionDeniedError):
        await pack.restore_ovpack(
            req, pack.RestoreRequest(temp_file_id="upload"), context(role=Role.USER)
        )
    with pytest.raises(ValidationError):
        pack.BackupRequest(include_account=True)
    with pytest.raises(ValidationError):
        pack.RestoreRequest(temp_file_id="upload", account_mode="restore")

    paths = []

    async def fake_backup(path, ctx, **kwargs):
        paths.append(Path(path))
        Path(path).write_text('{"kind":"openviking.account"}\n', encoding="utf-8")
        if fail:
            raise InvalidArgumentError("invalid snapshot")

    restore = AsyncMock(return_value="viking://")
    if fail:
        restore.side_effect = InvalidArgumentError("bad record")
    monkeypatch.setattr(
        pack,
        "get_service",
        lambda: SimpleNamespace(
            pack=SimpleNamespace(
                backup_ovpack=fake_backup, restore_ovpack=restore, _restore_fs=lambda *a, **kw: None
            )
        ),
    )
    resolved = SimpleNamespace(local_path="account.jsonl", cleanup=AsyncMock())
    store = SimpleNamespace(resolve_for_consume=AsyncMock(return_value=resolved))
    monkeypatch.setattr(pack.TempUploadStore, "build", lambda config: store)

    ctx = context()
    if fail:
        with pytest.raises(InvalidArgumentError):
            await pack.backup_ovpack(req, pack.BackupRequest(type="account"), ctx)
        with pytest.raises(InvalidArgumentError):
            await pack.restore_ovpack(req, pack.RestoreRequest(temp_file_id="upload"), ctx)
    else:
        response = await pack.backup_ovpack(req, pack.BackupRequest(type="account"), ctx)
        assert response.media_type == "application/zip"
        assert response.filename == "openviking-backup.ovpack"
        assert paths[0].exists()
        await response.background()
        result = await pack.restore_ovpack(req, pack.RestoreRequest(temp_file_id="upload"), ctx)
        assert result.result["uri"] == "viking://"
    assert not paths[0].exists()
    assert resolved.cleanup.await_count == 2
