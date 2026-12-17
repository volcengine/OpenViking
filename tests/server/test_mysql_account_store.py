# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Shared SQL account contracts for MySQL and local SQLite.

Set OV_TEST_MYSQL to connection JSON for an isolated, pre-provisioned database.
OV_TEST_MYSQL_ACCOUNT_RUNTIME optionally selects a DML-only runtime account.
SQLite uses a temporary workspace and needs no external database.
"""

import asyncio
import base64
import hashlib
import json
import os
import sqlite3
import threading
from uuid import uuid4

import pytest
from argon2 import PasswordHasher
from sqlalchemy import event, text

from openviking.server.account_stores.credential_codec import legacy_credential_lookup
from openviking.server.account_stores.models import GroupCreate, UserCreate, UserRoleChange
from openviking.server.account_stores.sql_schema import Account, Credential
from openviking.server.account_stores.sqlite import SQLiteAccountStore
from openviking.server.identity import RequestContext, Role
from openviking.server.store_assembly import build_api_key_manager
from openviking.storage.ovpack.accounts import AccountRestore, capture_account_snapshot
from openviking_cli.exceptions import (
    AlreadyExistsError,
    FailedPreconditionError,
    NotFoundError,
    PermissionDeniedError,
    UnauthenticatedError,
)
from openviking_cli.session.user_id import UserIdentifier


async def install_legacy_credential(manager, account_id, user_id, key):
    material = PasswordHasher(time_cost=1, memory_cost=1024, parallelism=2).hash(key)
    store = manager._store

    async def install():
        async with store._transaction() as session:
            credential = await session.scalar(
                text(
                    "SELECT credential_id FROM ov_accounts_credentials "
                    "WHERE service_name=:service_name AND lookup_digest=:digest AND revoked=0"
                ),
                {
                    "service_name": store._service_name,
                    "digest": store._credential_codec.lookup_digest(key),
                },
            )
            record = await session.get(Credential, credential)
            record.material = material
            record.lookup_digest = legacy_credential_lookup(account_id, user_id)

    await store._sql_runtime.run(install)
    return material


@pytest.fixture
def mysql_params(account_store_provider):
    if account_store_provider == "sqlite":
        return {}
    raw = os.environ.get("OV_TEST_MYSQL")
    if not raw:
        pytest.skip("Set OV_TEST_MYSQL for real MySQL account-store regressions")
    pytest.importorskip("aiomysql")
    return json.loads(raw)


@pytest.fixture(params=["mysql", "sqlite"])
def account_store_provider(request):
    return request.param


@pytest.fixture
async def mysql_accounts(mysql_params, account_store_provider, tmp_path):
    runtime_params = (
        mysql_params
        if account_store_provider == "sqlite"
        else json.loads(os.environ.get("OV_TEST_MYSQL_ACCOUNT_RUNTIME", json.dumps(mysql_params)))
    )
    service = "test-" + uuid4().hex
    managers = []

    async def make(*, mode="hash", service_name=service):
        manager = build_api_key_manager(
            "root",
            None,
            service_name=service_name,
            workspace=tmp_path,
            account_store_provider=account_store_provider,
            account_store_params={
                **runtime_params,
                "credential_storage": mode,
                **(
                    {"credential_encryption_key": base64.b64encode(b"x" * 32).decode()}
                    if mode == "encrypted"
                    else {}
                ),
                "maxsize": 2,
            },
        )
        managers.append(manager)
        await manager.load()
        if account_store_provider == "sqlite":
            assert manager._store._url.database == str(tmp_path / "_system" / "accounts.db")
            assert (tmp_path / "_system" / "accounts.db").is_file()
        return manager

    try:
        yield make
    finally:
        for manager in reversed(managers):
            await manager.close()
        if account_store_provider == "mysql":
            pymysql = pytest.importorskip("pymysql")
            with pymysql.connect(**mysql_params, autocommit=True) as connection:
                with connection.cursor() as cursor:
                    for name in {manager._store._service_name for manager in managers}:
                        cursor.execute("DELETE FROM ov_accounts WHERE service_name=%s", (name,))


async def account_rows(manager, statement):
    async def read():
        async with manager._store._session_factory() as session:
            return (
                await session.execute(
                    text(statement), {"service_name": manager._store._service_name}
                )
            ).all()

    return await manager._store._sql_runtime.run(read)


async def test_mysql_preprovisioned_low_privilege_startup_and_reload(
    mysql_accounts, mysql_params, account_store_provider
):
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
    if raw_runtime and account_store_provider == "mysql":
        import pymysql

        with pymysql.connect(**json.loads(raw_runtime), autocommit=True) as connection:
            with connection.cursor() as cursor:
                with pytest.raises(pymysql.err.OperationalError) as denied:
                    cursor.execute("CREATE TABLE forbidden_test_table (id BIGINT)")
                assert denied.value.args[0] == 1142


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
    materials = await account_rows(
        writer, "SELECT material FROM ov_accounts_credentials WHERE service_name=:service_name"
    )
    assert len(materials) == 2
    prefix = "sha256:v1:" if mode == "hash" else "aesgcm:v1:"
    assert all(material.startswith(prefix) for (material,) in materials)
    assert all(key not in material and admin_key not in material for (material,) in materials)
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
    rows = await account_rows(
        manager,
        "SELECT revoked, revoked_at, active_user_pk FROM ov_accounts_credentials "
        "WHERE service_name=:service_name",
    )
    assert len(rows) == 11 and sum(revoked for revoked, _, _ in rows) == 10
    assert all(at is not None and active is None for revoked, at, active in rows if revoked)


@pytest.mark.parametrize("account_store_provider", ["sqlite"], indirect=True)
@pytest.mark.parametrize("change", ["rotate", "revoke", "user-delete", "account-delete"])
async def test_sqlite_legacy_argon2_authentication_and_lifetime(mysql_accounts, change):
    manager = await mysql_accounts()
    await manager.create_account("acme", "admin")
    key = await manager.register_user("acme", "alice")
    material = await install_legacy_credential(manager, "acme", "alice", key)
    await manager.create_group("acme", "team")
    await manager.add_group_members("acme", "team", ["alice"])
    peer = await mysql_accounts()
    other = await mysql_accounts(service_name="other-" + uuid4().hex)
    store = peer._store
    wrong = key[:-1] + ("A" if key[-1] != "A" else "B")
    assert await store.verify_api_key(key) == ("acme", "alice")
    assert (await peer.resolve_identity(key)).group_ids == ("team",)
    assert await store.verify_api_key(wrong) is None
    assert await store.get_auth_snapshot(wrong) is None
    assert await store.verify_api_key(key, account_id_hint="other") is None
    assert await store.get_auth_snapshot(key, user_id_hint="admin") is None
    assert await other._store.verify_api_key(key) is None
    assert await other._store.get_auth_snapshot(key) is None
    fingerprint = hashlib.sha256(material.encode()).hexdigest()
    assert await peer.get_user_key_fingerprint("acme", "alice") == fingerprint
    with pytest.raises(UnauthenticatedError):
        await manager.regenerate_key("acme", "alice", expected_api_key=wrong)
    await peer.close()
    await peer.load()
    assert await peer.get_user_key_fingerprint("acme", "alice") == fingerprint
    assert (await peer.resolve_identity(key)).user_id == "alice"

    owner = {"owner_account_id": "acme", "owner_user_id": "admin"}
    if change == "rotate":
        new_key = await manager.regenerate_key("acme", "alice", expected_api_key=key)
        assert (await peer.resolve_identity(new_key)).user_id == "alice"
        assert await peer.get_user_key_fingerprint("acme", "alice") != fingerprint
        with pytest.raises(UnauthenticatedError):
            await manager.regenerate_key("acme", "alice", expected_api_key=key)
    elif change == "revoke":
        await manager._store.revoke_active_api_keys("acme", "alice")
    else:
        user_id = "alice" if change == "user-delete" else None
        await manager.begin_deletion("acme", user_id, task_id="delete", **owner)
        assert await store.verify_api_key(key) is None
        assert await manager.finish_deletion("acme", user_id, "delete")
        if user_id is None:
            await manager.create_account("acme", "admin")
        await manager.register_user("acme", "alice")
    assert await store.verify_api_key(key) is None
    with pytest.raises(UnauthenticatedError):
        await peer.resolve_identity(key)


@pytest.mark.parametrize("account_store_provider", ["sqlite"], indirect=True)
@pytest.mark.parametrize("correct_key", [False, True])
async def test_sqlite_argon2_cancellation_keeps_verification_bounded(
    mysql_accounts, monkeypatch, correct_key
):
    from openviking.concurrency import AsyncSemaphore
    from openviking.server.account_stores import sqlite

    manager = await mysql_accounts()
    key = await manager.create_account("acme", "admin")
    await install_legacy_credential(manager, "acme", "admin", key)
    started, release, queried_twice = threading.Event(), threading.Event(), threading.Event()
    calls, queries = [], []
    verify = PasswordHasher.verify

    def blocked_verify(self, material, candidate):
        calls.append(candidate)
        started.set()
        if not release.wait(10):
            raise TimeoutError("Legacy verification was not released")
        return verify(self, material, candidate)

    def query_finished(conn, cursor, statement, parameters, context, executemany):
        if statement.startswith("SELECT ov_accounts_credentials.material"):
            queries.append(statement)
            if len(queries) == 2:
                queried_twice.set()

    monkeypatch.setattr(sqlite, "_LEGACY_ARGON2_SLOTS", AsyncSemaphore(1))
    monkeypatch.setattr(PasswordHasher, "verify", blocked_verify)
    engine = manager._store._engine.sync_engine
    event.listen(engine, "after_cursor_execute", query_finished)
    candidate = key if correct_key else key[:-1] + ("A" if key[-1] != "A" else "B")
    first = asyncio.create_task(manager._store.verify_api_key(candidate))
    second = None
    try:
        assert await asyncio.to_thread(started.wait, 5)
        first.cancel()
        second = asyncio.create_task(manager._store.verify_api_key(key))
        assert await asyncio.to_thread(queried_twice.wait, 5)
        assert len(calls) == 1
        assert (await asyncio.wait_for(manager.get_account("acme"), 2))["user_count"] == 1
    finally:
        release.set()
        with pytest.raises(asyncio.CancelledError):
            await first
        if second is not None:
            assert await second == ("acme", "admin")
        event.remove(engine, "after_cursor_execute", query_finished)
    await manager.close()
    await manager.load()
    assert await manager._store.verify_api_key(key) == ("acme", "admin")


async def test_mysql_account_deletion_fences_and_cascade(mysql_accounts):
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
    ctx = RequestContext(user=UserIdentifier("acme", "admin"), role=Role.ROOT)
    snapshot = await capture_account_snapshot(manager, ctx)
    for user in snapshot["users"]:
        user["role"] = "user" if user["role"] == "admin" else "admin"
    await AccountRestore(manager, ctx, snapshot).restore()
    assert (await manager.list_users_page("acme"))["manager_count"] == 1
    assert manager._store._engine.pool.checkedout() == 0


async def test_mysql_deletion_fences_cas_and_foreign_key_cascades(mysql_accounts, mysql_params):
    manager = await mysql_accounts()
    await manager.create_account("acme", "admin")
    key = await manager.register_user("acme", "alice")
    await manager.create_group("acme", "team")
    await manager.add_group_members("acme", "team", ["alice"])
    primary_keys = (
        ("ov_accounts", "account_pk"),
        ("ov_accounts_users", "user_pk"),
        ("ov_accounts_groups", "group_pk"),
    )
    previous_maxima = [
        (
            await account_rows(
                manager, f"SELECT MAX({pk}) FROM {table} WHERE service_name=:service_name"
            )
        )[0][0]
        for table, pk in primary_keys
    ]
    owner = {"owner_account_id": "acme", "owner_user_id": "admin"}
    with pytest.raises(FailedPreconditionError):
        await manager.begin_deletion("acme", "admin", task_id="last-admin", **owner)
    await manager.begin_deletion("acme", "alice", task_id="task1", **owner)
    with pytest.raises(FailedPreconditionError):
        await manager.add_group_members("acme", "team", ["alice"])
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
    with pytest.raises(FailedPreconditionError):
        await manager._create_user_identities(
            "acme", [UserCreate(**record) for record in [{"user_id": "bob", "role": "user"}]]
        )
    assert await manager.finish_deletion("acme", None, "account-task")
    for name in (
        "ov_accounts_users",
        "ov_accounts_groups",
        "ov_accounts_credentials",
        "ov_accounts_group_members",
    ):
        rows = await account_rows(
            manager, f"SELECT count(*) FROM {name} WHERE service_name=:service_name"
        )
        assert rows[0][0] == 0
    await manager.create_account("acme", "admin")
    await manager.create_group("acme", "team")
    for (table, pk), previous in zip(primary_keys, previous_maxima, strict=True):
        current = await account_rows(
            manager, f"SELECT MAX({pk}) FROM {table} WHERE service_name=:service_name"
        )
        assert current[0][0] > previous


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
    bob = {"user_id": "bob", "role": "user"}
    with pytest.raises(AlreadyExistsError) as conflict:
        await manager._create_user_identities(
            "acme", [UserCreate(**record) for record in [bob, {**bob, "user_id": "admin"}]]
        )
    assert conflict.value.message == "User already exists: admin"
    assert conflict.value.details == {"resource": "admin", "type": "user"}
    assert await manager.get_user("acme", "bob") is None
    with pytest.raises(AlreadyExistsError) as conflict:
        await manager.create_groups("acme", [GroupCreate("new"), GroupCreate("team")])
    assert conflict.value.message == "Group already exists: team"
    assert conflict.value.details == {"resource": "team", "type": "group"}
    assert "new" not in {group["group_id"] for group in await manager.get_groups("acme")}
    await manager._create_user_identities("acme", [UserCreate(**record) for record in [bob]])
    assert await manager.get_user_key_fingerprint("acme", "bob") is None
    swap = [{**bob, "user_id": "admin"}, {"user_id": "alice", "role": "admin"}]
    with pytest.raises(FailedPreconditionError, match="last active account admin"):
        await manager.set_roles("acme", [UserRoleChange(**record) for record in [swap[0]]])
    await manager.set_roles("acme", [UserRoleChange(**record) for record in swap])
    assert (await manager.get_user("acme", "alice"))["role"] == "admin"
    with pytest.raises(NotFoundError):
        await manager.add_group_members("acme", "team", ["bob", "missing"])
    await manager.add_group_members("acme", "team", ["bob"])
    await manager.remove_group_members("acme", "team", ["bob"])
    with pytest.raises(PermissionDeniedError, match="USER target"):
        await manager.set_frozen_file("acme", "alice", "settings/locked.md", True)
    await manager.set_frozen_file("acme", "bob", "settings/locked.md", True)
    assert await manager.get_frozen_files("acme", "bob") == (
        "viking://user/bob/settings/locked.md",
    )


async def test_mysql_concurrent_trusted_identity_bootstrap(mysql_accounts):
    manager, peer = await mysql_accounts(), await mysql_accounts()
    results = await asyncio.gather(
        manager.ensure_trusted_identities({"trusted": {"alice", "bob"}}),
        peer.ensure_trusted_identities({"trusted": {"alice", "bob"}}),
    )
    assert sum(result["created_accounts"] for result in results) == 1
    assert sum(result["created_users"] for result in results) == 2
    assert (await manager.list_users_page("trusted"))["account_total"] == 2


async def test_mysql_cancelled_transaction_rolls_back_before_pool_reuse(
    mysql_accounts, account_store_provider
):
    manager = await mysql_accounts()
    store = manager._store
    started = threading.Event()

    async def write():
        async with store._transaction() as session:
            session.add(Account(service_name=store._service_name, account_id="cancelled"))
            await session.flush()
            started.set()
            if account_store_provider == "sqlite":
                await asyncio.sleep(30)
            else:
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
    await manager._create_user_identities("Acme", [UserCreate("no-key", "user")])
    key = await manager.register_user("Acme", "tail")
    page = await manager.list_users_page("Acme", limit=1, page=4)
    assert page["users"] == [{"user_id": "no-key", "role": "user"}]
    page = await manager.list_users_page("Acme", limit=1, page=5)
    assert page["users"] == [{"user_id": "tail", "role": "user", "key_prefix": key[:8]}]
    assert (page["total"], page["account_total"], page["key_count"]) == (5, 5, 4)


@pytest.mark.parametrize("account_store_provider", ["sqlite"], indirect=True)
async def test_sqlite_user_listing_stays_within_bind_limit(mysql_accounts, monkeypatch):
    bind_limit = 64

    class LimitedConnection(sqlite3.Connection):
        def __init__(self, *args, **kwargs):
            super().__init__(*args, **kwargs)
            if hasattr(self, "setlimit"):
                self.setlimit(sqlite3.SQLITE_LIMIT_VARIABLE_NUMBER, bind_limit)

    connection_options = SQLiteAccountStore._connection_options

    def limited_options(values):
        url, options = connection_options(values)
        options["connect_args"]["factory"] = LimitedConnection
        return url, options

    monkeypatch.setattr(SQLiteAccountStore, "_connection_options", staticmethod(limited_options))
    manager = await mysql_accounts()
    await manager.create_account("acme", "admin")
    await manager._create_user_identities("acme", [UserCreate("no-key", "user")])
    for index in range(bind_limit - 1):
        await manager.register_user("acme", f"user{index:02}")
    parameter_counts = []

    def count_parameters(conn, cursor, statement, parameters, context, executemany):
        if statement.startswith("SELECT ov_accounts_credentials."):
            parameter_counts.append(len(parameters))

    engine = manager._store._engine.sync_engine
    event.listen(engine, "before_cursor_execute", count_parameters)
    try:
        page = await manager.list_users_page("acme", limit=None)
        assert (len(page["users"]), page["total"], page["key_count"]) == (65, 65, 64)
        assert page["users"][1] == {"user_id": "no-key", "role": "user"}
        page = await manager.list_users_page("acme", limit=1, page=3)
        assert page["users"][0]["user_id"] == "user00"
        assert "key_prefix" in page["users"][0]
        assert parameter_counts and max(parameter_counts) <= bind_limit
    finally:
        event.remove(engine, "before_cursor_execute", count_parameters)


def test_mysql_account_runtime_across_caller_event_loops(
    mysql_params, account_store_provider, tmp_path
):
    store = build_api_key_manager(
        "root",
        None,
        service_name="test-" + uuid4().hex,
        workspace=tmp_path,
        account_store_provider=account_store_provider,
        account_store_params=mysql_params,
    )._store
    try:
        asyncio.run(store.load())
        asyncio.run(store.create_account("acme", "admin"))
        assert asyncio.run(store.get_account("acme"))["user_count"] == 1
        asyncio.run(store.close())
        asyncio.run(store.load())
        assert asyncio.run(store.get_account("acme"))["user_count"] == 1
    finally:
        asyncio.run(store.close())
        if account_store_provider == "mysql":
            import pymysql

            with pymysql.connect(**mysql_params, autocommit=True) as connection:
                with connection.cursor() as cursor:
                    cursor.execute(
                        "DELETE FROM ov_accounts WHERE service_name=%s", (store._service_name,)
                    )


@pytest.mark.parametrize("account_store_provider", ["mysql"], indirect=True)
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
