# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""SQL account maintenance paging, concurrency admission, and Redis cache bypass."""

import asyncio
import copy
import json
from contextlib import asynccontextmanager
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from sqlalchemy import create_engine
from sqlalchemy.orm import Session

from openviking.server.account_stores.file import FileStore
from openviking.server.account_stores.mysql import MySQLAccountStore
from openviking.server.account_stores.postgres import PostgresAccountStore
from openviking.server.account_stores.redis_mysql import RedisMySQLAccountStore
from openviking_cli.exceptions import (
    FailedPreconditionError,
    InvalidArgumentError,
    PermissionDeniedError,
)
from tests.server.account_store_fakes import InMemoryAGFS


async def run_inline(load):
    return await load()


class ReadSession:
    def __init__(self, engine, queries):
        self.session = Session(engine)
        self.queries = queries

    async def __aenter__(self):
        return self

    async def __aexit__(self, *args):
        self.session.close()

    async def execute(self, statement, parameters=None):
        self.queries.append(statement)
        return self.session.execute(statement, parameters)

    async def scalar(self, statement):
        self.queries.append(statement)
        return self.session.scalar(statement)

    async def scalars(self, statement):
        self.queries.append(statement)
        return self.session.scalars(statement)

    @asynccontextmanager
    async def begin(self):
        with self.session.begin():
            yield


@pytest.fixture
def authority():
    engine = create_engine("sqlite://")
    with engine.begin() as connection:
        connection.exec_driver_sql(
            """CREATE TABLE ov_accounts (
                account_pk INTEGER PRIMARY KEY, service_name TEXT, account_id TEXT,
                created_at DATETIME, deletion_task_id TEXT,
                deletion_owner_account_id TEXT, deletion_owner_user_id TEXT)"""
        )
        connection.exec_driver_sql(
            """CREATE TABLE ov_accounts_users (
                user_pk INTEGER PRIMARY KEY, service_name TEXT, account_pk INTEGER,
                user_id TEXT, role TEXT, frozen_files TEXT, deletion_task_id TEXT,
                created_at DATETIME, deletion_owner_account_id TEXT,
                deletion_owner_user_id TEXT, UNIQUE(service_name, account_pk, user_id))"""
        )
        connection.exec_driver_sql(
            """CREATE TABLE ov_accounts_groups (
                group_pk INTEGER PRIMARY KEY, service_name TEXT, account_pk INTEGER,
                group_id TEXT)"""
        )
        connection.exec_driver_sql(
            """CREATE TABLE ov_accounts_group_members (
                service_name TEXT, account_pk INTEGER, group_pk INTEGER, user_pk INTEGER)"""
        )
        connection.exec_driver_sql(
            """INSERT INTO ov_accounts VALUES
                (1, 'service-a', 'acme', '2026-01-01', NULL, NULL, NULL),
                (2, 'service-b', 'acme', '2026-01-01', NULL, NULL, NULL),
                (3, 'service-a', 'other', '2026-01-01', NULL, NULL, NULL)"""
        )
        connection.exec_driver_sql(
            """INSERT INTO ov_accounts_users (
                user_pk, service_name, account_pk, user_id, role, frozen_files, deletion_task_id
            ) VALUES
                (1, 'service-a', 1, 'alice', 'user',
                 '["viking://user/alice/settings/locked.md"]', NULL),
                (2, 'service-a', 1, 'pending', 'admin', NULL, 'delete'),
                (3, 'service-b', 2, 'foreign', 'global', NULL, NULL),
                (4, 'service-a', 3, 'other-user', 'user', NULL, NULL)"""
        )
        connection.exec_driver_sql(
            """INSERT INTO ov_accounts_groups VALUES
                (1, 'service-a', 1, 'team'), (2, 'service-a', 1, 'empty'),
                (3, 'service-b', 2, 'foreign'), (4, 'service-a', 3, 'other')"""
        )
        connection.exec_driver_sql(
            """INSERT INTO ov_accounts_group_members VALUES
                ('service-a', 1, 1, 1), ('service-b', 2, 3, 3), ('service-a', 3, 4, 4)"""
        )
    store = object.__new__(MySQLAccountStore)
    store._service_name = "service-a"
    store._maintenance_batch_size = 3
    store._maintenance_concurrency = 1
    store._maintenance_semaphore = None
    store._sql_runtime = SimpleNamespace(run=run_inline)
    queries = []
    store._sessions = lambda: ReadSession(engine, queries)
    try:
        yield SimpleNamespace(store=store, engine=engine, queries=queries)
    finally:
        engine.dispose()


@pytest.mark.asyncio
@pytest.mark.parametrize("backend", ["file", "sql"])
@pytest.mark.parametrize("operation", ["create_group", "add_member", "remove_member"])
@pytest.mark.parametrize("length", [255, 256])
async def test_restore_group_identifier_length_matches_backends(
    authority, backend, operation, length
):
    if backend == "file":
        store = FileStore(SimpleNamespace(agfs=InMemoryAGFS()))
        await store.load()
        await store.create_account_with_api_key("acme", "alice", "alice-key")
    else:
        store = authority.store
        with authority.engine.begin() as connection:
            connection.exec_driver_sql(
                "ALTER TABLE ov_accounts_groups ADD COLUMN created_at DATETIME"
            )
    record = {"group_id": "g" * length}
    if operation != "create_group":
        record["user_id"] = "alice"
    try:
        if length == 256:
            before = await store.export_account_state("acme")
            with pytest.raises(InvalidArgumentError, match="group_id must not exceed 255"):
                await store.restore_batch("acme", operation, [record])
            assert await store.export_account_state("acme") == before
        else:
            if operation != "create_group":
                await store.restore_batch(
                    "acme", "create_group", [{"group_id": record["group_id"]}]
                )
            if operation == "remove_member":
                await store.restore_batch("acme", "add_member", [record])
            await store.restore_batch("acme", operation, [record])
            groups = (await store.export_account_state("acme"))["groups"]
            assert groups[record["group_id"]] == (["alice"] if operation == "add_member" else [])
    finally:
        if backend == "file":
            await store.close()


@pytest.mark.asyncio
async def test_user_states_keyset_pagination_and_boolean_normalization(authority, monkeypatch):
    execute = ReadSession.execute

    async def integer_booleans(session, statement):
        result = await execute(session, statement)
        if "frozen_files" not in statement.selected_columns.keys():
            return result
        rows = [
            (user_id, role, frozen_files, int(deleting))
            for user_id, role, frozen_files, deleting in result.all()
        ]
        return SimpleNamespace(all=lambda: rows)

    monkeypatch.setattr(ReadSession, "execute", integer_booleans)
    export = await authority.store.export_account_state("acme")
    states = export["users"]
    assert states == {
        "alice": {
            "role": "user",
            "frozen_files": ("viking://user/alice/settings/locked.md",),
            "deleting": False,
        },
        "pending": {"role": "admin", "frozen_files": (), "deleting": True},
    }
    assert all(type(state["deleting"]) is bool for state in states.values())
    assert await authority.store.export_account_state("missing") is None

    with authority.engine.begin() as connection:
        for index in range(4):
            connection.exec_driver_sql(
                "INSERT INTO ov_accounts_users "
                "(user_pk, service_name, account_pk, user_id, role, frozen_files, deletion_task_id) "
                "VALUES (?, 'service-a', 1, ?, 'user', NULL, NULL)",
                (index + 10, f"user-{index}"),
            )
    authority.queries.clear()
    export = await authority.store.export_account_state("acme")
    states = export["users"]
    assert set(states) == {"alice", "pending", "user-0", "user-1", "user-2", "user-3"}
    # Exact multiple (6 users, batch 3): 1 account lookup + 2 full pages + 1 empty terminator.
    assert len(authority.queries) == 6
    for query in authority.queries[1:]:
        assert query._limit_clause.value == 3
        assert query._offset_clause is None
        assert "credential" not in str(query).lower()
    assert "ov_accounts_users.user_id >" in str(authority.queries[2])
    monkeypatch.undo()
    with pytest.raises(InvalidArgumentError, match="at most 100"):
        await authority.store.restore_batch(
            "acme", "create_user", [{"user_id": f"x{i}", "role": "user"} for i in range(101)]
        )
    alice_user = {"user_id": "alice", "role": "user"}
    await authority.store.restore_batch("acme", "set_role", [{"user_id": "alice", "role": "admin"}])
    with pytest.raises(FailedPreconditionError, match="last active account admin"):
        await authority.store.restore_batch("acme", "set_role", [alice_user])
    await authority.store.restore_batch(
        "acme", "set_role", [alice_user, {"user_id": "user-0", "role": "admin"}]
    )
    users = (await authority.store.export_account_state("acme"))["users"]
    assert (users["alice"]["role"], users["user-0"]["role"]) == ("user", "admin")


@pytest.mark.asyncio
@pytest.mark.parametrize("batch_size", [2, 3])
async def test_group_memberships_keyset_pagination_and_empty_groups(authority, batch_size):
    authority.store._maintenance_batch_size = batch_size
    with authority.engine.begin() as connection:
        connection.exec_driver_sql(
            """INSERT INTO ov_accounts_users (
                user_pk, service_name, account_pk, user_id, role, frozen_files, deletion_task_id
            ) VALUES
                (10, 'service-a', 1, 'zulu', 'user', NULL, NULL),
                (11, 'service-a', 1, 'aaron', 'user', NULL, NULL)"""
        )
        connection.exec_driver_sql(
            """INSERT INTO ov_accounts_groups VALUES
                (10, 'service-a', 1, 'after'), (11, 'service-a', 1, 'zzz')"""
        )
        connection.exec_driver_sql(
            """INSERT INTO ov_accounts_group_members VALUES
                ('service-a', 1, 1, 2), ('service-a', 1, 1, 10), ('service-a', 1, 1, 11),
                ('service-a', 1, 10, 1), ('service-a', 1, 10, 11), ('service-a', 1, 11, 2)"""
        )
    assert (await authority.store.export_account_state("acme"))["groups"] == {
        "after": ["aaron", "alice"],
        "empty": [],
        "team": ["aaron", "alice", "pending", "zulu"],
        "zzz": ["pending"],
    }
    assert (
        len(authority.queries)
        == 1 + 4 // batch_size + 1 + 4 // batch_size + 1 + 7 // batch_size + 1
    )
    for query in authority.queries[1:]:
        assert query._limit_clause.value == batch_size
        assert query._offset_clause is None
        assert "credential" not in str(query).lower()
    assert await authority.store.export_account_state("missing") is None


@pytest.mark.asyncio
async def test_redis_export_bypasses_cache_and_deleting_skips_scans(authority):
    reader = object.__new__(RedisMySQLAccountStore)
    reader._mysql = authority.store
    reader._closing = False
    reader._mysql_tasks = set()
    reader._redis_runtime = SimpleNamespace(run=run_inline)
    reader._read_through = AsyncMock(side_effect=AssertionError("Redis cache read"))
    reader._cache_runtime = SimpleNamespace(
        execute_script=AsyncMock(side_effect=AssertionError("Redis script"))
    )
    assert (await reader.export_account_state("acme"))["status"] == "active"
    account_queries = [
        q
        for q in authority.queries
        if "ov_accounts_users" not in str(q)
        and "ov_accounts_groups" not in str(q)
        and "ov_accounts_group_members" not in str(q)
    ]
    assert len(account_queries) == 1
    for query in authority.queries:
        assert "count(" not in str(query).lower() and "for update" not in str(query).lower()
    with authority.engine.begin() as connection:
        connection.exec_driver_sql(
            "UPDATE ov_accounts_users SET role='admin', deletion_task_id='peer-delete' WHERE service_name='service-a' AND user_id='alice'"
        )
        connection.exec_driver_sql(
            "INSERT INTO ov_accounts_group_members VALUES ('service-a', 1, 2, 2)"
        )
    export = await reader.export_account_state("acme")
    assert export["users"]["alice"]["role"] == "admin"
    assert export["users"]["alice"]["deleting"] is True
    assert export["groups"] == {"empty": ["pending"], "team": ["alice"]}
    with authority.engine.begin() as connection:
        # Invalid user metadata must never be decoded for a deleting account.
        connection.exec_driver_sql(
            "UPDATE ov_accounts SET deletion_task_id='peer' WHERE account_pk=1"
        )
        connection.exec_driver_sql(
            "UPDATE ov_accounts_users SET frozen_files='broken' WHERE account_pk=1"
        )
    for account_id, expected in [
        ("acme", {"status": "deleting", "users": {}, "groups": {}}),
        ("missing", None),
    ]:
        authority.queries.clear()
        assert await reader.export_account_state(account_id) == expected
        assert len(authority.queries) == 1
    reader._read_through.assert_not_awaited()
    reader._cache_runtime.execute_script.assert_not_awaited()
    reader._mysql = SimpleNamespace(restore_batch=AsyncMock())
    reader._bump_generation = AsyncMock()
    await reader.restore_batch("acme", "create_user", [])
    with pytest.raises(InvalidArgumentError):
        await reader.restore_batch("acme", "create_user", [{"user_id": "../bad", "role": "user"}])
    reader._mysql.restore_batch.assert_not_awaited()
    frozen = [{"user_id": "alice", "path": "settings/locked.md", "frozen": True}]
    await reader.restore_batch("acme", "set_frozen_file", frozen)
    reader._bump_generation.assert_not_awaited()
    await reader.restore_batch("acme", "create_user", [{"user_id": "bob", "role": "user"}])
    reader._mysql.restore_batch.side_effect = RuntimeError("failed")
    with pytest.raises(RuntimeError):
        await reader.restore_batch("acme", "create_user", [{"user_id": "bob", "role": "user"}])
    assert reader._bump_generation.await_count == 2


@pytest.mark.asyncio
async def test_sql_restore_frozen_metadata_for_promoted_user_preserves_normal_guard(authority):
    with authority.engine.begin() as connection:
        connection.exec_driver_sql(
            "UPDATE ov_accounts_users SET role='admin' WHERE user_id='alice'"
        )
    store = authority.store
    record = {"user_id": "alice", "path": "settings/second.md", "frozen": True}
    with pytest.raises(PermissionDeniedError, match="USER target"):
        await store.restore_batch("acme", "set_frozen_file", [record])
    await store.restore_batch("acme", "restore_frozen_file", [record])
    user = (await store.export_account_state("acme"))["users"]["alice"]
    assert user["role"] == "admin"
    assert user["frozen_files"] == (
        "viking://user/alice/settings/locked.md",
        "viking://user/alice/settings/second.md",
    )


@pytest.mark.asyncio
@pytest.mark.parametrize("store_type", [MySQLAccountStore, PostgresAccountStore])
@pytest.mark.parametrize("cancel", [False, True])
async def test_sql_restore_guard_excludes_peer_and_releases_after_interruption(store_type, cancel):
    locks, queries = {}, []
    postgres = store_type is PostgresAccountStore

    class LockSession:
        @asynccontextmanager
        async def begin(self):
            try:
                yield
            finally:
                if postgres:
                    for key, owner in list(locks.items()):
                        if owner is self:
                            del locks[key]

        async def __aenter__(self):
            return self

        async def __aexit__(self, *args):
            pass

        async def scalar(self, statement, parameters):
            sql, key = str(statement), parameters["key"]
            queries.append(sql)
            if "RELEASE_LOCK" in sql:
                if locks.get(key) is self:
                    del locks[key]
                    return 1
                return 0
            assert sql == (
                "SELECT pg_try_advisory_xact_lock(:key)" if postgres else "SELECT GET_LOCK(:key, 0)"
            )
            if key in locks:
                return False
            locks[key] = self
            return True

    def store():
        instance = object.__new__(store_type)
        instance._service_name = "service-a"
        instance._sql_runtime = SimpleNamespace(run=run_inline)
        instance._restore_lock_sessions = LockSession
        instance._sessions = lambda: pytest.fail("Restore guard borrowed a business connection")
        return instance

    first, peer = store(), store()
    entered = asyncio.Event()

    async def interrupted_restore():
        async with first.account_restore_guard("acme"):
            entered.set()
            await asyncio.Event().wait()

    task = asyncio.create_task(interrupted_restore())
    try:
        await asyncio.wait_for(entered.wait(), 5)
        with pytest.raises(FailedPreconditionError, match="Another account restore"):
            async with peer.account_restore_guard("acme"):
                pytest.fail("peer must not enter while the target is locked")
        async with peer.account_restore_guard("other"):
            pass
    finally:
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
    assert not locks
    async with peer.account_restore_guard("acme"):
        if cancel:
            raise_error = asyncio.CancelledError
        else:
            raise_error = RuntimeError
        with pytest.raises(raise_error):
            async with first.account_restore_guard("other"):
                raise raise_error()
    assert not locks
    assert bool(any("RELEASE_LOCK" in query for query in queries)) is not postgres


@pytest.mark.asyncio
async def test_mysql_failed_lock_release_discards_connection():
    store = object.__new__(MySQLAccountStore)
    store._service_name = "service-a"
    store._sql_runtime = SimpleNamespace(run=run_inline)
    session = SimpleNamespace(
        scalar=AsyncMock(side_effect=[1, RuntimeError("lock release failed")]),
        invalidate=AsyncMock(),
    )

    @asynccontextmanager
    async def transaction():
        yield

    session.begin = transaction

    @asynccontextmanager
    async def lock_session():
        yield session

    store._restore_lock_sessions = lock_session
    with pytest.raises(RuntimeError, match="lock release failed"):
        async with store.account_restore_guard("acme"):
            pass
    session.invalidate.assert_awaited_once()


@pytest.mark.asyncio
async def test_redis_uses_mysql_restore_guard_and_bypasses_frozen_cache_invalidation():
    writer = object.__new__(RedisMySQLAccountStore)
    entered = []

    @asynccontextmanager
    async def guard(account):
        entered.append(account)
        yield

    writer._mysql = SimpleNamespace(account_restore_guard=guard, restore_batch=AsyncMock())
    writer._mutate_account = AsyncMock()
    record = {"user_id": "alice", "path": "settings/locked.md", "frozen": True}
    async with writer.account_restore_guard("acme"):
        await writer.restore_batch("acme", "restore_frozen_file", [record])
    assert entered == ["acme"]
    writer._mysql.restore_batch.assert_awaited_once_with("acme", "restore_frozen_file", [record])
    writer._mutate_account.assert_not_awaited()


@pytest.mark.asyncio
async def test_maintenance_concurrency_limit_release_and_nonblocking_regular_reads(
    authority, monkeypatch
):
    entered, release = asyncio.Event(), asyncio.Event()
    active = peak = 0
    original_enter = ReadSession.__aenter__
    original_exit = ReadSession.__aexit__
    fail_first = True

    async def enter(session):
        nonlocal active, peak
        active += 1
        peak = max(peak, active)
        return await original_enter(session)

    async def exit(session, *args):
        nonlocal active
        try:
            await original_exit(session, *args)
        finally:
            active -= 1

    original_execute = ReadSession.execute

    async def execute(session, statement):
        nonlocal fail_first
        if fail_first and "user_id" in statement.selected_columns.keys():
            fail_first = False
            entered.set()
            await release.wait()
            raise RuntimeError("query failed")
        return await original_execute(session, statement)

    monkeypatch.setattr(ReadSession, "__aenter__", enter)
    monkeypatch.setattr(ReadSession, "__aexit__", exit)
    monkeypatch.setattr(ReadSession, "execute", execute)

    running = asyncio.create_task(authority.store.export_account_state("acme"))
    await asyncio.wait_for(entered.wait(), 2)
    # Regular account reads do not wait on the maintenance scan limiter.
    account = await asyncio.wait_for(authority.store.get_account("acme"), 2)
    assert account["status"] == "active" and account["user_count"] == 2
    waiting = asyncio.create_task(authority.store.export_account_state("acme"))
    await asyncio.sleep(0)
    assert active == 1
    waiting.cancel()
    with pytest.raises(asyncio.CancelledError):
        await waiting
    release.set()
    with pytest.raises(RuntimeError, match="query failed"):
        await running
    assert active == 0 and peak <= 2
    # Both cancelled waiter and failed scan released admission cleanly.
    assert (await asyncio.wait_for(authority.store.export_account_state("acme"), 2))[
        "status"
    ] == "active"


@pytest.mark.parametrize("provider", [MySQLAccountStore, PostgresAccountStore])
def test_maintenance_options_validation_and_driver_isolation(provider):
    for name in ("maintenance_batch_size", "maintenance_concurrency"):
        for invalid in (0, -1, True, "10"):
            with pytest.raises(InvalidArgumentError, match=f"{name} must be a positive integer"):
                provider(service_name="service-a", params={name: invalid})
    store = provider(
        service_name="service-a",
        params={
            "user": "user",
            "password": "password",
            "database": "db",
            "maintenance_batch_size": 7,
            "maintenance_concurrency": 2,
        },
    )
    assert store._maintenance_batch_size == 7 and store._maintenance_concurrency == 2
    assert "maintenance_batch_size" not in store._engine_options
    assert "maintenance_concurrency" not in store._engine_options


@pytest.mark.asyncio
async def test_file_export_reads_disk_without_locks_credentials_or_cache_changes():
    agfs = InMemoryAGFS()
    store = FileStore(SimpleNamespace(agfs=agfs))
    registry = {
        "/local/_system/accounts.json": {"accounts": {"acme": {}}},
        "/local/acme/_system/users.json": {
            "users": {
                "pending": {"role": "admin", "deletion": {"task_id": "delete"}, "key": "secret"},
                "alice": {
                    "role": "user",
                    "frozen_files": ["viking://user/alice/settings/locked.md"],
                    "key_hash": "secret-hash",
                    "key_prefix": "secret-prefix",
                },
            }
        },
        "/local/acme/_system/groups.json": {
            "groups": {
                "team": {"members": ["pending", "alice"]},
                "empty": {"members": []},
            }
        },
    }
    for name, data in registry.items():
        agfs.write(name, json.dumps(data).encode())
    before = copy.deepcopy((store._accounts, store._account_key_indexes, store._user_group_ids))
    store._read_json = AsyncMock(wraps=store._read_json)
    async with store._mutation_lock, store._reload_lock:
        export = await asyncio.wait_for(store.export_account_state("acme"), 2)
    assert export == {
        "status": "active",
        "users": {
            "alice": {
                "role": "user",
                "frozen_files": ("viking://user/alice/settings/locked.md",),
                "deleting": False,
            },
            "pending": {"role": "admin", "frozen_files": (), "deleting": True},
        },
        "groups": {"empty": [], "team": ["alice", "pending"]},
    }
    assert before == (store._accounts, store._account_key_indexes, store._user_group_ids)
    assert [call.args[0] for call in store._read_json.await_args_list] == list(registry)
    with pytest.raises(InvalidArgumentError):
        await store.export_account_state("../invalid")
    assert store._read_json.await_count == 3


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "accounts, expected",
    [
        ({}, None),
        (
            {"acme": {"deletion": {"task_id": "delete"}}},
            {"status": "deleting", "users": {}, "groups": {}},
        ),
    ],
)
async def test_file_export_missing_and_deleting_skip_child_reads(accounts, expected):
    store = FileStore(SimpleNamespace(agfs=InMemoryAGFS()))
    store._read_json = AsyncMock(return_value={"accounts": accounts})
    assert await store.export_account_state("acme") == expected
    store._read_json.assert_awaited_once_with("/local/_system/accounts.json")
