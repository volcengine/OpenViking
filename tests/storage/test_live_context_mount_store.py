# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Compatibility and account isolation of persisted mount records."""

import sqlite3
from dataclasses import replace

from openviking.server.identity import RequestContext, Role
from openviking.storage.live_context_mount_store import (
    LiveContextMountRecord,
    LiveContextMountStore,
)
from openviking_cli.session.user_id import UserIdentifier

URI = "viking://resources/live.md"
TOOL = "viking://agent/tools/weather/current.json"


async def test_reads_existing_mount_database_without_migration(watch_vfs, tmp_path):
    ctx = RequestContext(user=UserIdentifier("default", "alice"), role=Role.ROOT)
    database = tmp_path / "existing.sqlite3"
    with sqlite3.connect(database) as connection:
        connection.execute(
            """CREATE TABLE live_context_nodes (
                node_uri TEXT PRIMARY KEY, mcp_name TEXT NOT NULL, tool_name TEXT NOT NULL,
                tool_uri TEXT NOT NULL, input_revision TEXT NOT NULL, args_json TEXT NOT NULL,
                data TEXT NOT NULL, created_at TEXT NOT NULL
            )"""
        )
        connection.execute(
            "INSERT INTO live_context_nodes VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            (
                URI,
                "weather",
                "current",
                TOOL,
                "v1",
                '{"city":"北京"}',
                '{"title":"Weather"}',
                "original",
            ),
        )
    path = "/local/default/_system/live_context_nodes.dat"
    await watch_vfs._async_agfs.ensure_parent_dirs(path)
    await watch_vfs._async_agfs.write(path, database.read_bytes())
    store = LiveContextMountStore(watch_vfs)
    record = await store.get(URI, ctx)
    assert record is not None
    assert record.created_at == "original"
    assert record.args_json == '{"city":"北京"}'
    async with store.lock(ctx):
        await store.upsert(replace(record, input_revision="v2"), ctx)
    reopened = LiveContextMountStore(watch_vfs)
    assert (await reopened.get(URI, ctx)).input_revision == "v2"
    assert (await reopened.get(URI, ctx)).created_at == "original"


async def test_same_uri_is_isolated_by_account(watch_vfs):
    store = LiveContextMountStore(watch_vfs)
    first = RequestContext(user=UserIdentifier("first", "alice"), role=Role.ROOT)
    second = RequestContext(user=UserIdentifier("second", "alice"), role=Role.ROOT)
    record = LiveContextMountRecord(URI, "weather", "current", TOOL, "v1", "{}", "{}", "original")
    for ctx in (first, second):
        async with store.lock(ctx):
            await store.upsert(record, ctx)
    async with store.lock(first):
        await store.remove(URI, first, recursive=False)
    assert await store.get(URI, first) is None
    assert await store.get(URI, second) == record
