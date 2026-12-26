# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

import asyncio
import base64
import json
import os
import threading
from datetime import datetime
from types import SimpleNamespace
from typing import cast
from unittest.mock import AsyncMock
from uuid import uuid4

import pytest
from argon2 import PasswordHasher
from sqlalchemy import delete, func, select
from sqlalchemy.ext.asyncio import create_async_engine

from openviking.server.account_stores.file import FileStore
from openviking.server.account_stores.models import GroupCreate, UserCreate, UserRoleChange
from openviking.server.account_stores.mysql import MySQLAccountStore
from openviking.server.account_stores.mysql_schema import (
    Account,
    Base,
    GroupMember,
    User,
)
from openviking.server.api_keys import APIKeyManager, generate_api_key
from openviking.server.identity import Role
from openviking.server.store_assembly import build_api_key_manager
from openviking.storage.viking_fs import VikingFS
from openviking.utils.agfs_utils import RagfsBindingConfig, create_agfs_client
from openviking_cli.exceptions import (
    AlreadyExistsError,
    FailedPreconditionError,
    InvalidArgumentError,
    NotFoundError,
    PermissionDeniedError,
    UnauthenticatedError,
)
from openviking_cli.utils.config.agfs_config import AGFSConfig
from openviking_cli.utils.config.cache_config import CacheConfig
from tests.server.account_store_fakes import InMemoryAGFS


def _file_store() -> FileStore:
    return FileStore(SimpleNamespace(agfs=InMemoryAGFS()))


def test_mysql_account_schema_defines_management_list_indexes():
    indexes = {
        str(index.name): tuple(column.name for column in index.columns)
        for table_name in (Account.__tablename__, User.__tablename__)
        for index in Base.metadata.tables[table_name].indexes
    }

    assert indexes["ix_ov_accounts_account_created"] == (
        "service_name",
        "created_at",
        "account_id",
    )
    assert indexes["ix_ov_accounts_user_active_created"] == (
        "service_name",
        "account_pk",
        "deletion_task_id",
        "created_at",
        "user_pk",
    )
    assert indexes["ix_ov_accounts_user_role_active_created"] == (
        "service_name",
        "account_pk",
        "role",
        "deletion_task_id",
        "created_at",
        "user_pk",
    )


def test_mysql_account_summary_formats_naive_datetimes_as_utc():
    summary = MySQLAccountStore._account_summary(
        SimpleNamespace(
            account_id="default",
            created_at=datetime(2026, 10, 24, 1, 2, 3, 456789),
            deletion_task_id=None,
        ),
        0,
    )

    assert summary["created_at"] == "2026-10-24T01:02:03.456789+00:00"


@pytest.mark.parametrize(
    "account_id,user_id",
    [
        pytest.param("acme", "alice", id="normal"),
        pytest.param("a" * 1024, "alice", id="long-existing-account"),
        pytest.param("acme", "u" * 1024, id="long-existing-user"),
    ],
)
async def test_user_without_role_defaults_to_user_during_authentication(account_id, user_id):
    agfs = InMemoryAGFS()
    agfs.write(
        "/local/_system/accounts.json",
        json.dumps({"accounts": {account_id: {"created_at": "existing"}}}).encode(),
    )
    api_key = generate_api_key(account_id, user_id)
    agfs.write(
        f"/local/{account_id}/_system/users.json",
        json.dumps({"users": {user_id: {"key": api_key}}}).encode(),
    )
    manager = build_api_key_manager("root", SimpleNamespace(agfs=agfs))
    await manager.load()
    try:
        assert await manager.ensure_trusted_identities({account_id: {user_id}}) == {
            "created_accounts": 0,
            "created_users": 0,
        }
        identity = await manager.resolve_identity(api_key)
        assert (identity.account_id, identity.user_id, identity.role) == (
            account_id,
            user_id,
            Role.USER,
        )
    finally:
        await manager.close()


async def test_legacy_key_format_is_rejected_during_authentication():
    agfs = InMemoryAGFS()
    agfs.write(
        "/local/_system/accounts.json",
        json.dumps({"accounts": {"acme": {"created_at": "existing"}}}).encode(),
    )
    agfs.write(
        "/local/acme/_system/users.json",
        json.dumps({"users": {"alice": {"key": "legacy-key", "role": "user"}}}).encode(),
    )
    manager = build_api_key_manager("root", SimpleNamespace(agfs=agfs))
    await manager.load()
    try:
        with pytest.raises(UnauthenticatedError):
            await manager.resolve_identity("legacy-key")
    finally:
        await manager.close()


async def test_file_provider_keeps_existing_registry_paths():
    fs = SimpleNamespace(agfs=InMemoryAGFS())
    manager = build_api_key_manager("root", fs)
    await manager.load()
    try:
        key = await manager.create_account("acme", "alice")
        await manager.register_user("acme", "bob")
        assert await manager.resolve_identity(key)
        paths = set(fs.agfs._files)
        assert "/local/_system/accounts.json" in paths
        assert "/local/acme/_system/users.json" in paths
        assert "/local/acme/_system/groups.json" in paths
        accounts = json.loads(fs.agfs.read("/local/_system/accounts.json"))
        assert "acme" in accounts["accounts"]
        users = json.loads(fs.agfs.read("/local/acme/_system/users.json"))
        assert users["users"]["alice"] == {"key": key, "role": "admin"}
        assert users["users"]["bob"]["role"] == "user"
        assert json.loads(fs.agfs.read("/local/acme/_system/groups.json")) == {"groups": {}}
    finally:
        await manager.close()


@pytest.mark.parametrize("use_outer_lease", [True, False], ids=["outer-tree", "own-exact"])
async def test_file_account_creation_reuses_optional_outer_lease(use_outer_lease):
    agfs = InMemoryAGFS()
    manager = build_api_key_manager("root", SimpleNamespace(agfs=agfs))
    await manager.load()
    acquired_paths = []
    released_leases = []
    store = manager._store
    original_acquire = store._async_agfs.pathlock_acquire_exact
    original_release = store._async_agfs.pathlock_release

    async def record_acquire(path, *args, **kwargs):
        acquired_paths.append(path)
        return await original_acquire(path, *args, **kwargs)

    async def record_release(lease):
        released_leases.append(lease)
        return await original_release(lease)

    store._async_agfs.pathlock_acquire_exact = record_acquire
    store._async_agfs.pathlock_release = record_release
    outer_lease = {"lease_ref": "account-tree"}
    try:
        await manager.create_account(
            "acme",
            "alice",
            lease_ref=outer_lease if use_outer_lease else None,
        )
    finally:
        await manager.close()

    assert acquired_paths[0] == "/local/_system/accounts.json"
    assert len(released_leases) == len(acquired_paths)
    if use_outer_lease:
        assert acquired_paths == ["/local/_system/accounts.json"]
    else:
        assert acquired_paths == [
            "/local/_system/accounts.json",
            "/local/acme/_system/users.json",
        ]


@pytest.mark.parametrize("issue_user_keys", [True, False], ids=["api-key", "trusted"])
@pytest.mark.parametrize("length", [64, 65])
async def test_file_account_creation_respects_path_component_limit(issue_user_keys, length):
    agfs = InMemoryAGFS()
    manager = build_api_key_manager(
        "root", SimpleNamespace(agfs=agfs), issue_user_keys=issue_user_keys
    )
    await manager.load()
    account_id = "a" * length
    admin_user_id = "admin"
    try:
        if length <= 64:
            key = await manager.create_account(account_id, admin_user_id)
            assert await manager.get_registered_user_role(account_id, admin_user_id) == Role.ADMIN
            if issue_user_keys:
                assert (await manager.resolve_identity(key)).account_id == account_id
            else:
                assert key is None
        else:
            before = dict(agfs._files)
            with pytest.raises(InvalidArgumentError, match="account_id.*64.*UTF-8 bytes"):
                await manager.create_account(account_id, admin_user_id)
            assert agfs._files == before
            assert await manager.get_account(account_id) is None
            assert await manager.get_user(account_id, admin_user_id) is None
    finally:
        await manager.close()


@pytest.mark.parametrize("issue_user_keys", [True, False], ids=["api-key", "trusted"])
@pytest.mark.parametrize("length", [64, 65])
async def test_file_account_creation_respects_admin_user_id_limit(
    issue_user_keys,
    length,
):
    agfs = InMemoryAGFS()
    manager = build_api_key_manager(
        "root", SimpleNamespace(agfs=agfs), issue_user_keys=issue_user_keys
    )
    await manager.load()
    account_id = "acme"
    admin_user_id = "u" * length
    try:
        if length <= 64:
            key = await manager.create_account(account_id, admin_user_id)
            assert await manager.get_registered_user_role(account_id, admin_user_id) == Role.ADMIN
            if issue_user_keys:
                assert (await manager.resolve_identity(key)).user_id == admin_user_id
        else:
            with pytest.raises(InvalidArgumentError, match="user_id.*64"):
                await manager.create_account(account_id, admin_user_id)
            assert await manager.get_account(account_id) is None
            assert await manager.get_user(account_id, admin_user_id) is None
    finally:
        await manager.close()


@pytest.mark.parametrize("issue_user_keys", [True, False], ids=["api-key", "trusted"])
@pytest.mark.parametrize("length", [64, 65])
async def test_file_user_creation_respects_user_id_limit(issue_user_keys, length):
    agfs = InMemoryAGFS()
    manager = build_api_key_manager(
        "root", SimpleNamespace(agfs=agfs), issue_user_keys=issue_user_keys
    )
    await manager.load()
    user_id = "u" * length
    try:
        await manager.create_account("acme", "alice")
        if length <= 64:
            key = await manager.register_user("acme", user_id)
            assert await manager.get_registered_user_role("acme", user_id) == Role.USER
            if issue_user_keys:
                assert (await manager.resolve_identity(key)).user_id == user_id
            else:
                assert key is None
        else:
            with pytest.raises(InvalidArgumentError, match="user_id.*64"):
                await manager.register_user("acme", user_id)
            assert await manager.get_user("acme", user_id) is None
    finally:
        await manager.close()


async def test_file_trusted_batch_rejects_oversized_account_before_any_write():
    agfs = InMemoryAGFS()
    manager = build_api_key_manager(
        "root",
        SimpleNamespace(agfs=agfs),
        issue_user_keys=False,
    )
    await manager.load()
    oversized_account_id = "a" * 65
    before = dict(agfs._files)
    try:
        with pytest.raises(InvalidArgumentError, match="account_id.*64.*UTF-8 bytes"):
            await manager.ensure_trusted_identities(
                {
                    "valid-account": {"alice"},
                    oversized_account_id: {"bob"},
                }
            )

        assert agfs._files == before
        assert await manager.get_account("valid-account") is None
        assert await manager.get_account(oversized_account_id) is None
    finally:
        await manager.close()


async def test_file_account_creation_is_atomic_when_credential_write_fails():
    class FailingAGFS(InMemoryAGFS):
        def write(self, path, content, ctx=None):
            if path == "/local/acme/_system/users.json":
                raise OSError("credential store unavailable")
            return super().write(path, content, ctx)

    store = FileStore(SimpleNamespace(agfs=FailingAGFS()))
    manager = APIKeyManager("root", store)
    await manager.load()

    with pytest.raises(OSError, match="credential store unavailable"):
        await manager.create_account("acme", "alice")
    assert await manager.get_account("acme") is None


async def test_file_user_creation_is_atomic_when_credential_write_fails():
    class FailingAGFS(InMemoryAGFS):
        fail_user_write = False

        def write(self, path, content, ctx=None):
            if self.fail_user_write and path == "/local/acme/_system/users.json":
                raise OSError("credential store unavailable")
            return super().write(path, content, ctx)

    agfs = FailingAGFS()
    store = FileStore(SimpleNamespace(agfs=agfs))
    manager = APIKeyManager("root", store)
    await manager.load()
    admin_key = await manager.create_account("acme", "alice")
    agfs.fail_user_write = True

    with pytest.raises(OSError, match="credential store unavailable"):
        await manager.register_user("acme", "bob")
    assert await manager.get_user("acme", "bob") is None
    assert (await manager.resolve_identity(admin_key)).user_id == "alice"


async def test_file_role_change_is_atomic_when_credential_write_fails():
    class FailingAGFS(InMemoryAGFS):
        fail_user_write = False

        def write(self, path, content, ctx=None):
            if self.fail_user_write and path == "/local/acme/_system/users.json":
                raise OSError("credential store unavailable")
            return super().write(path, content, ctx)

    agfs = FailingAGFS()
    store = FileStore(SimpleNamespace(agfs=agfs))
    manager = APIKeyManager("root", store)
    await manager.load()
    await manager.create_account("acme", "alice")
    await manager.register_user("acme", "bob")
    agfs.fail_user_write = True

    try:
        with pytest.raises(OSError, match="credential store unavailable"):
            await manager.set_role("acme", "bob", "admin")

        # The failed write must roll the in-memory role back too, so this
        # process does not authorize with a role that was never persisted.
        assert await manager.get_registered_user_role("acme", "bob") == Role.USER

        agfs.fail_user_write = False
        reopened = APIKeyManager("root", FileStore(SimpleNamespace(agfs=agfs)))
        await reopened.load()
        try:
            assert await reopened.get_registered_user_role("acme", "bob") == Role.USER
        finally:
            await reopened.close()
    finally:
        await manager.close()


async def test_distributed_authentication_state_is_shared_and_service_scoped(tmp_path):
    """Key rotation and group deletion refresh caches within the owning service."""
    raw_mysql = os.environ.get("OV_TEST_MYSQL")
    redis_url = os.environ.get("OV_TEST_REDIS")
    if not raw_mysql or not redis_url:
        pytest.skip("Set OV_TEST_MYSQL and OV_TEST_REDIS for the distributed credential contract")

    service_name = f"test-{uuid4().hex}"
    isolated_service_name = f"test-{uuid4().hex}"
    params = {
        "mysql": json.loads(raw_mysql),
        "cache": {"instance": "accountstore"},
    }
    cache_client = create_agfs_client(
        RagfsBindingConfig(
            agfs=AGFSConfig(path=str(tmp_path), backend="memory"),
            cache=CacheConfig(
                instances={
                    "default": {"provider": "redis", "params": {"endpoints": [redis_url]}},
                    "accountstore": {
                        "provider": "redis",
                        "params": {"endpoints": [redis_url]},
                    },
                }
            ),
            service_name=service_name,
            required_cache_instances={"Redis MySQL Account Store": "accountstore"},
        )
    )
    viking_fs = SimpleNamespace(agfs=cache_client)
    writer = build_api_key_manager(
        "root",
        viking_fs,
        service_name=service_name,
        account_store_provider="redis_mysql",
        account_store_params=params,
    )
    reader = build_api_key_manager(
        "root",
        viking_fs,
        service_name=service_name,
        account_store_provider="redis_mysql",
        account_store_params=params,
    )
    isolated = build_api_key_manager(
        "root",
        viking_fs,
        service_name=isolated_service_name,
        account_store_provider="redis_mysql",
        account_store_params=params,
    )
    mysql = writer._store._authority
    engine = create_async_engine(mysql._url, **mysql._engine_options)
    try:
        async with engine.begin() as connection:
            await connection.run_sync(Base.metadata.create_all)
        await writer.load()
        await reader.load()
        await isolated.load()

        old_key = await writer.create_account("acme", "alice")
        isolated_key = await isolated.create_account("acme", "alice")
        assert (await reader.resolve_identity(old_key)).role == Role.ADMIN
        assert (await isolated.resolve_identity(isolated_key)).role == Role.ADMIN
        with pytest.raises(UnauthenticatedError):
            await isolated.resolve_identity(old_key)
        with pytest.raises(UnauthenticatedError):
            await reader.resolve_identity(isolated_key)

        active_key = await writer.regenerate_key("acme", "alice")
        with pytest.raises(UnauthenticatedError):
            await reader.resolve_identity(old_key)
        await writer.register_user("acme", "bob")
        await writer.create_group("acme", "engineering")
        assert await reader.get_user_group_ids("acme", "alice") == ()
        assert await reader.get_user_group_ids("acme", "bob") == ()
        with pytest.raises(NotFoundError):
            await writer.add_group_members("acme", "engineering", ["alice", "missing", "bob"])
        assert await writer.get_group_members("acme", "engineering") == []
        await writer.add_group_members("acme", "engineering", ["alice", "bob", "bob"])
        assert await reader.get_user_group_ids("acme", "alice") == ("engineering",)
        assert await reader.get_user_group_ids("acme", "bob") == ("engineering",)

        assert (
            await writer.remove_group_members(
                "acme", "engineering", ["alice", "bob", "alice", "missing"]
            )
            is True
        )
        assert await reader.get_group_members("acme", "engineering") == []
        assert await reader.get_user_group_ids("acme", "alice") == ()
        assert await reader.get_user_group_ids("acme", "bob") == ()
        assert await writer.remove_group_members("acme", "engineering", ["alice", "bob"]) is False
        await writer.add_group_members("acme", "engineering", ["alice", "bob"])

        await writer.delete_group("acme", "engineering")

        assert await reader.get_groups("acme") == []
        assert await reader.get_user_group_ids("acme", "alice") == ()
        assert await reader.get_user_group_ids("acme", "bob") == ()
        assert (await reader.resolve_identity(active_key)).user_id == "alice"
        assert (await isolated.resolve_identity(isolated_key)).role == Role.ADMIN
        async with engine.connect() as connection:
            assert (
                await connection.scalar(
                    select(func.count())
                    .select_from(GroupMember)
                    .where(GroupMember.service_name == service_name)
                )
                == 0
            )
    finally:
        try:
            redis = pytest.importorskip("redis.asyncio")
            redis_client = redis.Redis.from_url(redis_url, decode_responses=True)
            try:
                account_tag = (
                    base64.urlsafe_b64encode(f"{service_name}\0acme".encode()).decode().rstrip("=")
                )
                keys = [
                    key
                    async for key in redis_client.scan_iter(
                        match=f"ov:account-cache:v2:{{{account_tag}}}:*"
                    )
                ]
                if keys:
                    await redis_client.delete(*keys)
            finally:
                await redis_client.aclose()
            async with engine.begin() as connection:
                await connection.execute(
                    delete(Account).where(
                        Account.service_name.in_([service_name, isolated_service_name])
                    )
                )
        finally:
            await isolated.close()
            await reader.close()
            await writer.close()
            await engine.dispose()


async def test_read_only_file_replica_refreshes_identities_without_writes(monkeypatch):
    fs = SimpleNamespace(agfs=InMemoryAGFS())
    writer = build_api_key_manager("root", fs)
    reader = build_api_key_manager("root", fs, account_store_params={"read_only": True})
    await writer.load()
    forbidden_write = AsyncMock(side_effect=AssertionError("read-only replica attempted a write"))
    for method in ("write", "ensure_parent_dirs", "pathlock_acquire_exact"):
        monkeypatch.setattr(reader._store._async_agfs, method, forbidden_write)
    await reader.load()
    try:
        key = await writer.create_account("acme", "alice")

        assert not await reader.has_user("acme", "alice")
        assert await reader.get_user_for_management("acme", "alice") == {
            "user_id": "alice",
            "role": Role.ADMIN,
        }
        assert await reader.has_user("acme", "alice")
        assert (await reader.resolve_identity(key)).role == Role.ADMIN
        rotated = await writer.regenerate_key("acme", "alice")
        await reader.get_user_for_management("acme", "alice")
        assert (await reader.resolve_identity(rotated)).user_id == "alice"
        with pytest.raises(UnauthenticatedError):
            await reader.resolve_identity(key)
        before = dict(fs.agfs._files)
        with pytest.raises(PermissionDeniedError, match="read-only"):
            await reader.register_user("acme", "bob")
        assert fs.agfs._files == before
        forbidden_write.assert_not_awaited()
    finally:
        await reader.close()
        await writer.close()


async def test_file_user_deletion_fence_survives_concurrent_role_update():
    class PausingAGFS(InMemoryAGFS):
        def __init__(self):
            super().__init__()
            self.pause_next_user_read = False
            self.user_read_started = threading.Event()
            self.allow_user_read = threading.Event()

        def read(self, path, ctx=None):
            if path == "/local/acme/_system/users.json" and self.pause_next_user_read:
                self.pause_next_user_read = False
                self.user_read_started.set()
                if not self.allow_user_read.wait(2):
                    raise TimeoutError("test did not release the role update")
            return super().read(path, ctx)

    agfs = PausingAGFS()
    store = FileStore(SimpleNamespace(agfs=agfs))
    await store.load()
    await store.create_account_with_api_key("acme", "alice", "alice-key")
    await store.create_user("acme", "bob", "user")

    agfs.pause_next_user_read = True
    set_role = asyncio.create_task(store.set_role("acme", "bob", "admin"))
    deleting = None
    try:
        assert await asyncio.to_thread(agfs.user_read_started.wait, 2)
        deleting = asyncio.create_task(
            store.begin_deletion(
                "acme", "bob", task_id="delete", owner_account_id="system", owner_user_id="system"
            )
        )
        await asyncio.sleep(0)
        agfs.allow_user_read.set()
        await asyncio.wait_for(set_role, 2)
        deletion, created = await asyncio.wait_for(deleting, 2)
        assert created
        assert deletion["task_id"] == "delete"
        assert (await store.get_deletion("acme", "bob"))["task_id"] == "delete"
    finally:
        agfs.allow_user_read.set()
        await asyncio.gather(
            set_role, *([deleting] if deleting is not None else []), return_exceptions=True
        )
        await store.close()


@pytest.mark.parametrize("first_operation", ["delete", "restore"])
async def test_file_restore_and_deletion_preserve_one_active_admin(monkeypatch, first_operation):
    fs = SimpleNamespace(agfs=InMemoryAGFS())
    first, peer = FileStore(fs), FileStore(fs)
    await first.load()
    await first.create_account_with_api_key("acme", "alice", "alice-key")
    await first.create_user_with_api_key("acme", "bob", "admin", "bob-key")
    await peer.load()
    entered, release = asyncio.Event(), asyncio.Event()
    acquire = first._async_agfs.pathlock_acquire_exact

    async def pause(path, *args, **kwargs):
        if path == "/local/acme/_system/users.json":
            entered.set()
            await release.wait()
        return await acquire(path, *args, **kwargs)

    monkeypatch.setattr(first._async_agfs, "pathlock_acquire_exact", pause)

    async def delete(store):
        return await store.begin_deletion(
            "acme", "alice", task_id="delete", owner_account_id="acme", owner_user_id="alice"
        )

    async def restore(store):
        await store.set_roles(
            "acme", [UserRoleChange(**record) for record in [{"user_id": "bob", "role": "user"}]]
        )

    operations = {"delete": delete, "restore": restore}
    task = asyncio.create_task(operations[first_operation](first))
    try:
        await asyncio.wait_for(entered.wait(), 5)
        await operations["restore" if first_operation == "delete" else "delete"](peer)
        release.set()
        with pytest.raises(FailedPreconditionError, match="last active account admin"):
            await asyncio.wait_for(task, 5)
        users = (await peer.export_account_state("acme"))["users"]
        assert sum(u["role"] == "admin" and not u["deleting"] for u in users.values()) == 1
        assert not fs.agfs._leases
    finally:
        release.set()
        await asyncio.gather(task, return_exceptions=True)
        await peer.close()
        await first.close()


@pytest.mark.parametrize("hashing", [False, True])
@pytest.mark.parametrize("deleted", [False, True])
async def test_file_rotation_writes_last_preserving_restored_state(monkeypatch, hashing, deleted):
    fs = SimpleNamespace(agfs=InMemoryAGFS())
    first, peer = (
        FileStore(fs, api_key_hashing_enabled=hashing),
        FileStore(fs, api_key_hashing_enabled=hashing),
    )
    await first.load()
    await first.create_account_with_api_key("acme", "alice", "alice-key")
    await first.create_user_with_api_key("acme", "bob", "user", "bob-old")
    await first.set_frozen_file("acme", "bob", "settings/locked.md", True)
    await first.set_role("acme", "bob", "admin")
    await peer.load()
    entered, release = asyncio.Event(), asyncio.Event()
    acquire = first._async_agfs.pathlock_acquire_exact

    async def pause(path, *args, **kwargs):
        if path == "/local/acme/_system/users.json":
            entered.set()
            await release.wait()
        return await acquire(path, *args, **kwargs)

    monkeypatch.setattr(first._async_agfs, "pathlock_acquire_exact", pause)
    task = asyncio.create_task(
        first.replace_active_user_api_key("acme", "bob", "bob-new", expected_api_key="bob-old")
    )
    try:
        await asyncio.wait_for(entered.wait(), 5)
        await peer.set_roles(
            "acme", [UserRoleChange(**record) for record in [{"user_id": "bob", "role": "user"}]]
        )
        if deleted:
            await peer.begin_deletion(
                "acme", "bob", task_id="delete", owner_account_id="acme", owner_user_id="alice"
            )
        release.set()
        if deleted:
            with pytest.raises(UnauthenticatedError):
                await asyncio.wait_for(task, 5)
        else:
            await asyncio.wait_for(task, 5)
        await peer._reload()
        users = (await peer.export_account_state("acme"))["users"]
        assert users["bob"]["role"] == "user"
        assert users["bob"]["deleting"] is deleted
        assert users["bob"]["frozen_files"] == ("viking://user/bob/settings/locked.md",)
        assert await peer.verify_api_key("bob-new") == (None if deleted else ("acme", "bob"))
        assert await peer.verify_api_key("bob-old") is None
        assert not fs.agfs._leases
    finally:
        release.set()
        await asyncio.gather(task, return_exceptions=True)
        await peer.close()
        await first.close()


async def test_file_verify_api_key_reuses_passed_argon2_check(monkeypatch):
    """A verified key skips repeated Argon2 runs until its stored hash changes."""
    fs = SimpleNamespace(agfs=InMemoryAGFS())
    store = FileStore(fs, api_key_hashing_enabled=True)
    await store.load()
    await store.create_account_with_api_key("acme", "alice", "alice-key")
    await store.create_user_with_api_key("acme", "bob", "user", "bob-key")

    verified: list[str] = []
    original_verify = PasswordHasher.verify

    def spy_verify(self, hash, password):
        verified.append(password)
        return original_verify(self, hash, password)

    monkeypatch.setattr(PasswordHasher, "verify", spy_verify)
    assert await store.verify_api_key("alice-key") == ("acme", "alice")
    assert await store.verify_api_key("alice-key") == ("acme", "alice")
    assert verified.count("alice-key") == 1
    assert await store.verify_api_key("bob-key") == ("acme", "bob")
    assert verified.count("bob-key") == 1
    assert await store.verify_api_key("wrong-key") is None

    await store.replace_active_user_api_key(
        "acme", "alice", "alice-new", expected_api_key="alice-key"
    )
    assert await store.verify_api_key("alice-old") is None
    assert await store.verify_api_key("alice-new") == ("acme", "alice")
    assert await store.verify_api_key("alice-new") == ("acme", "alice")
    assert verified.count("alice-new") == 1
    await store.close()


async def test_file_store_keeps_global_role_immutable():
    """GLOBAL is creation-only: it can be neither a role-change source nor target."""
    store = _file_store()
    await store.load()
    await store.create_account_with_api_key("acme", "alice", "alice-key")
    await store.create_user("acme", "agent", "global")

    with pytest.raises(InvalidArgumentError, match="GLOBAL identities cannot change roles"):
        await store.set_role("acme", "agent", "user")
    with pytest.raises(InvalidArgumentError, match="user or admin"):
        await store.set_role("acme", "alice", "global")


async def test_group_deletion_preserves_users_and_persists_membership_removal():
    fs = SimpleNamespace(agfs=InMemoryAGFS())
    manager = build_api_key_manager("root", fs)
    reloaded = build_api_key_manager("root", fs)
    await manager.load()
    try:
        alice_key = await manager.create_account("acme", "alice")
        bob_key = await manager.register_user("acme", "bob")
        await manager.create_group("acme", "engineering")
        await manager.create_group("acme", "reviewers")
        await manager.add_group_members("acme", "engineering", ["alice", "bob"])
        await manager.add_group_members("acme", "reviewers", ["bob"])
        assert await manager.get_user_group_ids("acme", "bob") == (
            "engineering",
            "reviewers",
        )

        await manager.delete_group("acme", "engineering")
        await reloaded.load()

        for reader in (manager, reloaded):
            assert await reader.get_groups("acme") == [{"group_id": "reviewers", "member_count": 1}]
            assert await reader.get_user_group_ids("acme", "alice") == ()
            assert await reader.get_user_group_ids("acme", "bob") == ("reviewers",)
            assert (await reader.resolve_identity(alice_key)).user_id == "alice"
            assert (await reader.resolve_identity(bob_key)).user_id == "bob"
            with pytest.raises(NotFoundError, match="Group not found"):
                await reader.get_group_members("acme", "engineering")

        with pytest.raises(NotFoundError, match="Group not found"):
            await manager.delete_group("acme", "engineering")

        carol = {"user_id": "carol", "role": "user"}
        with pytest.raises(AlreadyExistsError):
            await manager._create_user_identities(
                "acme", [UserCreate(**record) for record in [carol, {**carol, "user_id": "alice"}]]
            )
        assert await manager.get_user("acme", "carol") is None
        await manager._create_user_identities("acme", [UserCreate(**record) for record in [carol]])
        assert await manager.get_user_key_fingerprint("acme", "carol") is None
        rotated_bob = await reloaded.regenerate_key("acme", "bob")
        await manager.set_roles(
            "acme", [UserRoleChange(**record) for record in [{"user_id": "bob", "role": "admin"}]]
        )
        assert (await manager.resolve_identity(rotated_bob)).role == Role.ADMIN
        with pytest.raises(UnauthenticatedError):
            await manager.resolve_identity(bob_key)
        demote = [{**carol, "user_id": "alice"}, {**carol, "user_id": "bob"}]
        with pytest.raises(FailedPreconditionError, match="last active account admin"):
            await manager.set_roles("acme", [UserRoleChange(**record) for record in demote])
        await manager.create_groups(
            "acme", [GroupCreate(**record) for record in [{"group_id": "restored"}]]
        )
        await manager.add_group_members("acme", "restored", ["carol"])
        assert await manager.get_user_group_ids("acme", "carol") == ("restored",)
        await manager.remove_group_members("acme", "restored", ["carol"])
        assert await manager.get_user_group_ids("acme", "carol") == ()
        with pytest.raises(PermissionDeniedError):
            await manager.set_frozen_file("acme", "alice", "settings/locked.md", True)
        await manager.set_frozen_file("acme", "carol", "settings/locked.md", True)
        assert await manager.get_frozen_files("acme", "carol") == (
            "viking://user/carol/settings/locked.md",
        )
    finally:
        await reloaded.close()
        await manager.close()


async def test_file_batch_group_removal_is_atomic_and_persists_indexes(monkeypatch):
    fs = SimpleNamespace(agfs=InMemoryAGFS())
    manager = build_api_key_manager("root", cast(VikingFS, fs))
    reloaded = build_api_key_manager("root", cast(VikingFS, fs))
    await manager.load()
    try:
        await manager.create_account("acme", "alice")
        await manager.register_user("acme", "bob")
        for group in ("engineering", "reviewers"):
            await manager.create_group("acme", group)
            await manager.add_group_members("acme", group, ["alice", "bob"])
        await manager.begin_deletion(
            "acme", "bob", task_id="delete-bob", owner_account_id="acme", owner_user_id="alice"
        )
        store = manager._store
        assert isinstance(store, FileStore)
        write = AsyncMock(wraps=store._write_groups_json, side_effect=OSError("store unavailable"))
        monkeypatch.setattr(store, "_write_groups_json", write)
        before = dict(fs.agfs._files)
        with pytest.raises(OSError, match="store unavailable"):
            await manager.remove_group_members("acme", "engineering", ["alice", "bob"])
        assert fs.agfs._files == before
        assert await manager.get_group_members("acme", "engineering") == ["alice", "bob"]
        for user_id in ("alice", "bob"):
            assert await manager.get_user_group_ids("acme", user_id) == ("engineering", "reviewers")

        write.reset_mock(side_effect=True)
        assert (
            await manager.remove_group_members(
                "acme", "engineering", ["bob", "alice", "missing", "bob"]
            )
            is True
        )
        assert await manager.remove_group_members("acme", "engineering", ["alice", "bob"]) is False
        write.assert_awaited_once()
        await reloaded.load()
        for reader in (manager, reloaded):
            assert await reader.get_group_members("acme", "engineering") == []
            assert await reader.get_group_members("acme", "reviewers") == ["alice", "bob"]
            for user_id in ("alice", "bob"):
                assert await reader.get_user_group_ids("acme", user_id) == ("reviewers",)
    finally:
        await reloaded.close()
        await manager.close()


async def test_file_concurrent_batch_group_removals_preserve_all_updates(monkeypatch):
    store = _file_store()
    peer = FileStore(SimpleNamespace(agfs=store._viking_fs.agfs))
    await store.load()
    try:
        await store.create_account_with_api_key("acme", "alice", "alice-key")
        for user_id in ("bob", "carol"):
            await store.create_user("acme", user_id, "user")
        await store.create_group("acme", "engineering")
        await store.add_group_members("acme", "engineering", ["alice", "bob", "carol"])
        await peer.load()
        write = store._write_groups_json

        async def yielding_write(*args, **kwargs):
            await asyncio.sleep(0)
            await write(*args, **kwargs)

        monkeypatch.setattr(store, "_write_groups_json", yielding_write)
        assert await asyncio.gather(
            store.remove_group_members("acme", "engineering", ["alice"]),
            peer.remove_group_members("acme", "engineering", ["bob", "missing"]),
        ) == [True, True]
        await store.load()
        assert await store.get_group_members("acme", "engineering") == ["carol"]
        assert await store.get_user_group_ids("acme", "alice") == ()
        assert await store.get_user_group_ids("acme", "bob") == ()
    finally:
        await peer.close()
        await store.close()
