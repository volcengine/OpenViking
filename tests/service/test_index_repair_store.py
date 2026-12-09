# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""The same contract runs against local SQLite and explicitly supplied shared SQL."""

import asyncio
import json
import os
from dataclasses import replace
from uuid import uuid4

import pytest
import pytest_asyncio
from sqlalchemy.exc import StatementError

from openviking.service.index_repair_store import (
    RepairRequirement,
    RepairStatus,
    RepairUpdate,
)
from openviking.service.index_repair_store_mysql import MySQLRepairStore
from openviking.service.index_repair_store_postgres import PostgresRepairStore
from openviking.service.index_repair_store_sqlite import SQLiteRepairStore


@pytest_asyncio.fixture(params=["sqlite", "postgres", "mysql"])
async def stores(request, tmp_path):
    provider = request.param
    if provider == "sqlite":
        params = {"path": str(tmp_path / "repair.db")}
        cls = SQLiteRepairStore
    else:
        value = os.environ.get(f"OV_REPAIR_TEST_{provider.upper()}")
        if not value:
            pytest.skip(f"OV_REPAIR_TEST_{provider.upper()} connection JSON not supplied")
        params = json.loads(value)
        cls = PostgresRepairStore if provider == "postgres" else MySQLRepairStore
    service = f"repair-contract-{uuid4().hex}"
    a = cls(params=params, service_name=service)
    b = cls(params=params, service_name=service)
    await a.load()
    await b.load()
    yield a, b
    await a.close()
    await b.close()


def requirement(event_id="delivery-1", **kwargs):
    return RepairRequirement(
        account_id=kwargs.pop("account_id", "tenant-a"),
        owner_space="owner",
        uri="viking://resources/a/file.txt",
        stage="embedding",
        artifact_unit="2",
        event_id=event_id,
        snapshot={"source_identity": kwargs.pop("source_identity", "source-1")},
        **kwargs,
    )


async def test_replayed_event_is_idempotent_across_connections(stores):
    a, b = stores
    original = await a.record_failure(requirement())
    replay = await b.record_failure(requirement())
    assert replay.generation == original.generation == 1
    new = await b.record_failure(requirement("delivery-2"))
    assert new.generation == 2
    assert (await a.record_failure(requirement())).generation == 2


async def test_only_one_concurrent_claim_and_start(stores):
    a, b = stores
    await a.record_failure(requirement())
    claims = await asyncio.gather(
        a.claim_due("worker-a", lease_seconds=30),
        b.claim_due("worker-b", lease_seconds=30),
    )
    assert sum(item is not None for item in claims) == 1
    item = next(item for item in claims if item is not None)
    starts = await asyncio.gather(a.start_attempt(item), b.start_attempt(item))
    assert starts.count(RepairUpdate.APPLIED) == 1
    assert starts.count(RepairUpdate.CONFLICT) == 1


async def test_old_attempt_cannot_delete_new_generation(stores):
    a, b = stores
    await a.record_failure(requirement())
    old = await a.claim_due("worker-a", lease_seconds=30)
    await b.record_failure(requirement("delivery-new", source_identity="source-2"))
    assert await a.finish_attempt(old, status=None) == RepairUpdate.CONFLICT
    current = await b.get(old.repair_id, account_id="tenant-a")
    assert current.generation == 2
    assert current.snapshot["source_identity"] == "source-2"


async def test_expiry_reclaims_but_rejects_old_writes(stores):
    a, b = stores
    await a.record_failure(requirement())
    old = await a.claim_due("worker-a", lease_seconds=0.05)
    await a.start_attempt(old)
    await asyncio.sleep(0.1)
    assert await a.renew_lease(old, lease_seconds=30) == RepairUpdate.CONFLICT
    new = await b.claim_due("worker-b", lease_seconds=30)
    assert new.lease_epoch == old.lease_epoch + 1
    assert new.attempt_id != old.attempt_id and new.task_id != old.task_id
    assert await a.checkpoint(old, {"complete": True}) == RepairUpdate.CONFLICT
    assert await a.finish_attempt(old, status=None) == RepairUpdate.CONFLICT
    assert await b.finish_attempt(new, status=None) == RepairUpdate.APPLIED
    assert await a.get(new.repair_id, account_id="tenant-a") is None


async def test_scope_and_source_invalidation(stores):
    a, b = stores
    first = await a.record_failure(requirement())
    other = await b.record_failure(requirement(account_id="tenant-b"))
    assert first.repair_id != other.repair_id
    assert await b.get(first.repair_id, account_id="tenant-b") is None
    item = await a.claim_due("worker-a", lease_seconds=30)
    forged = replace(item, account_id="other")
    assert await a.finish_attempt(forged, status=None) == RepairUpdate.NOT_FOUND
    assert (
        await a.invalidate_source(
            account_id="tenant-a",
            uri=first.uri,
            source_identity="old",
        )
        == 0
    )
    assert (
        await a.invalidate_source(
            account_id="tenant-a",
            uri=first.uri,
            source_identity="source-1",
        )
        == 1
    )
    assert (await a.get(first.repair_id, account_id="tenant-a")).status == RepairStatus.OBSOLETE
    assert (await b.get(other.repair_id, account_id="tenant-b")).status == RepairStatus.PENDING


async def test_retry_and_verified_delete(stores):
    a, b = stores
    await a.record_failure(requirement())
    item = await a.claim_due("worker-a", lease_seconds=30)
    assert (
        await a.finish_attempt(
            item,
            status=RepairStatus.RETRY_WAIT,
            retry_seconds=3600,
        )
        == RepairUpdate.APPLIED
    )
    assert await b.claim_due("worker-b", lease_seconds=30) is None
    summary = await b.get_summary(account_id="tenant-a")
    assert summary["retry_wait"]["count"] == 1
    await b.record_failure(requirement("new-delivery"))
    item = await a.claim_due("worker-a", lease_seconds=30)
    assert await a.finish_attempt(item, status=None) == RepairUpdate.APPLIED
    assert await b.list_items(account_id="tenant-a") == []
    assert await b.get_summary() == {}


async def test_close_reopen_preserves_pending(stores):
    a, b = stores
    before = await a.record_failure(requirement())
    await a.close()
    await a.load()
    assert await a.get(before.repair_id, account_id="tenant-a") == before


async def test_transaction_rolls_back_failure(stores):
    a, b = stores
    invalid = replace(requirement(), snapshot={"not_json": object()})
    with pytest.raises((StatementError, TypeError)):
        await a.record_failure(invalid)
    assert await b.list_items() == []
    assert (await b.record_failure(requirement())).generation == 1


async def test_concurrent_first_failure_and_case_sensitive_scope(stores):
    a, b = stores
    recorded = await asyncio.gather(
        a.record_failure(requirement()),
        b.record_failure(requirement()),
    )
    assert recorded[0].repair_id == recorded[1].repair_id
    assert all(item.generation == 1 for item in recorded)
    assert await b.get(recorded[0].repair_id, account_id="Tenant-a") is None
    assert await b.list_items(account_id="Tenant-a") == []


async def test_deleted_requirement_does_not_reuse_artifact_incarnation(stores):
    a, b = stores
    original = await a.record_failure(requirement())
    attempt = await a.claim_due("worker", lease_seconds=30)
    assert await a.finish_attempt(attempt, status=None) is RepairUpdate.APPLIED
    rebuilt = await b.record_failure(requirement("second-failure"))
    assert original.generation == rebuilt.generation == 1
    assert original.snapshot["repair_incarnation"] != rebuilt.snapshot["repair_incarnation"]


async def test_marker_references_include_other_service_names(stores):
    a, b = stores
    first = await a.record_failure(requirement())
    b.service_name += "-other"
    second = await b.record_failure(requirement(source_identity="other-source"))
    assert second.repair_id != first.repair_id
    assert (first.uri, "other-source") in await a.source_references(account_id="tenant-a")
