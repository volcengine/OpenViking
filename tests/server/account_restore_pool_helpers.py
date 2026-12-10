# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Real-database account restore contracts for independent lock pools."""

import asyncio

import pytest

from openviking.server.identity import RequestContext, Role
from openviking.storage.ovpack.accounts import AccountRestore
from openviking_cli.session.user_id import UserIdentifier


async def assert_small_pool_restore(manager, pool_size, concurrent):
    store = manager._store
    assert store._engine.pool.size() == pool_size
    assert store._restore_lock_engine.pool.size() == 2
    snapshot = {
        "version": 1,
        "account_id": "source",
        "users": [{"user_id": "restored", "role": "user", "frozen_files": []}],
        "groups": [],
    }
    accounts = [f"target{i}" for i in range(concurrent)]
    for account in accounts:
        await manager.create_account(account, "admin")
    entered, ready = 0, asyncio.Event()

    async def before_write():
        nonlocal entered
        entered += 1
        if entered >= min(concurrent, 2):
            ready.set()
        await ready.wait()

    def restore(account, before_write=None):
        ctx = RequestContext(user=UserIdentifier(account, "admin"), role=Role.ROOT)
        return AccountRestore(manager, ctx, snapshot, before_write=before_write).restore()

    await asyncio.wait_for(
        asyncio.gather(*(restore(account, before_write) for account in accounts)), 15
    )
    for account in accounts:
        assert (await manager.export_account_state(account))["users"]["restored"]["role"] == "user"

    # Cancellation while holding a lock must leave capacity for a complete retry.
    await manager.create_account("cancelled", "admin")
    entered_cancel = asyncio.Event()

    async def block_write():
        entered_cancel.set()
        await asyncio.Event().wait()

    task = asyncio.create_task(restore("cancelled", block_write))
    try:
        await asyncio.wait_for(entered_cancel.wait(), 5)
    finally:
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
    await asyncio.wait_for(restore("cancelled"), 5)
    assert "restored" in (await manager.export_account_state("cancelled"))["users"]
    assert store._engine.pool.checkedout() == 0
    assert store._restore_lock_engine.pool.checkedout() == 0
