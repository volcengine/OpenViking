# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

import asyncio
import multiprocessing
import time

import pytest

from openviking.scheduling.expiry.api import (
    SNAPSHOT_GC_ITEM_TYPE,
    ExpiryRegistration,
    ItemIdentity,
)
from openviking.scheduling.expiry.config import ExpiryConfig
from openviking.scheduling.expiry.keys import (
    HASH_NAME,
    HASH_SEED,
    IDENTITY_ENCODING,
    ExpiryKeys,
    encode_item_id,
)
from openviking.scheduling.expiry.models import (
    BucketRef,
    NamespaceSpec,
    OwnerRole,
    StoreOperationError,
)
from openviking.scheduling.expiry.runtime import ExpiryRuntime, ExpiryRuntimeRoles
from openviking.scheduling.expiry.sqlite_store import SQLiteExpiryStore


class _InlineExecutor:
    async def run(self, operation):
        return await operation()


def _store(path, service_name="test"):
    return SQLiteExpiryStore(
        str(path),
        busy_timeout_ms=5000,
        keys=ExpiryKeys(service_name),
        executor=_InlineExecutor(),
    )


def _run_owner_contender(path, start, results):
    async def run():
        store = _store(path)
        try:
            await store.open()
            await store.ensure_namespace(
                NamespaceSpec(1, HASH_NAME, HASH_SEED, IDENTITY_ENCODING)
            )
            owner = await store.try_acquire_owner(
                OwnerRole.SCHEDULER,
                0,
                str(multiprocessing.current_process().pid),
                120,
            )
            results.put(("ok", owner is not None))
        except BaseException as exc:
            results.put(("error", f"{type(exc).__name__}: {exc}"))
        finally:
            await store.close()

    start.wait()
    asyncio.run(run())


def _run_claim_contender(path, start, ready, results):
    async def run():
        store = _store(path)
        try:
            await store.open()
            await store.ensure_namespace(
                NamespaceSpec(1, HASH_NAME, HASH_SEED, IDENTITY_ENCODING)
            )
            bucket = BucketRef("session", 0, 60_000)
            item = (await store.read_bucket_page(bucket, attempt=0, limit=1)).items[0]
            ready.put(True)
            start.wait()
            claim = await store.claim(
                bucket,
                item,
                attempt=0,
                started_at_seconds=int(time.time()),
            )
            results.put(("ok", claim is not None))
        except BaseException as exc:
            results.put(("error", f"{type(exc).__name__}: {exc}"))
        finally:
            await store.close()

    asyncio.run(run())


def _run_contenders(context, target, path):
    start = context.Event()
    results = context.Queue()
    processes = [
        context.Process(target=target, args=(str(path), start, results))
        for _ in range(2)
    ]
    for process in processes:
        process.start()
    start.set()
    values = [results.get(timeout=20) for _ in processes]
    for process in processes:
        process.join(timeout=20)
        assert process.exitcode == 0
    return values


def _run_claim_contenders(context, path):
    start = context.Event()
    ready = context.Queue()
    results = context.Queue()
    processes = [
        context.Process(
            target=_run_claim_contender,
            args=(str(path), start, ready, results),
        )
        for _ in range(2)
    ]
    for process in processes:
        process.start()
    for _ in processes:
        assert ready.get(timeout=20)
    start.set()
    values = [results.get(timeout=20) for _ in processes]
    for process in processes:
        process.join(timeout=20)
        assert process.exitcode == 0
    return values


async def test_sqlite_store_runs_expiry_flow_and_persists_state(tmp_path):
    path = tmp_path / "expiry.db"
    store = _store(path)
    namespace = NamespaceSpec(1, HASH_NAME, HASH_SEED, IDENTITY_ENCODING)
    registration = ExpiryRegistration(
        ItemIdentity("session", "account", "user", "local"),
        due_at_ms=int(time.time() * 1000),
        timeout_seconds=60,
    )

    await store.open()
    await store.ensure_namespace(namespace)
    await store.enable_consumer("session")
    await store.ensure_metadata("item", registration)
    assert (await store.read_metadata("item")).identity == registration.identity

    accepted = await store.upsert_resource(0, "item", registration)
    source = await store.read_source_page(
        0,
        lower_exclusive_ms=0,
        upper_inclusive_ms=(1 << 53) - 1,
        after=None,
        limit=1,
    )
    assert source.items[0].due_at_ms == accepted.accepted_due_at_ms

    owner = await store.try_acquire_owner(OwnerRole.SCHEDULER, 0, "publisher", 120)
    assert owner is not None
    minute_ms = int(time.time() * 1000) // 60_000 * 60_000
    bucket = BucketRef("session", 0, minute_ms)
    await store.reset_unpublished_minute(
        owner,
        minute_ms=minute_ms,
        expected_progress_ms=0,
        item_types=["session"],
    )
    await store.stage_items(owner, bucket, ["item"])
    result = await store.publish_minute(
        owner,
        expected_progress_ms=0,
        minute_ms=minute_ms,
        buckets=[bucket],
    )
    assert result.status == "published"
    assert (
        await store.cleanup_source_page(0, accepted.accepted_due_at_ms, limit=10)
        == 1
    )
    assert await store.release_owner(owner)

    callback = await store.try_acquire_owner(
        OwnerRole.CALLBACK,
        0,
        "callback",
        120,
        item_type="session",
    )
    assert callback is not None
    registry = await store.read_registry_page(0, after=None, limit=1)
    assert registry.buckets == (bucket,)
    item = (await store.read_bucket_page(bucket, attempt=0, limit=1)).items[0]
    claim = await store.claim(
        bucket,
        item,
        attempt=0,
        started_at_seconds=int(time.time()),
    )
    assert claim is not None
    assert await store.ack(claim)
    assert await store.remove_registration_if_empty(bucket)
    assert await store.release_owner(callback)
    await store.close()

    reopened = _store(path)
    await reopened.open()
    await reopened.ensure_namespace(namespace)
    assert reopened.consumer_enabled("session")
    assert await reopened.read_progress(0) == minute_ms
    await reopened.close()


async def test_sqlite_store_rejects_namespace_mismatch(tmp_path):
    store = _store(tmp_path / "expiry.db")
    await store.open()
    await store.ensure_namespace(NamespaceSpec(1, HASH_NAME, HASH_SEED, IDENTITY_ENCODING))

    with pytest.raises(StoreOperationError) as error:
        await store.ensure_namespace(NamespaceSpec(2, HASH_NAME, HASH_SEED, IDENTITY_ENCODING))

    assert error.value.code == "namespace_mismatch"
    await store.close()


async def test_runtime_uses_sqlite_on_dedicated_expiry_loop(tmp_path):
    runtime = ExpiryRuntime(
        ExpiryConfig(
            service_name="test",
            shard_count=1,
            sqlite={"path": str((tmp_path / "expiry.db").resolve())},
        ),
        cache_runtime=None,
        roles=ExpiryRuntimeRoles(report=True),
    )
    registration = ExpiryRegistration(
        ItemIdentity("session", "account", "user", "local"),
        due_at_ms=int(time.time() * 1000),
        timeout_seconds=60,
    )

    try:
        await runtime.start_storage()
        await runtime.start_roles()
        result = await runtime.scheduler.report(registration)
        assert result.accepted_due_at_ms >= registration.due_at_ms
    finally:
        await runtime.close()


async def test_sqlite_store_coalesces_snapshot_gc_reports(tmp_path):
    store = _store(tmp_path / "expiry.db")
    identity = ItemIdentity(SNAPSHOT_GC_ITEM_TYPE, "account", "system", "gc")
    item = encode_item_id(identity)

    async def report(due_at_ms):
        result = await store.upsert_resource(
            0,
            item,
            ExpiryRegistration(identity, due_at_ms, 3600),
        )
        return result.accepted_due_at_ms

    await store.open()
    try:
        await store.ensure_namespace(NamespaceSpec(1, HASH_NAME, HASH_SEED, IDENTITY_ENCODING))
        now_ms = await store.read_time_ms()
        earliest = now_ms + 60_000
        latest = now_ms + 120_000
        assert await report(earliest + 1) == earliest + 1
        assert await report(earliest) == earliest
        await asyncio.gather(
            report(earliest + 5),
            report(latest),
            report(earliest + 10),
        )
        source = await store.read_source_page(
            0,
            lower_exclusive_ms=0,
            upper_inclusive_ms=latest,
            after=None,
            limit=10,
        )
        assert source.items[0].due_at_ms == earliest
        assert await store.snapshot_gc(0, item, "begin") == 0

        await report(0)
        await asyncio.sleep(0.005)
        started = await store.snapshot_gc(0, item, "begin")
        assert started > 0
        later = latest + 100
        await report(later)
        next_due = await store.snapshot_gc(0, item, "complete", started)
        assert next_due >= started + 3_600_000
        assert await store.snapshot_gc(0, item, "begin") == 0
    finally:
        await store.close()


def test_sqlite_store_first_open_and_owner_acquisition_are_multiprocess_safe(tmp_path):
    values = _run_contenders(
        multiprocessing.get_context("spawn"),
        _run_owner_contender,
        tmp_path / "expiry.db",
    )

    assert all(status == "ok" for status, _value in values), values
    assert sorted(value for _status, value in values) == [False, True]


async def test_sqlite_store_claim_is_multiprocess_cas(tmp_path):
    path = tmp_path / "expiry.db"
    store = _store(path)
    await store.open()
    await store.ensure_namespace(NamespaceSpec(1, HASH_NAME, HASH_SEED, IDENTITY_ENCODING))
    owner = await store.try_acquire_owner(OwnerRole.SCHEDULER, 0, "publisher", 120)
    assert owner is not None
    bucket = BucketRef("session", 0, 60_000)
    await store.stage_items(owner, bucket, ["item"])
    await store.close()

    values = await asyncio.to_thread(
        _run_claim_contenders,
        multiprocessing.get_context("spawn"),
        path,
    )

    assert all(status == "ok" for status, _value in values), values
    assert sorted(value for _status, value in values) == [False, True]
