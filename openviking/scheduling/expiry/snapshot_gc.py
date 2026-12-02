# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Account-scoped scheduling for snapshot garbage collection."""

from __future__ import annotations

from typing import TYPE_CHECKING

from openviking.service.task_tracker_concurrency import run_to_completion

from .api import (
    SNAPSHOT_GC_ITEM_TYPE,
    CallbackRequest,
    CallbackResult,
    CallbackStatus,
    ExpiryRegistration,
    ExpiryScheduler,
    ItemIdentity,
)
from .cache_runtime_store import CacheRuntimeExpiryStore
from .keys import encode_item_id, shard_for

if TYPE_CHECKING:
    from openviking.pyagfs.async_client import AsyncAGFSClient


class SnapshotGcExpiry:
    def __init__(
        self,
        scheduler: ExpiryScheduler,
        store: CacheRuntimeExpiryStore,
        shard_count: int,
        agfs: AsyncAGFSClient,
    ) -> None:
        self._scheduler = scheduler
        self._store = store
        self._shard_count = shard_count
        self._agfs = agfs

    async def report(self, account: str, reclaim_after: int) -> None:
        # Tombstones have second precision and GC uses a strict cutoff.
        await self._scheduler.report(
            ExpiryRegistration(
                ItemIdentity(SNAPSHOT_GC_ITEM_TYPE, account, "system", "gc"),
                due_at_ms=(reclaim_after + 1) * 1000,
                timeout_seconds=3600,
            )
        )

    async def handle(self, request: CallbackRequest) -> CallbackResult:
        item = encode_item_id(request.identity)
        shard = shard_for(item, self._shard_count)
        started = await self._store.snapshot_gc(shard, item, "begin")
        if not started:
            return CallbackResult(CallbackStatus.COMPLETED, "deferred_or_idle")

        # A native scan outlives Python cancellation. Finish its cooldown write
        # before allowing a timeout to return the claim for retry.
        async def collect() -> None:
            try:
                report = await self._agfs.run("git_gc", account=request.identity.account_id)
                if report["skipped"]:
                    raise RuntimeError(f"Snapshot GC skipped: {report['skipped']}")
            except Exception:
                await self._store.snapshot_gc(shard, item, "failed", started)
                raise
            await self._store.snapshot_gc(shard, item, "complete", started)

        await run_to_completion(collect)
        return CallbackResult(CallbackStatus.COMPLETED, "collected")
