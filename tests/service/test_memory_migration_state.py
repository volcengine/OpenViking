# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Migration claims exercise the same native locks and storage as memory compile."""

import asyncio
import json
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from openviking.pyagfs import AsyncAGFSClient
from openviking.server.identity import RequestContext, Role
from openviking.service.compile.migration_state import (
    MigrationBlocked,
    MigrationBusy,
    MigrationExhausted,
    MigrationStateStore,
)
from openviking.utils.agfs_utils import RagfsBindingConfig, create_agfs_client
from openviking_cli.session.user_id import UserIdentifier
from openviking_cli.utils.config.agfs_config import AGFSConfig

CTX = RequestContext(UserIdentifier("test", "alice"), Role.USER)
SELF = "viking://user/alice/memories/preferences"
PEER = "viking://user/alice/peers/project/memories/preferences"
VERSION = "flatten_v2"
pytestmark = pytest.mark.asyncio


def _client(tmp_path):
    return create_agfs_client(
        RagfsBindingConfig(agfs=AGFSConfig(path=str(tmp_path), backend="local"))
    )


@pytest.fixture
def fs(tmp_path):
    client = _client(tmp_path)
    try:
        yield SimpleNamespace(_async_agfs=AsyncAGFSClient(client))
    finally:
        client.close()


@pytest.mark.parametrize("status", ["completed", "needs_review"])
async def test_terminal_state_is_durable_and_does_not_lock_again(fs, monkeypatch, status):
    store = MigrationStateStore(fs)
    path = store._path(CTX, SELF, VERSION)
    async with store.claim(CTX, SELF, VERSION) as claim:
        assert claim.attempts == 1
        assert json.loads(await fs._async_agfs.read(path))["status"] == "running"
        await claim.check_lease()
        await claim.finish(status, task_id="task-1", snapshot_oid="abc")
    saved = json.loads(await fs._async_agfs.read(path))
    assert (saved["status"], saved["task_id"], saved["snapshot_oid"]) == (status, "task-1", "abc")
    monkeypatch.setattr(
        fs._async_agfs, "pathlock_acquire_exact", AsyncMock(side_effect=AssertionError)
    )
    async with MigrationStateStore(fs).claim(CTX, SELF + "/", VERSION) as replay:
        assert replay is None


async def test_worker_that_read_before_completion_rechecks_under_lock(fs, monkeypatch):
    # B's first read saw no receipt. A already finished by the time B gets the lease.
    first, second = MigrationStateStore(fs), MigrationStateStore(fs)
    async with first.claim(CTX, SELF, VERSION) as claim:
        await claim.finish()
    path = second._path(CTX, SELF, VERSION)
    saved = await second._records.read_json(path)
    monkeypatch.setattr(second._records, "read_json", AsyncMock(side_effect=[None, saved]))
    async with second.claim(CTX, SELF, VERSION) as replay:
        assert replay is None
    assert not await fs._async_agfs.pathlock_is_locked(path)


async def test_competing_workers_and_independent_scopes(fs):
    one, two = MigrationStateStore(fs), MigrationStateStore(fs)
    async with one.claim(CTX, SELF, VERSION) as claim:
        with pytest.raises(MigrationBusy):
            async with two.claim(CTX, SELF, VERSION):
                pytest.fail("duplicate migration admitted")
        for ctx, target, version in [
            (CTX, PEER, VERSION),
            (
                RequestContext(UserIdentifier("test", "bob"), Role.USER),
                SELF.replace("alice", "bob"),
                VERSION,
            ),
            (RequestContext(UserIdentifier("other", "alice"), Role.USER), SELF, VERSION),
            (CTX, SELF, "flatten_v3"),
        ]:
            async with two.claim(ctx, target, version) as other:
                assert other.attempts == 1
                await other.finish()
        await claim.finish()


async def test_crashed_failed_and_cancelled_attempts_share_a_persistent_budget(fs):
    path = MigrationStateStore._path(CTX, SELF, VERSION)
    # Simulate a worker exiting after publishing its running record.
    await fs._async_agfs.ensure_parent_dirs(path)
    await fs._async_agfs.write(path, b'{"status":"running","attempts":1}')
    for attempt, error in [(2, OSError), (3, asyncio.CancelledError)]:
        with pytest.raises(error):
            async with MigrationStateStore(fs).claim(CTX, SELF, VERSION) as claim:
                assert claim.attempts == attempt
                raise error()
        assert json.loads(await fs._async_agfs.read(path))["status"] == "failed"
    with pytest.raises(MigrationExhausted):
        async with MigrationStateStore(fs).claim(CTX, SELF, VERSION):
            pytest.fail("exhausted migration admitted")
    assert not await fs._async_agfs.pathlock_is_locked(path)


async def test_lost_lease_rejects_apply(fs, monkeypatch):
    async with MigrationStateStore(fs).claim(CTX, SELF, VERSION) as claim:
        monkeypatch.setattr(fs._async_agfs, "pathlock_refresh", AsyncMock(return_value="lost"))
        with pytest.raises(MigrationBusy):
            await claim.check_lease()


async def test_receipt_survives_backend_restart(tmp_path):
    for first in (True, False):
        client = _client(tmp_path)
        try:
            store = MigrationStateStore(SimpleNamespace(_async_agfs=AsyncAGFSClient(client)))
            async with store.claim(CTX, SELF, VERSION) as state:
                if first:
                    await state.finish()
                else:
                    assert state is None
        finally:
            client.close()


async def test_crash_after_write_boundary_retains_snapshot_for_review(fs):
    store = MigrationStateStore(fs)
    async with store.claim(CTX, SELF, VERSION) as claim:
        await claim.before_write("task1", "snap1", [SELF + "/item.md"])
        path = store._path(CTX, SELF, VERSION)
        interrupted = json.loads(await fs._async_agfs.read(path))
    # Simulate a hard stop with no opportunity to run cleanup.
    await fs._async_agfs.write(path, json.dumps(interrupted).encode())
    for _ in range(2):
        with pytest.raises(MigrationBlocked):
            async with store.claim(CTX, SELF, VERSION):
                pytest.fail("An unverified write must block subsequent versions")
    record = json.loads(await fs._async_agfs.read(path))
    assert record["status"] == "needs_review"
    assert record["review_reason"] == "unverified_write"
    assert record["snapshot_oid"] == "snap1"
    assert record["review"] == [SELF + "/item.md"]
