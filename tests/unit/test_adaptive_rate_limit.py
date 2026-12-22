# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

import asyncio
import threading
import time

import pytest

from openviking.utils import adaptive_rate_limit
from openviking.utils.adaptive_rate_limit import AdaptiveRateLimiter
from openviking.utils.aimd import AimdState


@pytest.fixture
def clock(monkeypatch):
    class Clock:
        now = 100.0

        def advance(self, seconds):
            self.now += seconds

        def limiter(self, rate=10):
            limiter = AdaptiveRateLimiter(rate)
            monkeypatch.setattr(limiter._condition, "wait", self.advance)
            return limiter

    clock = Clock()
    monkeypatch.setattr(adaptive_rate_limit, "monotonic", lambda: clock.now)
    return clock


def test_capacity_one_and_deadline(clock):
    limiter = clock.limiter()
    first = limiter.acquire(101)
    assert (first.epoch, first.window, first.started_at, first.saturated) == (0, 20, 100, False)
    with pytest.raises(TimeoutError):
        limiter.acquire(100.05)
    clock.advance(20)
    assert not limiter.acquire(clock.now + 1).saturated
    with pytest.raises(TimeoutError):
        limiter.acquire(clock.now + 0.01)


@pytest.mark.parametrize("rate", [0, -1, float("inf"), float("nan")])
def test_invalid_rate(rate):
    with pytest.raises(ValueError):
        AdaptiveRateLimiter(rate)


def test_stale_limits_do_not_repeat_decrease_or_default_cooldown(clock):
    limiter = clock.limiter()
    first = limiter.acquire(101)
    limiter.feedback(first, limited=True)
    assert (limiter.state.limit, limiter.state.epoch, limiter.rate) == (10, 1, 5)
    assert limiter.blocked_until == 101
    clock.advance(0.5)
    limiter.feedback(first, limited=True)
    assert limiter.blocked_until == 101
    assert limiter.state.limit == 10
    limiter.feedback(first, limited=True, retry_after=4)
    assert limiter.blocked_until == 104.5
    clock.advance(1)
    limiter.feedback(first, limited=True, retry_after=4)
    assert limiter.blocked_until == 105.5
    limiter.feedback(first, success=True)
    assert limiter.blocked_until == 105.5
    clock.now = 105.5
    assert not limiter.acquire(106).saturated


@pytest.mark.parametrize("retry_after", [-1, float("nan"), float("inf")])
def test_invalid_retry_after_uses_default_cooldown(clock, retry_after):
    limiter = clock.limiter()
    limiter.feedback(limiter.acquire(101), limited=True, retry_after=retry_after)
    assert limiter.blocked_until == 101


def test_refill_uses_old_rate_before_growth(clock):
    limiter = clock.limiter(20)
    limiter.feedback(limiter.acquire(101), limited=True)
    clock.now = 101
    limiter.acquire(102)
    tickets = [limiter.acquire(104) for _ in range(12)]
    assert tickets[-1].saturated
    clock.advance(0.05)
    limiter.feedback(tickets[-1], success=True)
    assert limiter.state.limit == 11
    assert limiter.state.epoch == 1
    next_ticket = limiter.acquire(104)
    assert next_ticket.started_at == pytest.approx(clock.now)
    assert next_ticket.started_at == pytest.approx(tickets[-1].started_at + 0.05 + 0.5 / 11)


def test_continuous_token_pressure_grows_once_then_revalidates(clock):
    limiter = clock.limiter(20)
    limiter.feedback(limiter.acquire(101), limited=True)
    clock.now = 101
    limiter.acquire(102)
    for _ in range(11):
        ticket = limiter.acquire(104)
    limiter.feedback(ticket, success=True)
    assert (limiter.state.limit, limiter.state.epoch) == (11, 1)
    limiter.feedback(ticket, success=True)
    assert limiter.state.limit == 11
    for _ in range(12):
        ticket = limiter.acquire(105)
    limiter.feedback(ticket, success=True)
    assert (limiter.state.limit, limiter.state.epoch) == (12, 1)


def test_low_rate_recovers_naturally_with_continuous_pressure(clock):
    limiter = clock.limiter(1)
    ticket = limiter.acquire(101)
    while limiter.state.limit > 1:
        limiter.feedback(ticket, limited=True)
        ticket = limiter.acquire(clock.now + 100)
    first = limiter.acquire(clock.now + 100)
    second = limiter.acquire(clock.now + 100)
    assert second.started_at - first.started_at == pytest.approx(20)
    limiter.feedback(second, success=True)
    assert limiter.state.limit == 2


def test_sparse_traffic_and_old_http_success_do_not_grow(clock):
    limiter = clock.limiter()
    limiter.feedback(limiter.acquire(101), limited=True)
    clock.now = 101
    for _ in range(15):
        clock.advance(1)
        ticket = limiter.acquire(clock.now + 2)
        limiter.feedback(ticket, success=True)
    assert limiter.state.limit == 10
    for _ in range(8):
        ticket = limiter.acquire(clock.now + 5)
    clock.advance(2)
    limiter.feedback(ticket, success=True)
    assert limiter.state.limit == 10


def test_gap_in_saturated_sends_restarts_growth_evidence(clock):
    limiter = clock.limiter()
    limiter.feedback(limiter.acquire(101), limited=True)
    clock.now = 101
    for _ in range(8):
        ticket = limiter.acquire(clock.now + 5)
    clock.advance(2)
    limiter.acquire(clock.now + 1)
    ticket = limiter.acquire(clock.now + 1)
    limiter.feedback(ticket, success=True)
    assert limiter.state.limit == 10


def test_cooldown_wait_and_stale_success_do_not_count_as_pressure(clock):
    limiter = clock.limiter()
    old = limiter.acquire(101)
    limiter.feedback(old, limited=True, retry_after=2)
    ticket = limiter.acquire(103)
    assert ticket.started_at == 102 and not ticket.saturated
    limiter.feedback(old, success=True)
    limiter.feedback(ticket, success=True)
    assert limiter.state.limit == 10


def test_stale_reset_clears_waiting_pressure_without_dropping_tokens(clock, monkeypatch):
    limiter = clock.limiter()
    old = limiter.acquire(101)
    limiter.feedback(old, limited=True)
    clock.now = 101
    limiter.acquire(102)
    extended = False

    def wait(delay):
        nonlocal extended
        if not extended:
            extended = True
            limiter.feedback(old, limited=True, retry_after=2)
        clock.advance(delay)

    monkeypatch.setattr(limiter._condition, "wait", wait)
    ticket = limiter.acquire(104)
    assert ticket.started_at == 103
    assert not ticket.saturated
    clock.advance(0.1)
    limiter.feedback(old, limited=True)
    assert limiter.blocked_until == 103
    assert limiter.acquire(104).started_at == pytest.approx(103.2)


def test_old_epoch_success_cannot_confirm_new_pressure(clock):
    limiter = clock.limiter()
    old = limiter.acquire(101)
    limiter.feedback(old, limited=True)
    clock.now = 101
    for _ in range(8):
        ticket = limiter.acquire(105)
    limiter.feedback(old, success=True)
    assert limiter.state.limit == 10
    limiter.feedback(ticket, success=True)
    assert limiter.state.limit == 11


def test_invalid_deadline_fails_without_consuming_token(clock):
    limiter = clock.limiter()
    for deadline in (clock.now, clock.now - 1):
        with pytest.raises(TimeoutError):
            limiter.acquire(deadline)
        assert not limiter._waiters
    assert limiter.acquire(101).started_at == 100


def test_cancelled_sync_waiter_is_removed_and_wakes_immediately():
    limiter = AdaptiveRateLimiter(0.01)
    limiter.acquire(time.monotonic() + 1)
    cancelled = threading.Event()
    outcome = []

    def wait():
        try:
            limiter.acquire(time.monotonic() + 20, cancelled=cancelled)
        except asyncio.CancelledError:
            outcome.append("cancelled")

    thread = threading.Thread(target=wait)
    thread.start()
    try:
        _wait_for_queue(limiter, 1)
        cancelled.set()
        limiter.notify_waiters()
        thread.join(1)
        assert outcome == ["cancelled"]
        assert not limiter._waiters
    finally:
        cancelled.set()
        limiter.notify_waiters()
        thread.join(1)


def _wait_for_queue(limiter, length):
    deadline = time.monotonic() + 1
    while time.monotonic() < deadline:
        with limiter._condition:
            if len(limiter._waiters) == length:
                return
        time.sleep(0.001)
    pytest.fail("waiter did not enter queue")


async def _async_queue(limiter, length):
    async def wait():
        while len(limiter._waiters) != length:
            await asyncio.sleep(0.001)

    await asyncio.wait_for(wait(), 1)


async def test_sync_async_share_fifo_without_future_reservations():
    limiter = AdaptiveRateLimiter(40)
    limiter.acquire(time.monotonic() + 1)
    order = []

    def sync_wait():
        limiter.acquire(time.monotonic() + 1)
        order.append("sync")

    thread = threading.Thread(target=sync_wait)
    thread.start()
    try:
        _wait_for_queue(limiter, 1)

        async def async_wait():
            await limiter.acquire_async(time.monotonic() + 1)
            order.append("async")

        await async_wait()
        thread.join(1)
        assert order == ["sync", "async"]
        assert not limiter._waiters
    finally:
        thread.join(1)


async def test_async_cancel_and_deadline_remove_waiters():
    limiter = AdaptiveRateLimiter(0.01)
    await limiter.acquire_async(time.monotonic() + 1)
    task = asyncio.create_task(limiter.acquire_async(time.monotonic() + 20))
    await _async_queue(limiter, 1)
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task
    assert not limiter._waiters
    with pytest.raises(TimeoutError):
        await limiter.acquire_async(time.monotonic() + 0.01)
    assert not limiter._waiters


async def test_async_cancel_racing_with_notification_does_not_consume_token(clock):
    limiter = clock.limiter()
    limiter.acquire(101)
    task = asyncio.create_task(limiter.acquire_async(102))

    async def waiting_for_notification():
        while not limiter._waiters or not limiter._waiters[0].event._waiters:
            await asyncio.sleep(0)

    await asyncio.wait_for(waiting_for_notification(), 1)
    clock.now = 101
    limiter._waiters[0].event.set()
    asyncio.get_running_loop().call_soon(task.cancel)
    with pytest.raises(asyncio.CancelledError):
        await task
    assert not limiter._waiters
    assert limiter.acquire(102).started_at == 101


async def test_async_acquire_accepts_previously_handled_task_cancellation(clock):
    limiter = clock.limiter()
    limiter.acquire(101)

    async def caller():
        task = asyncio.current_task()
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await asyncio.sleep(0)
        return await limiter.acquire_async(102)

    task = asyncio.create_task(caller())
    await _async_queue(limiter, 1)
    clock.now = 101
    limiter.notify_waiters()
    ticket = await task
    assert ticket.started_at == 101


async def test_async_external_cancel_and_foreign_loop_wakeup():
    limiter = AdaptiveRateLimiter(0.01)
    await limiter.acquire_async(time.monotonic() + 1)
    cancelled = threading.Event()
    task = asyncio.create_task(limiter.acquire_async(time.monotonic() + 20, cancelled=cancelled))
    await _async_queue(limiter, 1)

    def cancel():
        cancelled.set()
        limiter.notify_waiters()

    thread = threading.Thread(target=cancel)
    thread.start()
    with pytest.raises(asyncio.CancelledError):
        await asyncio.wait_for(task, 1)
    thread.join(1)
    assert not limiter._waiters


async def test_async_waiters_on_separate_loops_share_fifo():
    limiter = AdaptiveRateLimiter(20)
    await limiter.acquire_async(time.monotonic() + 1)
    order = []
    errors = []

    async def foreign():
        await limiter.acquire_async(time.monotonic() + 2)
        order.append("foreign")

    def run_foreign():
        try:
            asyncio.run(foreign())
        except BaseException as error:
            errors.append(error)

    thread = threading.Thread(target=run_foreign)
    thread.start()
    try:
        await _async_queue(limiter, 1)
        await limiter.acquire_async(time.monotonic() + 2)
        order.append("local")
        thread.join(1)
        assert not errors
        assert order == ["foreign", "local"]
        assert not limiter._waiters
    finally:
        thread.join(1)


def test_decrease_uses_epoch_and_integer_floor_even_at_one():
    state = AimdState(7)
    assert state.limited(0)
    assert (state.limit, state.epoch, state._epoch) == (3, 1, 1)
    assert not state.limited(0)
    assert state.limited(1)
    assert state.limit == 1
    assert state.limited(2)
    assert (state.limit, state.epoch) == (1, 3)


def test_growth_keeps_epoch_and_ceiling():
    state = AimdState(3)
    assert not state.increase(0)
    state.limited(0)
    assert not state.increase(0)
    assert state.increase(1)
    assert state.increase(1)
    assert not state.increase(1)
    assert (state.limit, state.ceiling, state.epoch) == (3, 3, 1)


def test_configuration_only_shrinks_and_does_not_change_epoch():
    state = AimdState(8)
    assert state.configure(2)
    assert (state.limit, state.ceiling, state.epoch) == (2, 2, 0)
    assert not state.configure(9)
    assert (state.limit, state.ceiling) == (2, 9)
    assert state.configure(0)
    assert state.limit == state.ceiling == 1
