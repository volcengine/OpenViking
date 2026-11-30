# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

import asyncio
from unittest.mock import AsyncMock, Mock, call

import pytest

from openviking.scheduling.expiry.api import (
    SNAPSHOT_GC_ITEM_TYPE,
    CallbackRequest,
    CallbackStatus,
    ItemIdentity,
)
from openviking.scheduling.expiry.config import ExpiryConfig
from openviking.scheduling.expiry.keys import encode_item_id
from openviking.scheduling.expiry.runtime import ExpiryRuntime, ExpiryRuntimeRoles
from openviking.scheduling.expiry.snapshot_gc import SnapshotGcExpiry


async def test_snapshot_gc_reports_one_identity_per_account(monkeypatch):
    runtime = ExpiryRuntime(
        ExpiryConfig(service_name="test"),
        cache_runtime=Mock(),
        roles=ExpiryRuntimeRoles(report=True),
    )
    submit = AsyncMock()
    monkeypatch.setattr(runtime.scheduler, "report", submit)
    report = runtime.install_snapshot_gc(Mock())
    binding = runtime._registry.get(SNAPSHOT_GC_ITEM_TYPE)
    assert binding.options.concurrency == 1
    assert binding.options.max_attempts is None
    await report("acct", 900)
    registration = submit.await_args.args[0]
    assert registration.identity == ItemIdentity(SNAPSHOT_GC_ITEM_TYPE, "acct", "system", "gc")
    assert registration.due_at_ms == 901000


async def test_cancelled_callback_settles_scan_before_redelivery():
    identity = ItemIdentity(SNAPSHOT_GC_ITEM_TYPE, "acct", "system", "gc")
    item = encode_item_id(identity)
    entered, release = asyncio.Event(), asyncio.Event()

    async def scan(method, *, account):
        assert (method, account) == ("git_gc", "acct")
        entered.set()
        await release.wait()
        return {"skipped": None}

    store = Mock(snapshot_gc=AsyncMock(side_effect=[123, 0, 0]))
    agfs = Mock(run=AsyncMock(side_effect=scan))
    handler = SnapshotGcExpiry(Mock(), store, 1, agfs)
    task = asyncio.create_task(handler.handle(CallbackRequest(identity)))
    await entered.wait()
    task.cancel()
    release.set()
    with pytest.raises(asyncio.CancelledError):
        await task
    assert (await handler.handle(CallbackRequest(identity))).status == CallbackStatus.COMPLETED
    agfs.run.assert_awaited_once()
    assert store.snapshot_gc.await_args_list == [
        call(0, item, "begin"),
        call(0, item, "complete", 123),
        call(0, item, "begin"),
    ]
