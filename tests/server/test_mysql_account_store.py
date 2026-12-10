# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Real MySQL regression contracts for both account-store implementations.

Set OV_TEST_MYSQL to connection JSON for an isolated, pre-provisioned database.
OV_TEST_MYSQL_ACCOUNT_RUNTIME optionally selects a DML-only runtime account.
"""

import asyncio
import base64
import json
import os
import threading
from unittest.mock import AsyncMock
from uuid import uuid4

import pytest
from sqlalchemy import text

from openviking.server.account_stores.mysql import MySQLAccountStore
from openviking.server.account_stores.mysql_schema import Account
from openviking.server.identity import RequestContext, Role
from openviking.server.store_assembly import build_api_key_manager
from openviking.storage.ovpack.accounts import AccountRestore
from openviking_cli.exceptions import (
    AlreadyExistsError,
    FailedPreconditionError,
    InvalidArgumentError,
    NotFoundError,
    PermissionDeniedError,
    UnauthenticatedError,
)
from openviking_cli.session.user_id import UserIdentifier


@pytest.fixture
def mysql_params():
    raw = os.environ.get("OV_TEST_MYSQL")
    if not raw:
        pytest.skip("Set OV_TEST_MYSQL for real MySQL account-store regressions")
    pytest.importorskip("aiomysql")
    return json.loads(raw)


@pytest.fixture
async def mysql_accounts(mysql_params):
    runtime_params = json.loads(
        os.environ.get("OV_TEST_MYSQL_ACCOUNT_RUNTIME", json.dumps(mysql_params))
    )
    service = "test-" + uuid4().hex
    managers = []

    async def make(*, mode="hash", service_name=service):
        manager = build_api_key_manager(
            "root",
            None,
            service_name=service_name,
            account_store_provider="mysql",
            account_store_params={
                **runtime_params,
                "credential_storage": mode,
                "credential_encryption_key": base64.b64encode(b"x" * 32).decode(),
                "maxsize": 2,
            },
        )
        managers.append(manager)
        await manager.load()
        return manager

    try:
        yield make
    finally:
        for manager in reversed(managers):
            await manager.close()
        pymysql = pytest.importorskip("pymysql")
        with pymysql.connect(**mysql_params, autocommit=True) as connection:
            with connection.cursor() as cursor:
                for name in {manager._store._service_name for manager in managers}:
                    cursor.execute("DELETE FROM ov_accounts WHERE service_name=%s", (name,))


async def test_mysql_restore_guard_excludes_peer_and_allows_batch_transactions(mysql_accounts):
    first, peer = await mysql_accounts(), await mysql_accounts()
    async with first.account_restore_guard("default"):
        with pytest.raises(FailedPreconditionError, match="Another account restore"):
            async with peer.account_restore_guard("default"):
                pytest.fail("peer entered an active restore")
        await first.restore_batch(
            "default", "create_user", [{"user_id": "restored", "role": "user"}]
        )
        async with peer.account_restore_guard("other"):
            pass
    with pytest.raises(RuntimeError):
        async with peer.account_restore_guard("default"):
            raise RuntimeError("restore interrupted")
    async with first.account_restore_guard("default"):
        assert "restored" in (await first.export_account_state("default"))["users"]


async def test_mysql_preprovisioned_low_privilege_startup_and_reload(mysql_accounts, mysql_params):
    manager = await mysql_accounts()
    accounts = await manager.list_accounts()
    assert [account["account_id"] for account in accounts] == ["default"]
    assert accounts[0]["user_count"] == 0
    key = await manager.create_account("acme", "admin")
    await manager.close()
    await asyncio.gather(manager.load(), manager.load())
    assert [account["account_id"] for account in await manager.list_accounts()] == [
        "default",
        "acme",
    ]
    peer = await mysql_accounts()
    assert (await peer.resolve_identity(key)).user_id == "admin"
    assert (await manager.get_account("acme"))["user_count"] == 1
    raw_runtime = os.environ.get("OV_TEST_MYSQL_ACCOUNT_RUNTIME")
    if raw_runtime:
        import pymysql

        with pymysql.connect(**json.loads(raw_runtime), autocommit=True) as connection:
            with connection.cursor() as cursor:
                with pytest.raises(pymysql.err.OperationalError) as denied:
                    cursor.execute("CREATE TABLE forbidden_test_table (id BIGINT)")
                assert denied.value.args[0] == 1142


async def test_mysql_restore_batches_atomic_bounds_keys_and_last_admin(mysql_accounts):
    writer = await mysql_accounts()
    key = await writer.create_account("acme", "admin")
    with pytest.raises(AlreadyExistsError):
        await writer.restore_batch(
            "acme",
            "create_user",
            [
                {"user_id": "rolled-back", "role": "user"},
                {"user_id": "admin", "role": "user"},
            ],
        )
    assert await writer.get_user("acme", "rolled-back") is None
    users = [{"user_id": f"u{i:03}", "role": "user"} for i in range(100)]
    with pytest.raises(InvalidArgumentError, match="at most 100"):
        await writer.restore_batch("acme", "create_user", users + [users[0]])
    await writer.restore_batch("acme", "create_user", users)
    assert await writer.get_user_key_fingerprint("acme", "u000") is None
    assert (await writer.resolve_identity(key)).user_id == "admin"

    await writer.set_role("acme", "u000", "admin")
    with pytest.raises(FailedPreconditionError, match="last active account admin"):
        await writer.restore_batch(
            "acme",
            "set_role",
            [
                {"user_id": "admin", "role": "user"},
                {"user_id": "u000", "role": "user"},
            ],
        )
    assert (await writer.get_user("acme", "admin"))["role"] == "admin"
    assert (await writer.get_user("acme", "u000"))["role"] == "admin"
    await writer.restore_batch(
        "acme",
        "set_role",
        [
            {"user_id": "admin", "role": "user"},
            {"user_id": "u000", "role": "user"},
            {"user_id": "u001", "role": "admin"},
        ],
    )
    assert (await writer.get_user("acme", "admin"))["role"] == "user"
    assert (await writer.get_user("acme", "u001"))["role"] == "admin"

    await writer.restore_batch(
        "acme", "create_group", [{"group_id": "large"}, {"group_id": "empty"}]
    )
    members = [{"group_id": "large", "user_id": user["user_id"]} for user in users]
    with pytest.raises(NotFoundError):
        await writer.restore_batch(
            "acme",
            "add_member",
            [
                members[0],
                {"group_id": "large", "user_id": "missing"},
            ],
        )
    assert await writer.get_group_members("acme", "large") == []
    await writer.restore_batch("acme", "add_member", members)
    await writer.restore_batch("acme", "add_member", members)
    assert await writer.get_group_members("acme", "large") == [u["user_id"] for u in users]
    await writer.restore_batch(
        "acme",
        "remove_member",
        [
            members[0],
            {"group_id": "large", "user_id": "missing"},
        ],
    )
    assert await writer.get_group_members("acme", "large") == [u["user_id"] for u in users[1:]]
    assert await writer.get_group_members("acme", "empty") == []

    with pytest.raises(PermissionDeniedError, match="USER target"):
        await writer.restore_batch(
            "acme",
            "set_frozen_file",
            [
                {"user_id": "u002", "path": "settings/locked.md", "frozen": True},
                {"user_id": "u001", "path": "settings/locked.md", "frozen": True},
            ],
        )
    assert await writer.get_frozen_files("acme", "u002") == ()
    await writer.restore_batch(
        "acme",
        "set_frozen_file",
        [
            {"user_id": "u002", "path": "settings/locked.md", "frozen": True},
            {"user_id": "u002", "path": "settings/other.md", "frozen": True},
        ],
    )
    assert await writer.get_frozen_files("acme", "u002") == (
        "viking://user/u002/settings/locked.md",
        "viking://user/u002/settings/other.md",
    )


@pytest.mark.parametrize("replacement", ["create", "promote", "mixed"])
async def test_mysql_restore_replaces_sole_admin_across_batches(mysql_accounts, replacement):
    manager = await mysql_accounts()
    await manager.create_account("acme", "a-admin")
    users = [{"user_id": f"z{i:03}", "role": "admin", "frozen_files": []} for i in range(101)]
    existing = users if replacement == "promote" else users[-1:] if replacement == "mixed" else []
    for offset in range(0, len(existing), 100):
        await manager.restore_batch(
            "acme",
            "create_user",
            [{"user_id": u["user_id"], "role": "user"} for u in existing[offset : offset + 100]],
        )
    snapshot = {
        "version": 1,
        "account_id": "source",
        "groups": [],
        "users": [
            {"user_id": "a-admin", "role": "user", "frozen_files": []},
            *users,
        ],
    }
    ctx = RequestContext(user=UserIdentifier("acme", "a-admin"), role=Role.ROOT)
    await AccountRestore(manager, ctx, snapshot).restore_identities()
    states = (await manager.export_account_state("acme"))["users"]
    assert states["a-admin"]["role"] == "user"
    assert all(states[u["user_id"]]["role"] == "admin" for u in users)
    # A snapshot without any replacement must still fail the last-admin guard.
    for user in snapshot["users"]:
        user["role"] = "user"
    before_write = AsyncMock()
    batches = AsyncMock(wraps=manager.restore_batch)
    manager.restore_batch = batches
    with pytest.raises(FailedPreconditionError, match="last active account admin"):
        await AccountRestore(manager, ctx, snapshot, before_write=before_write).restore_identities()
    before_write.assert_not_awaited()
    batches.assert_not_awaited()
    assert (await manager.export_account_state("acme"))["users"] == states


async def test_mysql_restore_batch_rechecks_deletion_and_tenant_scope(mysql_accounts, mysql_params):
    writer = await mysql_accounts()
    await writer.create_account("acme", "admin")
    await writer.create_account("other", "foreign")
    await writer.create_group("acme", "team")
    peer = await mysql_accounts(service_name=f"foreign-{uuid4().hex}")
    await peer.create_account("acme", "foreign")
    with pytest.raises(NotFoundError):
        await writer.restore_batch(
            "acme", "add_member", [{"group_id": "team", "user_id": "foreign"}]
        )
    # Previously provisioned rows may use the schema's longer identifier limit.
    long_id = "trusted-" + "x" * 80
    pymysql = pytest.importorskip("pymysql")
    with pymysql.connect(**mysql_params, autocommit=True) as db, db.cursor() as cursor:
        cursor.execute(
            "INSERT INTO ov_accounts_users(service_name, account_pk, user_id, role) "
            "SELECT service_name, account_pk, %s, 'user' FROM ov_accounts "
            "WHERE service_name=%s AND account_id='acme'",
            (long_id, writer._store._service_name),
        )
    await writer.restore_batch("acme", "set_role", [{"user_id": long_id, "role": "admin"}])
    member = [{"group_id": "team", "user_id": long_id}]
    await writer.restore_batch("acme", "add_member", member)
    assert await writer.get_group_members("acme", "team") == [long_id]
    await writer.restore_batch("acme", "remove_member", member)
    await writer._store.create_user("acme", "pending", "user")
    await writer._store.begin_deletion(
        "acme", "pending", task_id="pending", owner_account_id="acme", owner_user_id="admin"
    )
    with pytest.raises(FailedPreconditionError):
        await writer.restore_batch(
            "acme", "add_member", [{"group_id": "team", "user_id": "pending"}]
        )
    assert await writer.get_group_members("acme", "team") == []
    await writer._store.begin_deletion(
        "acme", None, task_id="pending-account", owner_account_id="acme", owner_user_id="admin"
    )
    with pytest.raises(FailedPreconditionError):
        await writer.restore_batch("acme", "create_user", [{"user_id": "new", "role": "user"}])
    assert await writer.get_user("acme", "new") is None


@pytest.mark.parametrize("mode", ["hash", "encrypted"])
async def test_mysql_credentials_groups_conditional_rotation_and_service_isolation(
    mysql_accounts, mysql_params, mode
):
    writer = await mysql_accounts(mode=mode)
    peer = await mysql_accounts(mode=mode)
    other = await mysql_accounts(mode=mode, service_name="other-" + uuid4().hex)
    admin_key = await writer.create_account("acme", "admin")
    key = await writer.register_user("acme", "alice")
    assert await peer._store.get_auth_snapshot(
        key, account_id_hint="acme", user_id_hint="alice"
    ) == {
        "account_id": "acme",
        "user_id": "alice",
        "role": "user",
        "group_ids": (),
    }
    await other.create_account("acme", "admin")
    with pytest.raises(UnauthenticatedError):
        await other.resolve_identity(key)
    await writer.create_group("acme", "team")
    await writer.add_group_members("acme", "team", ["alice", "alice"])
    await writer.add_group_members("acme", "team", ["alice"])
    assert await peer.get_group_members("acme", "team") == ["alice"]
    assert (await peer.resolve_identity(key)).group_ids == ("team",)
    await writer.set_role("acme", "alice", "admin")
    assert (await peer.resolve_identity(key)).role == "admin"
    for hints in (
        {},
        {"account_id_hint": "acme"},
        {"user_id_hint": "alice"},
        {"account_id_hint": "acme", "user_id_hint": "alice"},
    ):
        snapshot = await peer._store.get_auth_snapshot(key, **hints)
        assert snapshot["user_id"] == "alice"
        assert snapshot["group_ids"] == ("team",)
        assert await other._store.get_auth_snapshot(key, **hints) is None
        assert await peer._store.get_auth_snapshot("unknown-key", **hints) is None
    for hints in (
        {"account_id_hint": "missing"},
        {"user_id_hint": "missing"},
        {"account_id_hint": "acme", "user_id_hint": "missing"},
        {"account_id_hint": "missing", "user_id_hint": "alice"},
    ):
        assert await peer._store.get_auth_snapshot(key, **hints) is None
    page = await peer.list_users_page("acme", name_filter="ali*", limit=1)
    assert (page["total"], page["account_total"], page["manager_count"], page["key_count"]) == (
        1,
        2,
        2,
        2,
    )
    if mode == "encrypted":
        assert page["users"][0]["api_key"] == key
    else:
        assert "api_key" not in page["users"][0]
    import pymysql

    with pymysql.connect(**mysql_params, autocommit=True) as connection:
        with connection.cursor() as cursor:
            cursor.execute(
                "SELECT material FROM ov_accounts_credentials WHERE service_name=%s",
                (writer._store._service_name,),
            )
            materials = cursor.fetchall()
            assert len(materials) == 2
            assert all(
                key not in material and admin_key not in material for (material,) in materials
            )
    new_key = await writer.regenerate_key("acme", "alice", expected_api_key=key)
    with pytest.raises(UnauthenticatedError):
        await peer.resolve_identity(key)
    with pytest.raises(UnauthenticatedError):
        await writer.regenerate_key("acme", "alice", expected_api_key=key)
    assert (await peer.resolve_identity(new_key)).user_id == "alice"
    await writer.remove_group_members("acme", "team", ["alice"])
    await writer.delete_group("acme", "team")
    assert (await peer.resolve_identity(new_key)).group_ids == ()
    await writer._store.revoke_active_api_keys("acme", "alice")
    with pytest.raises(UnauthenticatedError):
        await peer.resolve_identity(new_key)


async def test_mysql_credential_history_and_revocation_timestamps(mysql_accounts, mysql_params):
    manager = await mysql_accounts()
    first_key = await manager.create_account("acme", "admin")
    for _ in range(12):
        key = await manager.regenerate_key("acme", "admin")
    with pytest.raises(UnauthenticatedError):
        await manager.resolve_identity(first_key)
    assert (await manager.resolve_identity(key)).user_id == "admin"
    import pymysql

    with pymysql.connect(**mysql_params, autocommit=True) as connection:
        with connection.cursor() as cursor:
            cursor.execute(
                "SELECT revoked, revoked_at, active_user_pk FROM ov_accounts_credentials "
                "WHERE service_name=%s",
                (manager._store._service_name,),
            )
            rows = cursor.fetchall()
    assert len(rows) == 11 and sum(revoked for revoked, _, _ in rows) == 10
    assert all(at is not None and active is None for revoked, at, active in rows if revoked)


async def test_mysql_concurrent_role_changes_preserve_last_admin(mysql_accounts):
    manager = await mysql_accounts()
    peer = await mysql_accounts()
    await manager.create_account("acme", "admin")
    await manager.register_user("acme", "alice", role="admin")
    results = await asyncio.gather(
        manager.set_role("acme", "admin", "user"),
        peer.set_role("acme", "alice", "user"),
        return_exceptions=True,
    )
    assert sum(isinstance(result, FailedPreconditionError) for result in results) == 1
    assert (await manager.list_users_page("acme"))["manager_count"] == 1


async def test_mysql_deletion_fences_cas_and_foreign_key_cascades(mysql_accounts, mysql_params):
    manager = await mysql_accounts()
    await manager.create_account("acme", "admin")
    key = await manager.register_user("acme", "alice")
    await manager.create_group("acme", "team")
    await manager.add_group_members("acme", "team", ["alice"])
    owner = {"owner_account_id": "acme", "owner_user_id": "admin"}
    with pytest.raises(FailedPreconditionError):
        await manager.begin_deletion("acme", "admin", task_id="last-admin", **owner)
    await manager.begin_deletion("acme", "alice", task_id="task1", **owner)
    with pytest.raises(UnauthenticatedError):
        await manager.resolve_identity(key)
    await manager.replace_deletion_task(
        "acme", "alice", expected_task_id="task1", task_id="task2", **owner
    )
    assert not await manager.finish_deletion("acme", "alice", "task1")
    assert await manager.finish_deletion("acme", "alice", "task2")
    assert await manager.get_group_members("acme", "team") == []
    await manager.begin_deletion("acme", None, task_id="account-task", **owner)
    with pytest.raises(FailedPreconditionError):
        await manager.register_user("acme", "bob")
    assert await manager.finish_deletion("acme", None, "account-task")
    import pymysql

    with pymysql.connect(**mysql_params, autocommit=True) as connection:
        with connection.cursor() as cursor:
            for name in (
                "ov_accounts_users",
                "ov_accounts_groups",
                "ov_accounts_credentials",
                "ov_accounts_group_members",
            ):
                cursor.execute(
                    f"SELECT count(*) FROM {name} WHERE service_name=%s",
                    (manager._store._service_name,),
                )
                assert cursor.fetchone()[0] == 0


async def test_mysql_duplicate_writes_and_group_batches_roll_back(mysql_accounts):
    manager = await mysql_accounts()
    await manager.create_account("acme", "admin")
    await manager.register_user("acme", "alice")
    with pytest.raises(AlreadyExistsError):
        await manager.create_account("acme", "other")
    assert await manager.get_user("acme", "other") is None
    await manager.create_group("acme", "team")
    with pytest.raises(NotFoundError):
        await manager.add_group_members("acme", "team", ["alice", "missing"])
    assert await manager.get_group_members("acme", "team") == []
    assert (await manager.get_account("acme"))["user_count"] == 2


async def test_mysql_concurrent_trusted_identity_bootstrap(mysql_accounts):
    manager, peer = await mysql_accounts(), await mysql_accounts()
    results = await asyncio.gather(
        manager.ensure_trusted_identities({"trusted": {"alice", "bob"}}),
        peer.ensure_trusted_identities({"trusted": {"alice", "bob"}}),
    )
    assert sum(result["created_accounts"] for result in results) == 1
    assert sum(result["created_users"] for result in results) == 2
    assert (await manager.list_users_page("trusted"))["account_total"] == 2


async def test_mysql_cancelled_transaction_rolls_back_before_pool_reuse(mysql_accounts):
    manager = await mysql_accounts()
    store = manager._store
    started = threading.Event()

    async def write():
        async with store._transaction() as session:
            session.add(Account(service_name=store._service_name, account_id="cancelled"))
            await session.flush()
            started.set()
            await session.execute(text("SELECT SLEEP(30)"))

    task = asyncio.create_task(store._sql_runtime.run(write))
    assert await asyncio.to_thread(started.wait, 5)
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task
    assert await store.get_account("cancelled") is None
    await manager.create_account("survived", "admin")
    assert await store.get_account("survived") is not None


async def test_mysql_case_sensitive_identifier_lookup_and_pagination(mysql_accounts):
    manager = await mysql_accounts()
    await manager.create_account("Acme", "admin")
    await manager.create_account("acme", "admin")
    await manager.register_user("Acme", "Alice")
    await manager.register_user("Acme", "alice")
    page = await manager.list_users_page("Acme", name_filter="A*", limit=1)
    assert page["total"] == 1 and page["users"][0]["user_id"] == "Alice"
    assert (await manager.get_account("Acme"))["user_count"] == 3
    assert (await manager.get_account("acme"))["user_count"] == 1
    assert (await manager.get_account("Acme"))["created_at"].endswith("+00:00")


def test_mysql_account_runtime_across_caller_event_loops(mysql_params):
    store = MySQLAccountStore(service_name="test-" + uuid4().hex, params=mysql_params)
    try:
        asyncio.run(store.load())
        asyncio.run(store.create_account("acme", "admin"))
        assert asyncio.run(store.get_account("acme"))["user_count"] == 1
        asyncio.run(store.close())
        asyncio.run(store.load())
        assert asyncio.run(store.get_account("acme"))["user_count"] == 1
    finally:
        asyncio.run(store.close())
        import pymysql

        with pymysql.connect(**mysql_params, autocommit=True) as connection:
            with connection.cursor() as cursor:
                cursor.execute(
                    "DELETE FROM ov_accounts WHERE service_name=%s", (store._service_name,)
                )


async def test_mysql_frozen_files_use_independent_user_rows(mysql_accounts, monkeypatch):
    from openviking_cli.exceptions import InvalidArgumentError

    manager = await mysql_accounts()
    await manager.create_account("frozen-users", "admin")
    for user_id in ("alice", "bob"):
        await manager.register_user("frozen-users", user_id)
        for i in range(10):
            await manager.set_frozen_file("frozen-users", user_id, f"resources/{i}.md", True)
        with pytest.raises(InvalidArgumentError):
            await manager.set_frozen_file("frozen-users", user_id, "resources/overflow.md", True)
        assert len(await manager.get_frozen_files("frozen-users", user_id)) == 10
    assert set(await manager.list_frozen_files("frozen-users")) == {"alice", "bob"}

    entered, release = threading.Event(), threading.Event()
    store = manager._store
    original_lock = store._lock_user

    async def hold_alice(session, account, user_id):
        user = await original_lock(session, account, user_id)
        if user_id == "alice":
            entered.set()
            if not await asyncio.to_thread(release.wait, 10):
                raise TimeoutError("Alice row lock was not released")
        return user

    monkeypatch.setattr(store, "_lock_user", hold_alice)
    alice = asyncio.create_task(
        manager.set_frozen_file("frozen-users", "alice", "resources/0.md", True)
    )
    try:
        assert await asyncio.to_thread(entered.wait, 5)
        assert (
            len(
                await asyncio.wait_for(
                    manager.set_frozen_file("frozen-users", "bob", "resources/0.md", True), 5
                )
            )
            == 10
        )
        assert not alice.done()
    finally:
        release.set()
        await alice
