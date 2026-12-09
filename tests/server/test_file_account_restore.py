# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""File restore batches read and mutate authoritative state under registry leases."""

import asyncio
import json
from types import SimpleNamespace

import pytest

from openviking.server.account_stores.file import FileStore
from openviking.server.identity import Role
from openviking.server.store_assembly import build_api_key_manager
from openviking_cli.exceptions import (
    AlreadyExistsError,
    FailedPreconditionError,
    InvalidArgumentError,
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
    reader = build_api_key_manager(
        root_key="root-secret",
        viking_fs=fs,
        api_key_hashing_enabled=hashing,
        account_store_watch_enabled=watch_enabled,
        account_store_watch_interval_seconds=300,
    )
    await reader.load()
    try:
        new_key = await writer.regenerate_key("acme", "alice")
        await writer.begin_deletion(
            "acme",
            "deleted",
            task_id="delete",
            owner_account_id="acme",
            owner_user_id="admin",
        )
        await writer.finish_deletion("acme", "deleted", "delete")
        before = json.loads(fs.agfs.read("/local/acme/_system/users.json"))["users"]["alice"]
        await reader.restore_batch("acme", "set_role", [{"user_id": "alice", "role": "admin"}])
        after = json.loads(fs.agfs.read("/local/acme/_system/users.json"))["users"]["alice"]
        assert after == {**before, "role": "admin"}
        with pytest.raises(UnauthenticatedError):
            await reader.resolve_identity(old_key)
        assert (await reader.resolve_identity(new_key)).role == Role.ADMIN
        await reader.restore_batch("acme", "create_user", [{"user_id": "deleted", "role": "user"}])
        assert (await reader.get_account_user_states("acme"))["deleted"]["role"] == "user"
        assert await reader.get_user_key_fingerprint("acme", "deleted") is None
        with pytest.raises(UnauthenticatedError):
            await reader.resolve_identity(deleted_key)
    finally:
        await reader.close()
        await writer.close()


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
        assert await reader.get_account_status("acme") == "deleting"
        with pytest.raises(FailedPreconditionError):
            await reader.restore_batch("acme", "create_user", [{"user_id": "new", "role": "user"}])
        await writer.finish_deletion("acme", None, "delete")
        assert await reader.get_account_status("acme") is None
        await writer.create_account("acme", "new-admin")
        assert await reader.get_account_status("acme") == "active"
        await reader.restore_batch("acme", "create_user", [{"user_id": "new", "role": "user"}])
        assert set(await reader.get_account_user_states("acme")) == {"new-admin", "new"}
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
        assert set(await store.get_account_user_states("acme")) == {"admin"}
    with pytest.raises(FailedPreconditionError, match="last active account admin"):
        await store.restore_batch("acme", "set_role", [{"user_id": "admin", "role": "user"}])
    assert fs.agfs.read("/local/acme/_system/users.json") == before


@pytest.mark.asyncio
async def test_file_concurrent_demotions_preserve_one_admin():
    fs = SimpleNamespace(agfs=InMemoryAGFS())
    writer, peer = FileStore(fs), FileStore(fs)
    await writer.load()
    await writer.create_account("acme", "admin")
    await writer.create_user("acme", "second", "admin")
    await peer.load()
    results = await asyncio.gather(
        writer.set_role("acme", "admin", "user"),
        peer.restore_batch("acme", "set_role", [{"user_id": "second", "role": "user"}]),
        return_exceptions=True,
    )
    assert sum(isinstance(result, FailedPreconditionError) for result in results) == 1
    assert (
        sum(
            user["role"] == "admin"
            for user in (await writer.get_account_user_states("acme")).values()
        )
        == 1
    )


@pytest.mark.asyncio
async def test_restore_rechecks_credentials_after_waiting_for_user_lease(monkeypatch):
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
    await store.restore_batch("acme", "set_role", [{"user_id": "alice", "role": "admin"}])
    assert (
        json.loads(fs.agfs.read("/local/acme/_system/users.json"))["users"]["alice"]["key"]
        == "rotated-key"
    )
