# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""File restore batches read and mutate authoritative state under registry leases."""

import asyncio
import json
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from openviking.server.account_stores.file import FileStore
from openviking.server.identity import Role
from openviking.server.store_assembly import build_api_key_manager
from openviking_cli.exceptions import (
    AlreadyExistsError,
    FailedPreconditionError,
    InvalidArgumentError,
    NotFoundError,
    PermissionDeniedError,
    UnauthenticatedError,
)
from tests.server.account_store_fakes import InMemoryAGFS


@pytest.mark.asyncio
@pytest.mark.parametrize("watch_enabled", [False, True])
@pytest.mark.parametrize("hashing", [False, True])
async def test_restore_preserves_peer_rotation_and_recreates_deleted_user(watch_enabled, hashing):
    fs = SimpleNamespace(agfs=InMemoryAGFS())
    writer = build_api_key_manager(
        root_key="root-secret", viking_fs=fs, api_key_hashing_enabled=hashing
    )
    await writer.load()
    await writer.create_account("acme", "admin")
    old_key = await writer.register_user("acme", "alice")
    deleted_key = await writer.register_user("acme", "deleted")
    await writer.create_group("acme", "team")
    await writer.add_group_members("acme", "team", ["alice", "deleted"])
    reader = build_api_key_manager(
        root_key="root-secret",
        viking_fs=fs,
        api_key_hashing_enabled=hashing,
        account_store_watch_enabled=watch_enabled,
        account_store_watch_interval_seconds=300,
    )
    await reader.load()
    try:
        assert await reader.get_user_group_ids("acme", "deleted") == ("team",)
        new_key = await writer.regenerate_key("acme", "alice")
        await writer.begin_deletion(
            "acme",
            "deleted",
            task_id="delete",
            owner_account_id="acme",
            owner_user_id="admin",
        )
        await writer.finish_deletion("acme", "deleted", "delete")
        await reader.restore_batch("acme", "create_user", [{"user_id": "deleted", "role": "user"}])
        assert (await reader.get_trusted_auth_snapshot("acme", "deleted"))["group_ids"] == ()
        assert await reader.get_user_group_ids("acme", "alice") == ("team",)
        assert ((await reader.export_account_state("acme"))["users"])["deleted"]["role"] == "user"
        assert await reader.get_user_key_fingerprint("acme", "deleted") is None
        with pytest.raises(UnauthenticatedError):
            await reader.resolve_identity(deleted_key)

        # Load a second peer rotation after the creation batch refreshed the cache.
        rotated_key = await writer.regenerate_key("acme", "alice")
        before = json.loads(fs.agfs.read("/local/acme/_system/users.json"))["users"]["alice"]
        await reader.restore_batch("acme", "set_role", [{"user_id": "alice", "role": "admin"}])
        after = json.loads(fs.agfs.read("/local/acme/_system/users.json"))["users"]["alice"]
        assert after == {**before, "role": "admin"}
        for revoked_key in (old_key, new_key):
            with pytest.raises(UnauthenticatedError):
                await reader.resolve_identity(revoked_key)
        assert (await reader.resolve_identity(rotated_key)).role == Role.ADMIN
    finally:
        await reader.close()
        await writer.close()


@pytest.mark.asyncio
async def test_restore_waits_for_peer_deletion_to_clear_memberships(monkeypatch):
    fs = SimpleNamespace(agfs=InMemoryAGFS())
    writer, reader = FileStore(fs), FileStore(fs)
    await writer.load()
    await writer.create_account("acme", "admin")
    await writer.create_user("acme", "alice", "user")
    await writer.create_group("acme", "team")
    await writer.add_group_members("acme", "team", ["alice"])
    await reader.load()
    await writer.begin_deletion(
        "acme", "alice", task_id="delete", owner_account_id="acme", owner_user_id="admin"
    )
    entered, release, restoring = asyncio.Event(), asyncio.Event(), asyncio.Event()
    write_groups = writer._write_groups_json
    acquire = reader._async_agfs.pathlock_acquire_exact

    async def pause_group_write(*args, **kwargs):
        entered.set()
        await release.wait()
        await write_groups(*args, **kwargs)

    async def observe_lease(*args, **kwargs):
        restoring.set()
        return await acquire(*args, **kwargs)

    monkeypatch.setattr(writer, "_write_groups_json", pause_group_write)
    monkeypatch.setattr(reader._async_agfs, "pathlock_acquire_exact", observe_lease)
    deletion = asyncio.create_task(writer.finish_deletion("acme", "alice", "delete"))
    try:
        await asyncio.wait_for(entered.wait(), 2)
        restore = asyncio.create_task(
            reader.restore_batch("acme", "create_user", [{"user_id": "alice", "role": "user"}])
        )
        try:
            await asyncio.wait_for(restoring.wait(), 2)
            assert "alice" in (await reader.export_account_state("acme"))["users"]
            assert not restore.done()
        finally:
            release.set()
            await restore
    finally:
        release.set()
        assert await deletion
    assert await reader.get_user_group_ids("acme", "alice") == ()


@pytest.mark.asyncio
@pytest.mark.parametrize("operation", ["add_noop", "add_missing", "remove_noop"])
async def test_group_update_refreshes_peer_memberships_on_noop_or_error(operation):
    fs = SimpleNamespace(agfs=InMemoryAGFS())
    writer, reader = FileStore(fs), FileStore(fs)
    await writer.load()
    await writer.create_account("acme", "admin")
    await writer.create_user("acme", "alice", "user")
    await writer.create_group("acme", "team")
    await writer.add_group_members("acme", "team", ["admin", "alice"])
    await reader.load()
    assert await reader.get_user_group_ids("acme", "alice") == ("team",)
    await writer.begin_deletion(
        "acme", "alice", task_id="delete", owner_account_id="acme", owner_user_id="admin"
    )
    await writer.finish_deletion("acme", "alice", "delete")
    await writer.restore_batch("acme", "create_user", [{"user_id": "alice", "role": "user"}])

    if operation == "add_noop":
        assert await reader.add_group_members("acme", "team", ["admin"]) is True
    elif operation == "add_missing":
        with pytest.raises(NotFoundError):
            await reader.add_group_members("acme", "team", ["missing"])
    else:
        assert await reader.remove_group_members("acme", "team", ["alice"]) is False
    assert await reader.get_user_group_ids("acme", "alice") == ()


@pytest.mark.asyncio
async def test_watched_status_reads_peer_account_deletion_and_creation():
    fs = SimpleNamespace(agfs=InMemoryAGFS())
    writer = FileStore(fs)
    reader = FileStore(fs, watch_enabled=True, watch_interval_seconds=300)
    await writer.load()
    await writer.create_account("acme", "admin")
    await reader.load()
    try:
        await writer.begin_deletion(
            "acme",
            None,
            task_id="delete",
            owner_account_id="acme",
            owner_user_id="admin",
        )
        assert (await reader.export_account_state("acme"))["status"] == "deleting"
        with pytest.raises(FailedPreconditionError):
            await reader.restore_batch("acme", "create_user", [{"user_id": "new", "role": "user"}])
        await writer.finish_deletion("acme", None, "delete")
        assert await reader.export_account_state("acme") is None
        await writer.create_account("acme", "new-admin")
        assert (await reader.export_account_state("acme"))["status"] == "active"
        await reader.restore_batch("acme", "create_user", [{"user_id": "new", "role": "user"}])
        assert set((await reader.export_account_state("acme"))["users"]) == {"new-admin", "new"}
    finally:
        await reader.close()
        await writer.close()


@pytest.mark.asyncio
async def test_file_batches_are_atomic_and_recheck_last_admin():
    fs = SimpleNamespace(agfs=InMemoryAGFS())
    store = FileStore(fs)
    await store.load()
    await store.create_account("acme", "admin")
    before = fs.agfs.read("/local/acme/_system/users.json")
    for records, error in [
        (
            [{"user_id": "new", "role": "user"}, {"user_id": "admin", "role": "user"}],
            AlreadyExistsError,
        ),
        (
            [{"user_id": "new", "role": "user"}, {"user_id": "x" * 65, "role": "user"}],
            InvalidArgumentError,
        ),
    ]:
        with pytest.raises(error):
            await store.restore_batch("acme", "create_user", records)
        assert fs.agfs.read("/local/acme/_system/users.json") == before
        assert set((await store.export_account_state("acme"))["users"]) == {"admin"}
    with pytest.raises(FailedPreconditionError, match="last active account admin"):
        await store.restore_batch("acme", "set_role", [{"user_id": "admin", "role": "user"}])
    assert fs.agfs.read("/local/acme/_system/users.json") == before
    with pytest.raises(PermissionDeniedError):
        await store.set_role("acme", "missing", "root")
    with pytest.raises(InvalidArgumentError):
        await store.set_role("acme", "missing", "invalid")
    with pytest.raises(InvalidArgumentError):
        await store.restore_batch(
            "acme", "set_frozen_file", [{"user_id": "missing", "path": "../evil", "frozen": True}]
        )
    await store.create_group("acme", "team")
    for operation in ("add_member", "remove_member"):
        with pytest.raises(InvalidArgumentError):
            await store.restore_batch(
                "acme", operation, [{"group_id": "team", "user_id": "../evil"}]
            )


@pytest.mark.asyncio
async def test_file_concurrent_demotions_preserve_one_admin():
    fs = SimpleNamespace(agfs=InMemoryAGFS())
    writer, peer = FileStore(fs), FileStore(fs)
    await writer.load()
    await writer.create_account("acme", "admin")
    await writer.create_user("acme", "second", "admin")
    await peer.load()
    results = await asyncio.gather(
        writer.restore_batch("acme", "set_role", [{"user_id": "admin", "role": "user"}]),
        peer.restore_batch("acme", "set_role", [{"user_id": "second", "role": "user"}]),
        return_exceptions=True,
    )
    assert sum(isinstance(result, FailedPreconditionError) for result in results) == 1
    assert (
        sum(
            user["role"] == "admin"
            for user in ((await writer.export_account_state("acme"))["users"]).values()
        )
        == 1
    )


@pytest.mark.asyncio
async def test_file_restore_role_batch_accepts_noop_in_account_without_admin():
    fs = SimpleNamespace(agfs=InMemoryAGFS())
    store = FileStore(fs)
    await store.load()
    await store.ensure_trusted_identities({"acme": {"alice"}})
    await store.restore_batch("acme", "set_role", [{"user_id": "alice", "role": "user"}])
    assert ((await store.export_account_state("acme"))["users"])["alice"]["role"] == Role.USER


@pytest.mark.asyncio
async def test_set_role_preserves_credentials_rotated_by_peer(monkeypatch):
    fs = SimpleNamespace(agfs=InMemoryAGFS())
    store = FileStore(fs)
    await store.load()
    await store.create_account("acme", "admin")
    await store.create_user_with_api_key("acme", "alice", "user", "old-key")
    original = store._async_agfs.pathlock_acquire_exact

    async def acquire(path, **kwargs):
        data = json.loads(fs.agfs.read(path))
        data["users"]["alice"]["key"] = "rotated-key"
        fs.agfs.write(path, json.dumps(data).encode())
        return await original(path, **kwargs)

    monkeypatch.setattr(store._async_agfs, "pathlock_acquire_exact", acquire)
    await store.set_role("acme", "alice", "admin")
    assert (
        json.loads(fs.agfs.read("/local/acme/_system/users.json"))["users"]["alice"]["key"]
        == "rotated-key"
    )


@pytest.mark.asyncio
async def test_file_group_and_frozen_batches_preserve_warm_memberships(monkeypatch):
    store = FileStore(SimpleNamespace(agfs=InMemoryAGFS()))
    await store.load()
    await store.create_account("acme", "admin")
    await store.create_user("acme", "alice", "user")
    await store.restore_batch("acme", "create_group", [{"group_id": "team"}])
    member = {"group_id": "team", "user_id": "alice"}
    await store.restore_batch("acme", "add_member", [member])

    write = AsyncMock(wraps=store._write_groups_json)
    monkeypatch.setattr(store, "_write_groups_json", write)
    await store.restore_batch("acme", "add_member", [member, member])
    await store.restore_batch("acme", "remove_member", [{**member, "user_id": "missing"}])
    write.assert_not_awaited()

    read = AsyncMock(wraps=store._read_json)
    monkeypatch.setattr(store, "_read_json", read)
    await store.set_role("acme", "alice", "admin")
    await store.set_role("acme", "alice", "user")
    frozen = {"user_id": "alice", "path": "settings/locked.md", "frozen": True}
    with pytest.raises(PermissionDeniedError):
        await store.restore_batch(
            "acme", "set_frozen_file", [frozen, {**frozen, "user_id": "admin"}]
        )
    assert await store.get_frozen_files("acme", "alice") == ()
    await store.restore_batch("acme", "set_frozen_file", [frozen])
    assert await store.get_frozen_files("acme", "alice") == (
        "viking://user/alice/settings/locked.md",
    )
    assert await store.get_user_group_ids("acme", "alice") == ("team",)
    assert all(call.args[0] != "/local/acme/_system/groups.json" for call in read.await_args_list)
    await store.restore_batch("acme", "remove_member", [member])
    assert await store.get_user_group_ids("acme", "alice") == ()
