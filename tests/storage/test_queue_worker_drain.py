# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Exercise the original single and concurrent consumers during shutdown."""

import asyncio
import threading
import time

import pytest

from openviking.storage.queuefs.process_result import ProcessResult
from openviking.storage.queuefs.queue_manager import QueueManager
from openviking_cli.utils.config.queue_worker_config import QueueWorkersConfig


@pytest.mark.parametrize("concurrent", [1, 2])
@pytest.mark.parametrize("finish", [False, True])
def test_shutdown_keeps_unclaimed_work_and_waits_for_handler_cleanup(concurrent, finish):
    manager = QueueManager(object(), drain_timeout_seconds=0.05)
    manager._poll_interval = 0.001
    started, release = threading.Event(), threading.Event()
    events = []

    class Queue:
        name = "drain"
        pending = [{"id": str(i)} for i in range(concurrent + 1)]
        running = 0

        def has_dequeue_handler(self):
            return True

        async def size(self):
            return len(self.pending)

        async def dequeue_raw(self):
            return self.pending.pop(0) if self.pending else None

        async def process_dequeued(self, data):
            self.running += 1
            if self.running == concurrent:
                started.set()
            try:
                while not release.is_set():
                    await asyncio.sleep(0.001)
                events.append(("processed", data["id"]))
                return ProcessResult.success()
            except asyncio.CancelledError:
                events.append(("cancelled", data["id"]))
                raise
            finally:
                await asyncio.sleep(0.01)
                events.append(("exited", data["id"]))

        async def settle_dequeued(self, data, result):
            events.append(("settled", data["id"]))

        async def dequeue(self):
            data = await self.dequeue_raw()
            result = await self.process_dequeued(data)
            await self.settle_dequeued(data, result)
            return data

    queue = Queue()
    stop = threading.Event()
    thread = threading.Thread(target=manager._queue_worker_loop, args=(queue, stop, concurrent))
    manager._queue_threads[queue.name] = thread
    manager._queue_stop_events[queue.name] = stop
    thread.start()
    timer = None
    try:
        assert started.wait(1)
        if finish:
            timer = threading.Timer(0.01, release.set)
            timer.start()
        manager.stop_workers()
        assert not thread.is_alive()
        assert queue.pending == [{"id": str(concurrent)}]
        for i in range(concurrent):
            assert [event for event, msg_id in events if msg_id == str(i)] == (
                ["processed", "exited", "settled"] if finish else ["cancelled", "exited"]
            )
    finally:
        release.set()
        stop.set()
        if timer is not None:
            timer.cancel()
        thread.join(timeout=1)
        manager.stop_workers()


async def test_worker_observing_stop_late_does_not_restart_drain_budget():
    manager = QueueManager(object(), drain_timeout_seconds=60)
    manager._shutdown_deadline = time.monotonic() - 1
    manager._poll_interval = 0.001
    stop = threading.Event()
    cancelled = asyncio.Event()

    class Queue:
        name = "late"

        def has_dequeue_handler(self):
            return True

        async def dequeue_raw(self):
            return {"id": "active"}

        async def process_dequeued(self, data):
            stop.set()
            try:
                await asyncio.Event().wait()
            finally:
                cancelled.set()

    await asyncio.wait_for(manager._worker_async_concurrent(Queue(), stop, 1), 1)
    assert cancelled.is_set()


@pytest.mark.parametrize("concurrent", [1, 2])
def test_failed_cleanup_keeps_dependencies_until_worker_really_exits(concurrent):
    manager = QueueManager(object(), drain_timeout_seconds=0)
    manager._poll_interval = 0.001
    started, cleaning, release = threading.Event(), threading.Event(), threading.Event()
    stop = threading.Event()

    class Queue:
        name = "cleanup"
        pending = True

        def has_dequeue_handler(self):
            return True

        async def size(self):
            return int(self.pending)

        async def dequeue_raw(self):
            if not self.pending:
                return None
            self.pending = False
            return {"id": "active"}

        async def process_dequeued(self, data):
            started.set()
            try:
                await asyncio.Event().wait()
            finally:
                cleaning.set()
                while not release.is_set():
                    await asyncio.sleep(0.001)

        async def dequeue(self):
            await self.process_dequeued(await self.dequeue_raw())

    queue = Queue()
    manager._queues[queue.name] = queue
    thread = threading.Thread(target=manager._queue_worker_loop, args=(queue, stop, concurrent))
    manager._queue_threads[queue.name] = thread
    manager._queue_stop_events[queue.name] = stop
    thread.start()
    try:
        assert started.wait(1)
        # 已用完总预算后仍有清理在执行，不能关闭其队列或丢弃线程。
        manager._shutdown_deadline = time.monotonic() - 11
        with pytest.raises(RuntimeError, match="Queue workers did not stop"):
            manager.stop_workers()
        assert cleaning.wait(1)
        with pytest.raises(RuntimeError, match="Queue workers did not stop"):
            manager.stop_workers()
        assert manager._queues[queue.name] is queue
        assert manager._queue_threads[queue.name] is thread
    finally:
        release.set()
        stop.set()
        thread.join(timeout=1)
        manager.stop_workers()


@pytest.mark.parametrize("value", [-1, float("inf"), float("nan"), 86401])
def test_worker_drain_budget_rejects_invalid_values(value):
    with pytest.raises(ValueError):
        QueueWorkersConfig(drain_timeout_seconds=value)


def test_default_worker_budget_preserves_five_seconds():
    assert QueueWorkersConfig().drain_timeout_seconds == 5
