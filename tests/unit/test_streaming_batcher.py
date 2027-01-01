# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

import asyncio
from contextvars import ContextVar

import pytest

from openviking.service.task.work_index import bind_task_context, get_task_context
from openviking.session.memory.utils.streaming_batcher import (
    StreamingBatcher,
    StreamingBatcherConfig,
)


class _NewestWaiterFirstLock:
    """Test-only lock that lets the test force an adversarial waiter order."""

    def __init__(self) -> None:
        self._locked = False
        self._waiters: list[asyncio.Future[None]] = []

    def locked(self) -> bool:
        return self._locked

    @property
    def waiter_count(self) -> int:
        return sum(not waiter.done() for waiter in self._waiters)

    async def acquire(self) -> bool:
        if not self._locked and not self._waiters:
            self._locked = True
            return True
        waiter = asyncio.get_running_loop().create_future()
        self._waiters.append(waiter)
        try:
            await waiter
        except asyncio.CancelledError:
            self._waiters.remove(waiter)
            if not self._locked:
                self._wake_newest_waiter()
            raise
        self._waiters.remove(waiter)
        self._locked = True
        return True

    def release(self) -> None:
        if not self._locked:
            raise RuntimeError("lock is not acquired")
        self._locked = False
        self._wake_newest_waiter()

    def _wake_newest_waiter(self) -> None:
        while self._waiters:
            waiter = self._waiters[-1]
            if not waiter.done():
                waiter.set_result(None)
                return
            self._waiters.pop()

    async def __aenter__(self) -> "_NewestWaiterFirstLock":
        await self.acquire()
        return self

    async def __aexit__(self, _exc_type: object, _exc: object, _tb: object) -> None:
        self.release()


async def _wait_for_waiters(lock: _NewestWaiterFirstLock, expected: int) -> None:
    for _ in range(100):
        if lock.waiter_count == expected:
            return
        await asyncio.sleep(0)
    raise AssertionError(f"expected {expected} waiters, got {lock.waiter_count}")


@pytest.mark.asyncio
@pytest.mark.parametrize("buffered", [False, True])
@pytest.mark.parametrize("fail", [False, True])
async def test_submit_cancellation_waits_for_actual_batch_completion(buffered, fail):
    entered = asyncio.Event()
    release = asyncio.Event()
    finished = asyncio.Event()
    reasons = []

    async def process_batch(items, reason):
        reasons.append(reason)
        entered.set()
        await release.wait()
        finished.set()
        if fail:
            raise OSError("apply failed")
        return items

    batcher = StreamingBatcher(
        name="cancellation-test",
        process_batch=process_batch,
        config=StreamingBatcherConfig(
            max_items_per_batch=8 if buffered else 1,
            max_wait_seconds=60,
        ),
    )
    submit = asyncio.create_task(batcher.submit("item"))
    close = None
    try:
        if buffered:
            await asyncio.sleep(0)
            assert await batcher.get_buffered_item_count() == 1
        else:
            await asyncio.wait_for(entered.wait(), 1)
        submit.cancel()
        await asyncio.sleep(0)
        if buffered:
            assert not entered.is_set()
            assert await batcher.get_buffered_item_count() == 1
            close = asyncio.create_task(batcher.close())
        await asyncio.wait_for(entered.wait(), 1)
        assert reasons == ["close" if buffered else "count"]
        await asyncio.sleep(0)
        submit.cancel()  # Repeated cancellation cannot release the batch early.
        await asyncio.sleep(0)
        assert not submit.done()
        assert not finished.is_set()
        release.set()
        with pytest.raises(asyncio.CancelledError):
            await asyncio.wait_for(submit, 1)
        assert finished.is_set()
    finally:
        release.set()
        await asyncio.gather(submit, close or batcher.close(), return_exceptions=True)
        await batcher.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("close", [False, True])
async def test_flush_cancellation_stops_processing_and_settles_submit(close):
    entered = asyncio.Event()
    release = asyncio.Event()
    writes = []

    async def process_batch(items, reason):
        entered.set()
        await release.wait()
        writes.extend(items)
        return items

    batcher = StreamingBatcher(
        name="flush-cancellation-test",
        process_batch=process_batch,
        config=StreamingBatcherConfig(max_wait_seconds=60),
    )
    submit = asyncio.create_task(batcher.submit("item"))
    flush = None
    try:
        await asyncio.sleep(0)
        assert await batcher.get_buffered_item_count() == 1
        flush = asyncio.create_task(batcher.close() if close else batcher.flush("manual"))
        await asyncio.wait_for(entered.wait(), 1)
        flush.cancel()
        with pytest.raises(asyncio.CancelledError):
            await asyncio.wait_for(flush, 1)
        with pytest.raises(asyncio.CancelledError):
            await asyncio.wait_for(submit, 1)
        release.set()
        await asyncio.sleep(0)
        assert writes == []
        assert await batcher.get_buffered_item_count() == 0
    finally:
        release.set()
        await asyncio.gather(
            submit, *([flush] if flush is not None else []), return_exceptions=True
        )
        await batcher.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("close", [False, True])
@pytest.mark.parametrize("fail", [False, True])
async def test_explicit_flush_detaches_shared_batch_context(close, fail):
    trace = ContextVar[str | None]("batch_trace", default=None)
    seen = []

    async def process_batch(items, reason):
        seen.append((get_task_context(), trace.get(), items, reason))
        if fail:
            raise ValueError("batch failed")
        return ",".join(items)

    batcher = StreamingBatcher(
        name="explicit-context-test",
        process_batch=process_batch,
        config=StreamingBatcherConfig(max_wait_seconds=60),
    )
    submit = asyncio.create_task(batcher.submit("item"))
    try:
        await asyncio.sleep(0)
        assert await batcher.get_buffered_item_count() == 1
        token = trace.set("caller-trace")
        try:
            with bind_task_context("flush-caller", "account", "user"):
                owner = get_task_context()
                operation = batcher.close() if close else batcher.flush("manual")
                if fail:
                    with pytest.raises(ValueError, match="batch failed") as error:
                        await operation
                    result = error.value
                else:
                    result = await operation
                assert get_task_context() is owner
                assert trace.get() == "caller-trace"
        finally:
            trace.reset(token)
        submitted = await asyncio.gather(submit, return_exceptions=True)
        if fail:
            assert submitted[0] is result
        else:
            assert result == "item"
            assert submitted == ["item"]
        assert seen == [(None, "caller-trace", ["item"], "close" if close else "manual")]
    finally:
        await batcher.close()


@pytest.mark.asyncio
async def test_timer_flush_runs_without_submitter_context():
    seen_task_ids: list[str | None] = []

    async def process_batch(items: list[str], _reason: str) -> str:
        context = get_task_context()
        seen_task_ids.append(context.task_id if context is not None else None)
        return ",".join(items)

    batcher = StreamingBatcher(
        name="context-test",
        process_batch=process_batch,
        config=StreamingBatcherConfig(
            max_items_per_batch=10,
            max_wait_seconds=0.01,
            timer_check_interval_seconds=0.001,
        ),
    )
    with bind_task_context("first-task", "account", "user"):
        assert await asyncio.wait_for(batcher.submit("first"), timeout=1) == "first"

    assert await asyncio.wait_for(batcher.submit("second"), timeout=1) == "second"
    await batcher.close()

    assert seen_task_ids == [None, None]


@pytest.mark.asyncio
async def test_count_flush_runs_without_last_submitter_context():
    seen_task_ids: list[str | None] = []

    async def process_batch(items: list[str], _reason: str) -> str:
        context = get_task_context()
        seen_task_ids.append(context.task_id if context is not None else None)
        return ",".join(items)

    batcher = StreamingBatcher(
        name="context-test",
        process_batch=process_batch,
        config=StreamingBatcherConfig(
            max_items_per_batch=2,
            max_wait_seconds=10,
            timer_check_interval_seconds=1,
        ),
    )
    with bind_task_context("first-task", "account", "user"):
        first = asyncio.create_task(batcher.submit("first"))
    await asyncio.sleep(0)
    assert await batcher.get_buffered_item_count() == 1

    with bind_task_context("last-task", "account", "user"):
        second = asyncio.create_task(batcher.submit("second"))

    assert await asyncio.wait_for(first, timeout=1) == "first,second"
    assert await asyncio.wait_for(second, timeout=1) == "first,second"
    await batcher.close()

    assert seen_task_ids == [None]


@pytest.mark.asyncio
async def test_close_waits_for_in_flight_timer_flush():
    started = asyncio.Event()
    finish = asyncio.Event()

    async def process_batch(items: list[str], _reason: str) -> str:
        started.set()
        await finish.wait()
        return ",".join(items)

    batcher = StreamingBatcher(
        name="test",
        process_batch=process_batch,
        config=StreamingBatcherConfig(
            max_items_per_batch=10,
            max_wait_seconds=0.01,
            timer_check_interval_seconds=0.001,
        ),
    )
    submit = asyncio.create_task(batcher.submit("item"))
    await asyncio.wait_for(started.wait(), timeout=1)

    close = asyncio.create_task(batcher.close())
    await asyncio.sleep(0)
    finish.set()

    assert await asyncio.wait_for(submit, timeout=1) == "item"
    assert await asyncio.wait_for(close, timeout=1) is None


@pytest.mark.asyncio
async def test_close_drains_failing_timer_flush_without_unhandled_task():
    started = asyncio.Event()
    finish = asyncio.Event()
    unhandled: list[dict[str, object]] = []
    loop = asyncio.get_running_loop()
    previous_handler = loop.get_exception_handler()

    async def process_batch(_items: list[str], _reason: str) -> str:
        started.set()
        await finish.wait()
        raise RuntimeError("boom")

    batcher = StreamingBatcher(
        name="failing-test",
        process_batch=process_batch,
        config=StreamingBatcherConfig(
            max_items_per_batch=10,
            max_wait_seconds=0.01,
            timer_check_interval_seconds=0.001,
        ),
    )
    loop.set_exception_handler(lambda _loop, context: unhandled.append(context))
    try:
        submit = asyncio.create_task(batcher.submit("item"))
        await asyncio.wait_for(started.wait(), timeout=1)

        close = asyncio.create_task(batcher.close())
        await asyncio.sleep(0)
        finish.set()

        with pytest.raises(RuntimeError, match="boom"):
            await asyncio.wait_for(submit, timeout=1)
        assert await asyncio.wait_for(close, timeout=1) is None
        await asyncio.sleep(0)

        assert submit.done()
        assert close.done()
        assert unhandled == []
    finally:
        loop.set_exception_handler(previous_handler)


@pytest.mark.asyncio
async def test_submit_rejected_without_hanging_when_close_wins_buffer_lock_race(monkeypatch):
    process_calls = []

    async def process_batch(items: list[str], reason: str) -> str:
        process_calls.append((items, reason))
        return ",".join(items)

    batcher = StreamingBatcher(
        name="race-test",
        process_batch=process_batch,
        config=StreamingBatcherConfig(
            max_items_per_batch=10,
            max_wait_seconds=60,
            timer_check_interval_seconds=60,
        ),
    )
    lock = _NewestWaiterFirstLock()
    await lock.acquire()
    monkeypatch.setattr(batcher, "_buffer_lock", lock)
    submit = None
    close = None
    try:
        submit = asyncio.create_task(batcher.submit("late"))
        await _wait_for_waiters(lock, 1)

        close = asyncio.create_task(batcher.close())
        await _wait_for_waiters(lock, 2)
        lock.release()

        await asyncio.wait_for(close, timeout=1)
        done, pending = await asyncio.wait({submit}, timeout=0.2)
        if pending:
            submit.cancel()
            done, pending = await asyncio.wait({submit}, timeout=0.2)

        assert not pending, "submit hung after close won the buffer-lock race"
        with pytest.raises(RuntimeError, match="race-test is closed"):
            await submit

        assert batcher._buffer == []
        assert batcher._timer_task is None
        with pytest.raises(RuntimeError, match="race-test is closed"):
            await batcher.submit("after-close")
        assert batcher._buffer == []
        assert batcher._timer_task is None
        assert process_calls == []
    finally:
        if lock.locked():
            lock.release()
        if close is not None:
            if not close.done():
                close.cancel()
            await asyncio.gather(close, return_exceptions=True)
        if submit is not None:
            if not submit.done():
                submit.cancel()
                if batcher._buffer:
                    await batcher.flush("cleanup")
            await asyncio.gather(submit, return_exceptions=True)
