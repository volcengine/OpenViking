# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Execute shared relational maintenance queries and verify cache bypass.

SQLite checks query behavior and tenant joins without external services.
MySQL/PostgreSQL live integration remains covered by their provider suites.
"""

from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from sqlalchemy import create_engine
from sqlalchemy.orm import Session

from openviking.server.account_stores.mysql import MySQLAccountStore
from openviking.server.account_stores.postgres import PostgresAccountStore
from openviking.server.account_stores.redis_mysql import RedisMySQLAccountStore
from openviking_cli.exceptions import NotFoundError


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
    store._sql_runtime = SimpleNamespace(run=run_inline)
    queries = []
    store._sessions = lambda: ReadSession(engine, queries)
    try:
        yield SimpleNamespace(store=store, engine=engine, queries=queries)
    finally:
        engine.dispose()


@pytest.mark.asyncio
async def test_user_states_are_one_complete_credential_free_query(authority):
    states = await authority.store.get_account_user_states("acme")
    assert states == {
        "alice": {
            "role": "user",
            "frozen_files": ("viking://user/alice/settings/locked.md",),
            "deleting": False,
        },
        "pending": {"role": "admin", "frozen_files": (), "deleting": True},
    }
    assert len(authority.queries) == 1
    assert "credential" not in str(authority.queries[0]).lower()
    assert "LIMIT" not in str(authority.queries[0])
    with authority.engine.begin() as connection:
        for index in range(100):
            connection.exec_driver_sql(
                "INSERT INTO ov_accounts_users VALUES (?, 'service-a', 1, ?, 'user', NULL, NULL)",
                (index + 10, f"user-{index}"),
            )
    authority.queries.clear()
    states = await authority.store.get_account_user_states("acme")
    assert set(states) == {"alice", "pending"} | {f"user-{index}" for index in range(100)}
    assert len(authority.queries) == 1
    assert "LIMIT" not in str(authority.queries[0])


@pytest.mark.asyncio
async def test_groups_use_two_queries_including_empty_groups_and_tenant_scope(authority):
    assert await authority.store.get_group_memberships("acme") == {"empty": [], "team": ["alice"]}
    assert len(authority.queries) == 2
    # Group count grows without increasing the number of database round trips.
    with authority.engine.begin() as connection:
        for index in range(100):
            connection.exec_driver_sql(
                "INSERT INTO ov_accounts_groups VALUES (?, 'service-a', 1, ?)",
                (index + 10, f"group-{index}"),
            )
    authority.queries.clear()
    assert len(await authority.store.get_group_memberships("acme")) == 102
    assert len(authority.queries) == 2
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
    assert len(authority.queries) == 3
    reader._read_through.assert_not_awaited()
    reader._cache_runtime.execute_script.assert_not_awaited()
