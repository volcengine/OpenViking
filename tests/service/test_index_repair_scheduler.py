# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Lease recovery, pause behavior and serial dispatch against real SQLite."""

import asyncio
from dataclasses import replace

import pytest
import pytest_asyncio
from test_index_repair_store import requirement

from openviking.service.index_repair_recorder import IndexRepairRecorder
from openviking.service.index_repair_scheduler import IndexRepairScheduler
from openviking.service.index_repair_store import RepairRecordingError, RepairStatus, RepairUpdate
from openviking.service.index_repair_store_sqlite import SQLiteRepairStore
from openviking_cli.utils.config.index_repair_config import IndexRepairConfig


@pytest_asyncio.fixture
async def store(tmp_path):
    store = SQLiteRepairStore(params={"path": str(tmp_path / "repair.db")}, service_name="test")
    await store.load()
    yield store
    await store.close()


async def test_consumer_completes_before_next_serial_claim(store):
    await store.record_failure(requirement("a"))
    await store.record_failure(replace(requirement("b"), uri="viking://resources/b/file.txt"))
    active = peak = 0

    async def consumer(item):
        nonlocal active, peak
        assert await store.start_attempt(item) is RepairUpdate.APPLIED
        active += 1
        peak = max(peak, active)
        await asyncio.sleep(0.01)
        assert await store.finish_attempt(item, status=None) is RepairUpdate.APPLIED
        active -= 1

    scheduler = IndexRepairScheduler(store, IndexRepairConfig(enabled=True), consumer)
    assert await asyncio.gather(scheduler.run_once(), scheduler.run_once()) == [True, True]
    assert peak == 1
    assert await store.list_items() == []


async def test_disabled_scheduler_leaves_failure_pending(store):
    await store.record_failure(requirement())

    async def unexpected(_):
        pytest.fail("Disabled scheduler dispatched")

    scheduler = IndexRepairScheduler(store, IndexRepairConfig(enabled=False), unexpected)
    assert not await scheduler.run_once()
    assert (await store.list_items())[0].status is RepairStatus.PENDING


async def test_semantic_pause_does_not_hide_due_embedding(store):
    await store.record_failure(replace(requirement("semantic"), stage="semantic_file"))
    embedding = await store.record_failure(requirement("embedding"))
    seen = []

    async def consumer(item):
        seen.append(item.repair_id)
        await store.start_attempt(item)
        await store.finish_attempt(item, status=None)

    scheduler = IndexRepairScheduler(store, IndexRepairConfig(enabled=True), consumer)
    assert await scheduler.run_once()
    assert seen == [embedding.repair_id]
    assert not await scheduler.run_once()
    assert (await store.list_items())[0].stage == "semantic_file"


async def test_dispatch_failure_has_persistent_backoff(store):
    original = await store.record_failure(requirement())

    async def unavailable(_):
        raise ConnectionError("secret must not appear in persistent reason")

    scheduler = IndexRepairScheduler(store, IndexRepairConfig(enabled=True), unavailable)
    assert await scheduler.run_once()
    item = await store.get(original.repair_id, account_id=original.account_id)
    assert item.status is RepairStatus.RETRY_WAIT
    assert item.consecutive_failures == 1
    assert item.reason == "dispatch_unavailable"
    assert item.next_attempt_at >= item.last_seen_at + 14
    assert not await scheduler.run_once()


async def test_lease_renewed_while_consumer_waits(store):
    await store.record_failure(requirement())
    config = IndexRepairConfig(enabled=True, heartbeat_seconds=0.02, lease_seconds=0.1)

    async def consumer(item):
        await store.start_attempt(item)
        await asyncio.sleep(0.16)
        assert await store.claim_due("competitor", lease_seconds=1) is None
        assert await store.finish_attempt(item, status=None) is RepairUpdate.APPLIED

    scheduler = IndexRepairScheduler(store, config, consumer)
    assert await scheduler.run_once()
    assert scheduler.counters["lease_renewals"] >= 2


async def test_new_failure_fences_old_wait_without_deleting_new_item(store):
    old = await store.record_failure(requirement())
    admitted = asyncio.Event()
    cancelled = asyncio.Event()

    async def consumer(item):
        await store.start_attempt(item)
        admitted.set()
        try:
            await asyncio.Event().wait()
        finally:
            cancelled.set()

    config = IndexRepairConfig(enabled=True, heartbeat_seconds=0.02, lease_seconds=0.1)
    scheduler = IndexRepairScheduler(store, config, consumer)
    running = asyncio.create_task(scheduler.run_once())
    await admitted.wait()
    await store.record_failure(requirement("new", source_identity="new-source"))
    await running
    assert cancelled.is_set()
    item = await store.get(old.repair_id, account_id=old.account_id)
    assert item.generation == 2 and item.status is RepairStatus.PENDING
    assert scheduler.counters["lease_lost"] == 1


async def test_stop_drains_admitted_attempt_with_consumers_alive(store):
    await store.record_failure(requirement())
    admitted, release = asyncio.Event(), asyncio.Event()

    async def consumer(item):
        await store.start_attempt(item)
        admitted.set()
        await release.wait()
        await store.finish_attempt(item, status=None)

    scheduler = IndexRepairScheduler(store, IndexRepairConfig(enabled=True), consumer)
    await scheduler.start()
    await admitted.wait()
    stopping = asyncio.create_task(scheduler.stop())
    await asyncio.sleep(0)
    assert not stopping.done()
    release.set()
    await stopping
    assert await store.list_items() == []


async def test_failed_recording_propagates_instead_of_acknowledging(store, monkeypatch):
    async def unavailable(_):
        raise ConnectionError("database unavailable")

    monkeypatch.setattr(store, "record_failure", unavailable)
    recorder = IndexRepairRecorder(store, enabled=True)
    values = requirement().__dict__.copy()
    values.pop("status")
    with pytest.raises(RepairRecordingError):
        await recorder.record(**values)
    assert recorder.record_errors == 1
