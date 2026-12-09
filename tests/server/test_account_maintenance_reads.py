# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Execute shared relational maintenance queries and verify cache bypass.

SQLite checks query behavior and tenant joins without external services.
MySQL/PostgreSQL live integration remains covered by their provider suites.
"""

import asyncio
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from sqlalchemy import create_engine
from sqlalchemy.orm import Session

from openviking.server.account_stores.mysql import MySQLAccountStore
from openviking.server.account_stores.postgres import PostgresAccountStore
from openviking.server.account_stores.redis_mysql import RedisMySQLAccountStore
from openviking.storage.sql_runtime import SQLRuntime
from openviking_cli.exceptions import InvalidArgumentError, NotFoundError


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

    async def execute(self, statement):
        self.queries.append(statement)
        return self.session.execute(statement)

    async def scalar(self, statement):
        self.queries.append(statement)
        return self.session.scalar(statement)


@pytest.fixture(params=[MySQLAccountStore, PostgresAccountStore])
def authority(request):
    engine = create_engine("sqlite://")
    # Only columns needed by the actual mapped queries; avoid dialect-specific DDL defaults.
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
                user_id TEXT, role TEXT, frozen_files TEXT, deletion_task_id TEXT)"""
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
            """INSERT INTO ov_accounts_users VALUES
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
    store = object.__new__(request.param)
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
async def test_user_states_are_complete_credential_free_keyset_pages(authority, monkeypatch):
    execute = ReadSession.execute

    async def integer_booleans(session, statement):
        result = await execute(session, statement)
        rows = [
            (user_id, role, frozen_files, int(deleting))
            for user_id, role, frozen_files, deleting in result.all()
        ]
        return SimpleNamespace(all=lambda: rows)

    monkeypatch.setattr(ReadSession, "execute", integer_booleans)
    states = await authority.store.get_account_user_states("acme")
    assert states == {
        "alice": {
            "role": "user",
            "frozen_files": ("viking://user/alice/settings/locked.md",),
            "deleting": False,
        },
        "pending": {"role": "admin", "frozen_files": (), "deleting": True},
    }
    assert all(type(state["deleting"]) is bool for state in states.values())
    assert len(authority.queries) == 2
    assert "credential" not in str(authority.queries[1]).lower()
    assert authority.queries[1]._limit_clause.value == 3
    with authority.engine.begin() as connection:
        for index in range(100):
            connection.exec_driver_sql(
                "INSERT INTO ov_accounts_users VALUES (?, 'service-a', 1, ?, 'user', NULL, NULL)",
                (index + 10, f"user-{index}"),
            )
    authority.queries.clear()
    states = await authority.store.get_account_user_states("acme")
    assert set(states) == {"alice", "pending"} | {f"user-{index}" for index in range(100)}
    # Exact batch multiples require one final empty page.
    assert len(authority.queries) == 1 + 102 // 3 + 1
    for query in authority.queries[1:]:
        assert query._limit_clause.value == 3
        assert query._offset_clause is None
        assert "credential" not in str(query).lower()
    assert "ov_accounts_users.user_id >" in str(authority.queries[2])


@pytest.mark.asyncio
async def test_groups_page_empty_groups_without_losing_tenant_scope(authority):
    assert await authority.store.get_group_memberships("acme") == {"empty": [], "team": ["alice"]}
    assert len(authority.queries) == 3
    with authority.engine.begin() as connection:
        for index in range(100):
            connection.exec_driver_sql(
                "INSERT INTO ov_accounts_groups VALUES (?, 'service-a', 1, ?)",
                (index + 10, f"group-{index}"),
            )
    authority.queries.clear()
    assert len(await authority.store.get_group_memberships("acme")) == 102
    assert len(authority.queries) == 1 + 102 // 3 + 1 + 1
    with pytest.raises(NotFoundError):
        await authority.store.get_group_memberships("missing")


@pytest.mark.asyncio
async def test_redis_maintenance_reads_bypass_cache_and_see_peer_commit(authority):
    reader = object.__new__(RedisMySQLAccountStore)
    reader._mysql = authority.store
    reader._closing = False
    reader._mysql_tasks = set()

    reader._redis_runtime = SimpleNamespace(run=run_inline)
    reader._read_through = AsyncMock(side_effect=AssertionError("Redis cache read"))
    reader._cache_runtime = SimpleNamespace(
        execute_script=AsyncMock(side_effect=AssertionError("Redis script"))
    )
    assert await reader.get_account_status("acme") == "active"
    assert (await reader.get_account_user_states("acme"))["alice"]["role"] == "user"
    assert await reader.get_group_memberships("acme") == {"empty": [], "team": ["alice"]}
    with authority.engine.begin() as connection:
        connection.exec_driver_sql(
            "UPDATE ov_accounts_users SET role='admin', deletion_task_id='peer-delete' "
            "WHERE service_name='service-a' AND user_id='alice'"
        )
        connection.exec_driver_sql(
            "INSERT INTO ov_accounts_group_members VALUES ('service-a', 1, 2, 2)"
        )
    authority.queries.clear()
    states = await reader.get_account_user_states("acme")
    assert states["alice"]["role"] == "admin"
    assert states["alice"]["deleting"] is True
    assert await reader.get_group_memberships("acme") == {"empty": ["pending"], "team": ["alice"]}
    assert len(authority.queries) == 5
    with authority.engine.begin() as connection:
        connection.exec_driver_sql(
            "UPDATE ov_accounts SET deletion_task_id='peer' WHERE account_pk=1"
        )
    assert await reader.get_account_status("acme") == "deleting"
    reader._read_through.assert_not_awaited()
    reader._cache_runtime.execute_script.assert_not_awaited()


@pytest.mark.asyncio
@pytest.mark.parametrize("batch_size", [1, 2, 3, 4, 5, 1000])
async def test_group_cursor_crosses_members_and_empty_groups(authority, batch_size):
    authority.store._maintenance_batch_size = batch_size
    with authority.engine.begin() as connection:
        connection.exec_driver_sql(
            """INSERT INTO ov_accounts_users VALUES
                (10, 'service-a', 1, 'zulu', 'user', NULL, NULL),
                (11, 'service-a', 1, 'aaron', 'user', NULL, NULL)"""
        )
        connection.exec_driver_sql(
            """INSERT INTO ov_accounts_group_members VALUES
                ('service-a', 1, 1, 2), ('service-a', 1, 1, 10), ('service-a', 1, 1, 11)"""
        )
        connection.exec_driver_sql(
            """INSERT INTO ov_accounts_groups VALUES
                (10, 'service-a', 1, 'after'), (11, 'service-a', 1, 'zzz')"""
        )
        connection.exec_driver_sql(
            """INSERT INTO ov_accounts_group_members VALUES
                ('service-a', 1, 10, 1), ('service-a', 1, 10, 11), ('service-a', 1, 11, 2)"""
        )
    assert await authority.store.get_group_memberships("acme") == {
        "after": ["aaron", "alice"],
        "empty": [],
        "team": ["aaron", "alice", "pending", "zulu"],
        "zzz": ["pending"],
    }
    # Four groups and seven memberships, each paged independently.
    assert len(authority.queries) == 1 + 4 // batch_size + 1 + 7 // batch_size + 1
    for query in authority.queries[1:]:
        assert query._limit_clause.value == batch_size
        assert query._offset_clause is None
        assert "credential" not in str(query).lower()


@pytest.mark.asyncio
@pytest.mark.parametrize("batch_size", [1, 2, 3, 4, 1000])
async def test_user_cursor_final_partial_or_empty_page(authority, batch_size):
    authority.store._maintenance_batch_size = batch_size
    assert set(await authority.store.get_account_user_states("acme")) == {"alice", "pending"}
    assert len(authority.queries) == 1 + 2 // batch_size + 1
    authority.queries.clear()
    assert await authority.store.get_account_user_states("missing") == {}
    assert len(authority.queries) == 1
    with authority.engine.begin() as connection:
        connection.exec_driver_sql(
            "DELETE FROM ov_accounts_users WHERE service_name='service-a' AND account_pk=1"
        )
    authority.queries.clear()
    assert await authority.store.get_account_user_states("acme") == {}
    assert len(authority.queries) == 2


@pytest.mark.asyncio
async def test_status_probe_is_fresh_without_user_count_or_credentials(authority):
    assert await authority.store.get_account_status("acme") == "active"
    assert await authority.store.get_account_status("missing") is None
    with authority.engine.begin() as connection:
        connection.exec_driver_sql(
            "UPDATE ov_accounts SET deletion_task_id='peer' WHERE account_pk=1"
        )
    assert await authority.store.get_account_status("acme") == "deleting"
    for query in authority.queries:
        sql = str(query).lower()
        assert "count(" not in sql and "ov_accounts_users" not in sql
        assert "credential" not in sql and "for update" not in sql


@pytest.mark.asyncio
@pytest.mark.parametrize("concurrency", [1, 2])
async def test_scans_share_limit_before_acquiring_connections(authority, monkeypatch, concurrency):
    authority.store._maintenance_concurrency = concurrency
    entered, release = asyncio.Event(), asyncio.Event()
    active = peak = arrivals = 0
    original_enter = ReadSession.__aenter__
    original_exit = ReadSession.__aexit__

    async def enter(session):
        nonlocal active, peak, arrivals
        active += 1
        arrivals += 1
        peak = max(peak, active)
        if arrivals == concurrency:
            entered.set()
        await release.wait()
        return await original_enter(session)

    async def exit(session, *args):
        nonlocal active
        try:
            await original_exit(session, *args)
        finally:
            active -= 1

    monkeypatch.setattr(ReadSession, "__aenter__", enter)
    monkeypatch.setattr(ReadSession, "__aexit__", exit)
    tasks = [
        asyncio.create_task(authority.store.get_account_user_states("acme")),
        asyncio.create_task(authority.store.get_group_memberships("acme")),
        asyncio.create_task(authority.store.get_account_status("acme")),
    ]
    await asyncio.wait_for(entered.wait(), 2)
    await asyncio.sleep(0)
    assert arrivals == concurrency
    release.set()
    await asyncio.gather(*tasks)
    assert peak == concurrency and active == 0


@pytest.mark.asyncio
@pytest.mark.parametrize("failure", ["cancel", "error"])
async def test_scan_failure_and_waiter_cancellation_release_slot(authority, monkeypatch, failure):
    entered, release = asyncio.Event(), asyncio.Event()
    original = ReadSession.execute

    async def execute(session, statement):
        entered.set()
        await release.wait()
        if failure == "error":
            raise RuntimeError("query failed")
        return await original(session, statement)

    monkeypatch.setattr(ReadSession, "execute", execute)
    running = asyncio.create_task(authority.store.get_account_user_states("acme"))
    await asyncio.wait_for(entered.wait(), 2)
    waiting = asyncio.create_task(authority.store.get_group_memberships("acme"))
    await asyncio.sleep(0)
    waiting.cancel()
    with pytest.raises(asyncio.CancelledError):
        await waiting
    if failure == "cancel":
        running.cancel()
        with pytest.raises(asyncio.CancelledError):
            await running
    else:
        release.set()
        with pytest.raises(RuntimeError, match="query failed"):
            await running
    monkeypatch.setattr(ReadSession, "execute", original)
    assert await asyncio.wait_for(authority.store.get_account_status("acme"), 2) == "active"
    assert await asyncio.wait_for(authority.store.get_group_memberships("acme"), 2) == {
        "empty": [],
        "team": ["alice"],
    }


@pytest.mark.asyncio
async def test_regular_account_reads_do_not_wait_for_scan_slot(authority, monkeypatch):
    entered, release = asyncio.Event(), asyncio.Event()
    original = ReadSession.execute

    async def execute(session, statement):
        if "user_id" in statement.selected_columns.keys():
            entered.set()
            await release.wait()
        return await original(session, statement)

    monkeypatch.setattr(ReadSession, "execute", execute)
    scan = asyncio.create_task(authority.store.get_account_user_states("acme"))
    try:
        await asyncio.wait_for(entered.wait(), 2)
        account = await asyncio.wait_for(authority.store.get_account("acme"), 2)
        assert account["status"] == "active" and account["user_count"] == 2
    finally:
        release.set()
        await scan


@pytest.mark.asyncio
async def test_limiter_is_shared_across_caller_event_loops(authority):
    runtime = SQLRuntime()
    store = authority.store
    store._sql_runtime = runtime
    active = peak = 0

    class RuntimeSession:
        async def __aenter__(self):
            nonlocal active, peak
            assert runtime.in_runtime_loop()
            active += 1
            peak = max(peak, active)
            return self

        async def __aexit__(self, *args):
            nonlocal active
            active -= 1

        async def execute(self, statement):
            await asyncio.sleep(0.01)
            return SimpleNamespace(one_or_none=lambda: (None,))

    store._sessions = RuntimeSession
    await runtime.acquire()
    thread = runtime._thread
    try:
        results = await asyncio.wait_for(
            asyncio.gather(
                *[store.get_account_status("acme") for _ in range(4)],
                *[
                    asyncio.to_thread(lambda: asyncio.run(store.get_account_status("acme")))
                    for _ in range(4)
                ],
            ),
            5,
        )
        assert results == ["active"] * 8
        assert peak == 1 and active == 0
    finally:
        await runtime.release()
        await asyncio.to_thread(thread.join, 5)
        assert not thread.is_alive()


@pytest.mark.parametrize("provider", [MySQLAccountStore, PostgresAccountStore])
@pytest.mark.parametrize("name", ["maintenance_batch_size", "maintenance_concurrency"])
@pytest.mark.parametrize("value", [0, -1, True, "10", 1.5])
def test_maintenance_options_reject_invalid_values(provider, name, value):
    with pytest.raises(InvalidArgumentError, match=f"{name} must be a positive integer"):
        provider(service_name="service-a", params={name: value})


@pytest.mark.parametrize("provider", [MySQLAccountStore, PostgresAccountStore])
def test_maintenance_options_are_not_forwarded_to_driver(provider):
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
    assert store._maintenance_batch_size == 7
    assert store._maintenance_concurrency == 2
    assert "maintenance_batch_size" not in store._engine_options
    assert "maintenance_concurrency" not in store._engine_options
