# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Short-lived host measurements for requests whose response headers never reached the host."""

import asyncio
import contextlib
import logging
import os
import re

import orjson

from . import host_metrics

logger = logging.getLogger(__name__)
HEADER = "x-openviking-metric-recovery"
SCOPE = re.compile(r"[a-f0-9]{64}")
PREFIX = "ov:metrics:gateway:fact:v1:"
TTL_SECONDS = 900


class RecoveryWriter:
    """Only immutable, allowlisted measurements enter this queue. No request objects."""

    def __init__(self, client, capacity=1024):
        self.client = client
        self.queue = asyncio.Queue(maxsize=capacity)
        self.dropped = self.failed = 0

    def offer(self, record):
        scope = record.recovery_scope
        if not (scope and record.host_metrics and record.metrics.get("metric_attempt")):
            return
        try:
            encoded = host_metrics.encode(record)
            if len(encoded) > 2048:
                raise ValueError("measurement too large")
            self.queue.put_nowait((scope, orjson.dumps({"scope": scope, "metrics": encoded})))
        except Exception:
            self.dropped += 1
            if self.dropped == 1 or self.dropped % 100 == 0:
                logger.warning("Gateway recovery measurements dropped: %d", self.dropped)

    async def run(self):
        while True:
            scope, data = await self.queue.get()
            try:
                for delay in (0, 0.05, 0.2):
                    if delay:
                        await asyncio.sleep(delay)
                    try:
                        await asyncio.wait_for(
                            self.client.set(PREFIX + scope, data, ex=TTL_SECONDS, nx=True), 0.5
                        )
                        break
                    except Exception:
                        continue
                else:
                    self.failed += 1
                    if self.failed == 1 or self.failed % 100 == 0:
                        logger.warning("Gateway recovery writes failed: %d", self.failed)
            finally:
                self.queue.task_done()


@contextlib.asynccontextmanager
async def recovery_writer(app):
    """The optional Redis account only needs SET on the dedicated fact prefix."""
    url = os.getenv("OPENVIKING_GATEWAY_METRIC_REDIS_URL")
    if not url or not app.state.config.trusted_host_headers:
        yield
        return
    try:
        from redis.asyncio import Redis

        client = Redis.from_url(url, socket_timeout=0.4, socket_connect_timeout=0.4)
    except Exception:
        logger.warning("Gateway metric recovery disabled: Redis client unavailable")
        yield
        return
    writer = RecoveryWriter(client)
    app.state.metric_recovery = writer
    workers = [asyncio.create_task(writer.run()) for _ in range(2)]
    try:
        yield
    finally:
        app.state.metric_recovery = None
        try:
            await asyncio.wait_for(writer.queue.join(), 2)
        except asyncio.TimeoutError:
            logger.warning("Gateway metric recovery stopped with pending writes")
        finally:
            for task in workers:
                task.cancel()
            await asyncio.gather(*workers, return_exceptions=True)
            with contextlib.suppress(Exception):
                await client.aclose()
