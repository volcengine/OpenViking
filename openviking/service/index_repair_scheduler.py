# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""One serial producer per instance, with durable leases and no leader."""

from __future__ import annotations

import asyncio
import logging
import random
from collections import Counter
from typing import Awaitable, Callable
from uuid import uuid4

from openviking.service.index_repair_store import (
    RepairItem,
    RepairStatus,
    RepairStore,
    RepairUpdate,
)
from openviking_cli.utils.config.index_repair_config import IndexRepairConfig

logger = logging.getLogger(__name__)


class RepairLeaseLost(RuntimeError):
    """Stop admitting writes once an attempt no longer owns its repair lease."""


def retry_delay(item: RepairItem, config: IndexRepairConfig) -> float:
    # Bound before exponentiation even after months of a persistent outage.
    ceiling = min(
        config.retry_max_seconds,
        config.retry_base_seconds * (2 ** min(item.consecutive_failures, 20)),
    )
    return random.uniform(ceiling / 2, ceiling)


class IndexRepairScheduler:
    """Dispatch one claimed task and await its consumer before claiming another.

    The consumer owns start_attempt and strict verification/CAS completion.
    The producer renews the lease, including while the task is still queued.
    A process crash leaves durable work and a reclaimable lease.
    """

    def __init__(
        self,
        store: RepairStore,
        config: IndexRepairConfig,
        dispatch_and_wait: Callable[[RepairItem], Awaitable[None]],
    ):
        self.store = store
        self.config = config
        self._dispatch_and_wait = dispatch_and_wait
        self.owner = uuid4().hex
        self._stop = asyncio.Event()
        self._task: asyncio.Task | None = None
        self._serial = asyncio.Lock()
        self.counters: Counter[str] = Counter()

    async def start(self):
        if self._task is not None or not self.config.enabled:
            return
        self._stop.clear()
        self._task = asyncio.create_task(self._run(), name="index-repair")

    async def stop(self):
        self._stop.set()
        if self._task is not None:
            # Consumers must remain alive while their current protected attempt drains.
            await asyncio.shield(self._task)
            self._task = None

    async def _wait(self, seconds: float):
        try:
            await asyncio.wait_for(self._stop.wait(), timeout=seconds)
        except asyncio.TimeoutError:
            pass

    async def _run(self):
        idle_rounds = 0
        while not self._stop.is_set():
            try:
                claimed = await self.run_once()
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                self.counters["scheduler_errors"] += 1
                logger.error("Index repair scheduling failed error_type=%s", type(exc).__name__)
                claimed = False
            idle_rounds = 0 if claimed else min(idle_rounds + 1, 4)
            await self._wait(self.config.dispatch_interval_seconds * 2**idle_rounds)

    async def _heartbeat(self, item, done):
        while True:
            try:
                await asyncio.wait_for(done.wait(), timeout=self.config.heartbeat_seconds)
                return
            except asyncio.TimeoutError:
                pass
            if (
                await self.store.renew_lease(item, lease_seconds=self.config.lease_seconds)
                is not RepairUpdate.APPLIED
            ):
                raise RepairLeaseLost("Repair attempt lease no longer belongs to this producer")
            self.counters["lease_renewals"] += 1

    async def run_once(self) -> bool:
        if not self.config.enabled:
            return False
        async with self._serial:
            stages = (
                ("embedding", "semantic_file", "semantic_directory")
                if self.config.semantic_repair_enabled
                else ("embedding",)
            )
            item = await self.store.claim_due(
                self.owner, lease_seconds=self.config.lease_seconds, stages=stages
            )
            if item is None:
                return False
            self.counters["claimed"] += 1
            done = asyncio.Event()
            heartbeat = asyncio.create_task(self._heartbeat(item, done))

            async def dispatch_attempt():
                await self._dispatch_and_wait(item)

            dispatch = asyncio.create_task(dispatch_attempt())
            try:
                # Lease loss is observable immediately, but an admitted consumer owns
                # its path lock and must independently fence every new submission.
                finished, _ = await asyncio.wait(
                    (heartbeat, dispatch), return_when=asyncio.FIRST_COMPLETED
                )
                if heartbeat in finished:
                    await heartbeat
                await dispatch
            except asyncio.CancelledError:
                # Cancel only the producer's wait, never an irreversible consumer write.
                dispatch.cancel()
                await asyncio.gather(dispatch, return_exceptions=True)
                raise
            except Exception as exc:
                if isinstance(exc, RepairLeaseLost):
                    self.counters["lease_lost"] += 1
                    dispatch.cancel()
                    await asyncio.gather(dispatch, return_exceptions=True)
                else:
                    self.counters["dispatch_errors"] += 1
                    await self.store.finish_attempt(
                        item,
                        status=RepairStatus.RETRY_WAIT,
                        reason="dispatch_unavailable",
                        retry_seconds=retry_delay(item, self.config),
                    )
                logger.info("Index repair attempt delayed error_type=%s", type(exc).__name__)
            finally:
                done.set()
                # Always retrieve the heartbeat exception, including concurrent completion.
                await asyncio.gather(heartbeat, return_exceptions=True)
            return True
