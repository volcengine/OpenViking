# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Complete maintenance reads, peer freshness, and restore preflight timing."""

from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from openviking.server.store_assembly import build_api_key_manager
from openviking.storage.ovpack.accounts import (
    AccountRestore,
    capture_account_snapshot,
    read_account_snapshot,
    write_account_snapshot,
)
from openviking_cli.exceptions import FailedPreconditionError
from tests.misc import test_ovpack_account_backup as shared

manager = shared.manager
registry_fs = shared.registry_fs
binding_fs = shared.binding_fs
indexed_fs = shared.indexed_fs


@pytest.mark.asyncio
@pytest.mark.parametrize("user_count", [1, 100])
async def test_capture_reads_users_json_once(manager, monkeypatch, user_count):
    for index in range(user_count):
        await manager.register_user("default", f"user-{index}")
    for name in ("get_deletion", "get_frozen_files", "get_user_membership", "list_users_page"):
        monkeypatch.setattr(manager, name, AsyncMock(side_effect=AssertionError("point read")))
    read = AsyncMock(wraps=manager._store._read_json)
    monkeypatch.setattr(manager._store, "_read_json", read)
    snapshot = await capture_account_snapshot(manager, shared.context())
    assert len(snapshot["users"]) == user_count + 1
    assert sum(call.args[0].endswith("/users.json") for call in read.call_args_list) == 1
    assert read.await_count == 4


@pytest.mark.asyncio
async def test_capture_detects_peer_deletion_hidden_from_active_user_list(manager, registry_fs):
    await manager.register_user("default", "pending")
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
            await capture_account_snapshot(manager, shared.context())
    finally:
        await peer.close()


@pytest.mark.asyncio
async def test_backup_and_restore_preflight_include_users_beyond_old_count_limit(
    manager, monkeypatch, tmp_path
):
    states = {
        "operator": {"role": "admin", "frozen_files": (), "deleting": False},
        **{
            f"user-{index:05d}": {"role": "user", "frozen_files": (), "deleting": False}
            for index in range(100_000)
        },
    }
    read = AsyncMock(return_value=states)
    monkeypatch.setattr(manager, "get_account_user_states", read)
    source = shared.pack_service(None, manager)
    path = await source.backup_account(str(tmp_path / "account.jsonl"), shared.context())
    snapshot = read_account_snapshot(path)
    assert len(snapshot["users"]) == 100_001
    assert snapshot["users"][-1]["user_id"] == "user-99999"
    read.assert_awaited_once_with("default")
    restore = AccountRestore(manager, shared.context(), snapshot)
    current_users, _ = await restore.preflight()
    assert len(current_users) == 100_001
    states["user-99999"]["deleting"] = True
    with pytest.raises(FailedPreconditionError, match="pending deletion"):
        await restore.preflight()


@pytest.mark.asyncio
async def test_snapshot_roundtrip_includes_memberships_beyond_old_count_limit(tmp_path):
    members = [f"user-{index}" for index in range(1001)]
    states = {user: {"role": "user", "frozen_files": (), "deleting": False} for user in members}
    groups = {f"group-{index}": members for index in range(1000)}
    manager = SimpleNamespace(
        get_account_status=AsyncMock(return_value="active"),
        get_account_user_states=AsyncMock(return_value=states),
        get_group_memberships=AsyncMock(return_value=groups),
        require_writable=lambda: None,
    )
    snapshot = await capture_account_snapshot(manager, shared.context())
    path = write_account_snapshot(str(tmp_path / "account.jsonl"), snapshot)
    restored = read_account_snapshot(path)
    assert len(restored["users"]) == 1001
    assert len(restored["groups"]) == 1000
    assert sum(len(group["members"]) for group in restored["groups"]) == 1_001_000
    assert restored == snapshot
    current_users, current_groups = await AccountRestore(
        manager, shared.context(), restored
    ).preflight()
    assert current_users == states and current_groups == groups


@pytest.mark.asyncio
async def test_restore_preflights_once_without_content_inventory(manager, tmp_path, monkeypatch):
    ctx = shared.context()
    await shared.seed_registry(manager)
    await manager.register_user("default", "new-user")
    await manager.set_frozen_file("default", "new-user", "settings/new.md", True)
    source = shared.pack_service(None, manager)
    archive = tmp_path / "account.jsonl"
    await source.backup_account(str(archive), ctx)
    await manager.create_account("target", "operator")
    await manager.register_user("target", "reader")
    await manager.set_frozen_file("target", "reader", "settings/stale.md", True)
    await manager.register_user("target", "target-only")
    await manager.set_frozen_file("target", "target-only", "settings/keep.md", True)
    events = []
    original = AccountRestore.preflight

    async def preflight(restore):
        events.append("preflight")
        return await original(restore)

    from openviking.storage.ovpack.overwrite import OverwriteChanges

    monkeypatch.setattr(AccountRestore, "preflight", preflight)
    monkeypatch.setattr(
        OverwriteChanges, "prepare", AsyncMock(side_effect=AssertionError("inventory"))
    )
    for name in ("get_deletion", "get_frozen_files", "get_user_membership"):
        monkeypatch.setattr(manager, name, AsyncMock(side_effect=AssertionError("point read")))
    states = AsyncMock(wraps=manager.get_account_user_states)
    groups = AsyncMock(wraps=manager.get_group_memberships)
    frozen = AsyncMock(side_effect=AssertionError("redundant frozen state read"))
    frozen_writes = AsyncMock(wraps=manager.set_frozen_file)
    monkeypatch.setattr(manager, "get_account_user_states", states)
    monkeypatch.setattr(manager, "get_group_memberships", groups)
    monkeypatch.setattr(manager, "list_frozen_files", frozen)
    monkeypatch.setattr(manager, "set_frozen_file", frozen_writes)
    await source.restore_account(str(archive), shared.context("target"))
    assert events == ["preflight"]
    states.assert_awaited_once()
    groups.assert_awaited_once()
    frozen.assert_not_awaited()
    assert sorted(call.args for call in frozen_writes.await_args_list) == [
        ("target", "new-user", "settings/new.md", True),
        ("target", "reader", "settings/locked.md", True),
        ("target", "reader", "settings/stale.md", False),
    ]
    assert await manager._store.get_frozen_files("target", "target-only") == (
        "viking://user/target-only/settings/keep.md",
    )


@pytest.mark.asyncio
async def test_restore_sees_peer_deletion_after_backup_before_writes(
    manager,
    registry_fs,
    tmp_path,
    monkeypatch,
):
    ctx = shared.context()
    await manager.register_user("default", "pending")
    source = shared.pack_service(None, manager)
    archive = tmp_path / "account.jsonl"
    await source.backup_account(str(archive), ctx)
    peer = build_api_key_manager(root_key="root-secret", viking_fs=registry_fs)
    await peer.load()
    await peer.begin_deletion(
        "default",
        "pending",
        task_id="peer-delete",
        owner_account_id="default",
        owner_user_id="operator",
    )
    writes = []
    for name in (
        "restore_user_without_key",
        "set_role",
        "create_group",
        "add_group_members",
        "remove_group_members",
        "set_frozen_file",
    ):
        write = AsyncMock(side_effect=AssertionError("registry write"))
        monkeypatch.setattr(manager, name, write)
        writes.append(write)
    try:
        with pytest.raises(FailedPreconditionError, match="pending deletion"):
            await source.restore_account(str(archive), ctx)
        for write in writes:
            write.assert_not_awaited()
    finally:
        await peer.close()
