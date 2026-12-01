# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Compatibility and account isolation of persisted mount records."""

import sqlite3
from dataclasses import replace

import pytest

from openviking.server.identity import RequestContext, Role
from openviking.storage.live_context_mount_store import (
    LiveContextMountRecord,
    LiveContextMountStore,
)
from openviking_cli.exceptions import InvalidArgumentError, OpenVikingError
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


@pytest.mark.parametrize("move", [False, True])
async def test_rollback_transfer_restores_overwritten_and_removed_records(watch_vfs, move):
    store = LiveContextMountStore(watch_vfs)
    ctx = RequestContext(user=UserIdentifier("default", "alice"), role=Role.ROOT)
    source = "viking://resources/source"
    target = "viking://resources/target"
    record = LiveContextMountRecord(
        source + "/live.md", "weather", "current", TOOL, "v1", "{}", "{}", "original"
    )
    overwritten = replace(record, node_uri=target + "/live.md", input_revision="old")
    removed = replace(record, node_uri=target + "/plain.md")
    untouched = replace(record, node_uri=target + "/keep.md")
    added = replace(record, node_uri=source + "/new.md")
    original = (record, overwritten, removed, untouched, added)
    for uri in (record.node_uri, added.node_uri, source + "/plain.md"):
        await watch_vfs.write_file(uri, "content", ctx=ctx)
    async with store.lock(ctx):
        for mount in original:
            await store.upsert(mount, ctx)
        plan = await store.prepare_transfer(source, target, ctx, recursive=True, move=move)
        await store.apply_transfer(plan, ctx)
        assert (await store.get(overwritten.node_uri, ctx)).input_revision == "v1"
        assert await store.get(removed.node_uri, ctx) is None
        assert await store.get(target + "/new.md", ctx) is not None
        if move:
            assert await store.get(record.node_uri, ctx) is None
        # A later update outside the affected paths must survive rollback.
        unrelated = replace(record, node_uri="viking://resources/unrelated.md")
        await store.upsert(unrelated, ctx)
        for _ in range(2):
            await store.rollback_transfer(plan, ctx)
            for mount in (*original, unrelated):
                assert await store.get(mount.node_uri, ctx) == mount
            assert await store.get(target + "/new.md", ctx) is None


async def test_rollback_transfer_rejects_another_account(watch_vfs):
    store = LiveContextMountStore(watch_vfs)
    ctx = RequestContext(user=UserIdentifier("default", "alice"), role=Role.ROOT)
    other = RequestContext(user=UserIdentifier("other", "alice"), role=Role.ROOT)
    plan = await store.prepare_transfer(URI, "viking://resources/copy.md", ctx, recursive=False)
    with pytest.raises(InvalidArgumentError, match="different account"):
        await store.rollback_transfer(plan, other)


async def test_empty_rollback_transfer_does_not_persist(watch_vfs, monkeypatch):
    store = LiveContextMountStore(watch_vfs)
    ctx = RequestContext(user=UserIdentifier("default", "alice"), role=Role.ROOT)
    plan = await store.prepare_transfer(URI, "viking://resources/copy.md", ctx, recursive=False)

    async def unexpected_persist(*args):
        pytest.fail("An empty transfer must not write the database")

    monkeypatch.setattr(store, "_persist", unexpected_persist)
    await store.rollback_transfer(plan, ctx)


async def test_rollback_transfer_reports_persistence_failure(watch_vfs, monkeypatch):
    store = LiveContextMountStore(watch_vfs)
    ctx = RequestContext(user=UserIdentifier("default", "alice"), role=Role.ROOT)
    record = LiveContextMountRecord(URI, "weather", "current", TOOL, "v1", "{}", "{}", "original")
    await watch_vfs.write_file(URI, "content", ctx=ctx)
    async with store.lock(ctx):
        await store.upsert(record, ctx)
        plan = await store.prepare_transfer(URI, "viking://resources/copy.md", ctx, recursive=False)
        await store.apply_transfer(plan, ctx)
        attempts = 0

        async def failed_write(*args):
            nonlocal attempts
            attempts += 1
            raise OSError("Storage unavailable")

        monkeypatch.setattr(store, "_write_database", failed_write)
        with pytest.raises(OpenVikingError) as error:
            await store.rollback_transfer(plan, ctx)
        assert error.value.details["reconciliation_required"] is True
        assert attempts == 2
