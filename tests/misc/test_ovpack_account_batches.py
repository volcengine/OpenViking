# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Bounded maintenance reads, peer freshness, and restore preflight timing."""

from unittest.mock import AsyncMock

import pytest

from openviking.server.store_assembly import build_api_key_manager
from openviking.storage.ovpack.accounts import AccountRestore, capture_account_snapshot
from openviking_cli.exceptions import FailedPreconditionError, InvalidArgumentError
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
async def test_capture_user_state_limit_precedes_group_read(manager, monkeypatch):
    await manager.register_user("default", "one")
    await manager.register_user("default", "two")
    monkeypatch.setattr("openviking.storage.ovpack.accounts.MAX_ACCOUNT_IDENTITIES", 2)
    monkeypatch.setattr(
        manager, "get_group_memberships", AsyncMock(side_effect=AssertionError("group read"))
    )
    with pytest.raises(InvalidArgumentError, match="identity limit"):
        await capture_account_snapshot(manager, shared.context())


@pytest.mark.asyncio
async def test_restore_preflights_once_without_content_inventory(manager, tmp_path, monkeypatch):
    ctx = shared.context()
    source = shared.pack_service(None, manager)
    archive = tmp_path / "account.jsonl"
    await source.backup_account(str(archive), ctx)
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
    frozen = AsyncMock(wraps=manager.list_frozen_files)
    monkeypatch.setattr(manager, "get_account_user_states", states)
    monkeypatch.setattr(manager, "get_group_memberships", groups)
    monkeypatch.setattr(manager, "list_frozen_files", frozen)
    await source.restore_account(str(archive), ctx)
    assert events == ["preflight"]
    states.assert_awaited_once()
    groups.assert_awaited_once()
    frozen.assert_awaited_once()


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
