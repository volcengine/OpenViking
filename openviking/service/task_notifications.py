# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Best-effort Redis hints; Task/Work stores remain the source of truth."""

from __future__ import annotations

import asyncio
import hashlib
import json
from typing import Any, Callable
from uuid import uuid4

from openviking.server.account_stores.redis_client import RedisClientHandle, create_redis_client
from openviking.server.account_stores.redis_runtime import RedisRuntime, wait_redis_cleanup
from openviking_cli.utils.config.agfs_config import RedisCacheConfig
from openviking_cli.utils.logger import get_logger

logger = get_logger(__name__)
NotificationCallback = Callable[[str, str | None, str | None, bool], None]


class RedisTaskNotifications:
    """Own Pub/Sub connections on a private loop, usable by queue worker loops.

    One service channel keeps subscription count bounded. Messages contain only
    hashed identifiers and a hint kind, never results, errors or credentials.
    Lost messages, failed publishes and reconnect gaps are covered by tracker
    polling. Receiving a hint never republishes it.
    """

    def __init__(
        self,
        params: dict[str, Any],
        service_name: str,
        *,
        publish_timeout_ms: int = 10000,
        hint_ttl_ms: int = 30000,
    ) -> None:
        if publish_timeout_ms <= 0 or hint_ttl_ms <= 0:
            raise ValueError("Notification publish timeout and hint TTL must be positive")
        self._params = dict(params)
        self._publish_timeout = publish_timeout_ms / 1000
        self._hint_ttl = hint_ttl_ms / 1000
        self._channel = f"openviking:task-notifications:{self.token(service_name)}"
        self._origin = uuid4().hex
        self._runtime = RedisRuntime()
        self._handle: RedisClientHandle | None = None
        self._subscription_handle: RedisClientHandle | None = None
        self._subscribe_timeout = 0.0
        self._listener: asyncio.Task[None] | None = None
        self._publisher: asyncio.Task[None] | None = None
        self._pending: asyncio.Queue[tuple[float, str]] | None = None
        self._ready: asyncio.Event | None = None
        self._callback: NotificationCallback | None = None

    @staticmethod
    def token(value: str | None) -> str | None:
        return None if value is None else hashlib.sha256(value.encode()).hexdigest()

    async def start(self, callback: NotificationCallback) -> None:
        async def start_on_loop():
            from redis.asyncio.retry import Retry
            from redis.backoff import NoBackoff

            if self._handle is not None:
                return
            # Validate configuration before acquiring a runtime lease.
            handle = create_redis_client(
                self._params,
                max_connections=1,
            )
            await self._runtime.acquire()
            self._handle = handle
            config = RedisCacheConfig.model_validate(self._params)
            self._subscribe_timeout = (config.connect_timeout_ms + config.command_timeout_ms) / 1000
            self._subscription_handle = create_redis_client(
                self._params,
                max_connections=1,
                socket_timeout=None,
                # Let the listener recreate failed subscriptions under its
                # handshake deadline, including authentication and SUBSCRIBE.
                retry=Retry(NoBackoff(), 0, supported_errors=()),
                retry_on_error=[],
            )
            self._callback = callback
            self._ready = asyncio.Event()
            self._pending = asyncio.Queue(maxsize=1024)
            self._listener = asyncio.create_task(self._listen())
            self._publisher = asyncio.create_task(self._publish_pending())
            try:
                # Confirm SUBSCRIBE before serving waits when Redis is healthy.
                await asyncio.wait_for(self._ready.wait(), 0.25)
            except asyncio.TimeoutError:
                # Redis availability must not block startup. The listener keeps
                # reconnecting while tracker waits remain covered by polling.
                pass

        try:
            await self._runtime.run(start_on_loop)
        except BaseException:
            await wait_redis_cleanup(self.close())
            raise

    async def _listen(self) -> None:
        assert self._subscription_handle is not None and self._ready is not None
        handle = self._subscription_handle
        retry = 0.1
        unavailable = False
        while True:
            try:
                async with handle.client.pubsub() as subscription:

                    async def subscribe():
                        await subscription.subscribe(self._channel)
                        while True:
                            message = await subscription.get_message(
                                ignore_subscribe_messages=False, timeout=None
                            )
                            if message is not None and message["type"] == "subscribe":
                                return

                    await asyncio.wait_for(subscribe(), self._subscribe_timeout)
                    self._ready.set()
                    retry = 0.1
                    unavailable = False
                    while True:
                        # Suspend until data or disconnect; idle subscriptions
                        # have no timer-driven reads or command socket deadline.
                        message = await subscription.get_message(
                            ignore_subscribe_messages=False, timeout=None
                        )
                        if message is None:
                            continue
                        if message["type"] == "subscribe":
                            self._ready.set()
                            retry = 0.1
                            unavailable = False
                        elif message["type"] == "message":
                            self._receive(message["data"])
            except asyncio.CancelledError:
                raise
            except Exception:
                self._ready.clear()
                if not unavailable:
                    logger.warning("Task Redis notifications unavailable; polling remains active")
                    unavailable = True
                await asyncio.sleep(retry)
                retry = min(1.0, retry * 2)

    def _receive(self, data: Any) -> None:
        try:
            if not isinstance(data, (str, bytes)) or len(data) > 1024:
                return
            message = json.loads(data)
            if not isinstance(message, dict) or message.get("origin") == self._origin:
                return
            if message.get("kind") not in ("task", "work"):
                return
            task, account, user = (message.get(key) for key in ("task", "account", "user"))
            if not isinstance(task, str) or len(task) != 64:
                return
            if any(
                value is not None and (not isinstance(value, str) or len(value) != 64)
                for value in (account, user)
            ):
                return
            if self._callback is not None:
                self._callback(task, account, user, message["kind"] == "work")
        except (ValueError, TypeError):
            return

    async def publish(self, task_id, account_id, user_id, *, work: bool = False) -> None:
        async def enqueue_on_loop():
            if self._pending is None:
                return
            message = json.dumps(
                {
                    "origin": self._origin,
                    "kind": "work" if work else "task",
                    "task": self.token(task_id),
                    "account": self.token(account_id),
                    "user": self.token(user_id),
                }
            )
            try:
                self._pending.put_nowait(
                    (asyncio.get_running_loop().time() + self._hint_ttl, message)
                )
            except asyncio.QueueFull:
                # Dropped hints are covered by polling; never add Redis network
                # latency to writes or accumulate an unbounded queue.
                pass

        try:
            await self._runtime.run(enqueue_on_loop)
        except Exception:
            logger.warning("Task notification could not be queued; polling remains active")

    async def _publish_pending(self) -> None:
        assert self._pending is not None and self._handle is not None
        handle, pending = self._handle, self._pending
        loop = asyncio.get_running_loop()
        retry = 0.1
        unavailable = False
        while True:
            expires_at, message = await pending.get()
            try:
                while (remaining := expires_at - loop.time()) > 0:
                    try:
                        await asyncio.wait_for(
                            handle.client.publish(self._channel, message),
                            min(self._publish_timeout, remaining),
                        )
                        retry = 0.1
                        unavailable = False
                        break
                    except Exception:
                        if not unavailable:
                            logger.warning(
                                "Task Redis publish unavailable; retrying while polling remains active"
                            )
                            unavailable = True
                        # Keep the current hint and bounded queue through a
                        # transient outage. Expired hints are safely discarded.
                        await asyncio.sleep(min(retry, max(0, expires_at - loop.time())))
                        retry = min(1.0, retry * 2)
            finally:
                pending.task_done()

    async def close(self) -> None:
        async def close_on_loop():
            if self._handle is None:
                return
            handle, self._handle = self._handle, None
            subscription_handle, self._subscription_handle = self._subscription_handle, None
            pending, self._pending = self._pending, None
            try:
                if pending is not None:
                    try:
                        await asyncio.wait_for(pending.join(), 0.25)
                    except asyncio.TimeoutError:
                        # Bound shutdown even when Redis is unavailable. Unsent
                        # hints may be dropped; peer waiters still poll the store.
                        pass
                tasks = [task for task in (self._listener, self._publisher) if task is not None]
                for task in tasks:
                    task.cancel()
                await asyncio.gather(*tasks, return_exceptions=True)
                try:
                    await handle.close()
                finally:
                    if subscription_handle is not None:
                        await subscription_handle.close()
            finally:
                self._listener = None
                self._publisher = None
                self._pending = None
                self._callback = None
                await self._runtime.release()

        await wait_redis_cleanup(self._runtime.run(close_on_loop))
