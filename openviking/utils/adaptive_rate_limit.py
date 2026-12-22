# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""A shared FIFO token bucket with AIMD feedback and no background workers."""

import asyncio
import math
import threading
from collections import deque
from dataclasses import dataclass
from time import monotonic

from openviking.utils.aimd import AimdState


@dataclass(frozen=True)
class AdmissionTicket:
    epoch: int
    window: int
    started_at: float
    saturated: bool


@dataclass(eq=False)
class _Waiter:
    loop: asyncio.AbstractEventLoop | None = None
    event: asyncio.Event | None = None
    pressure_epoch: int = -1
    pressure_window: int = -1


class AdaptiveRateLimiter:
    """One-token bucket shared across threads and event loops.

    Deadlines are absolute monotonic times. External cancellation must set its
    threading.Event and call notify_waiters(); both APIs raise CancelledError.
    """

    def __init__(self, max_rate: float):
        if not math.isfinite(max_rate) or max_rate <= 0:
            raise ValueError("max_rate must be finite and positive")
        self._max_rate = max_rate
        self.state = AimdState(20)
        self.blocked_until = 0.0
        self._condition = threading.Condition(threading.RLock())
        self._waiters: deque[_Waiter] = deque()
        self._tokens = 1.0
        self._updated_at = monotonic()
        self._pressure_start: float | None = None
        self._last_pressure_send: float | None = None
        self._last_growth = self._updated_at

    @property
    def rate(self) -> float:
        return self._max_rate * (self.state.limit / 20)

    def _refill(self, now: float) -> None:
        self._tokens = min(1.0, self._tokens + max(0.0, now - self._updated_at) * self.rate)
        self._updated_at = now

    def _clear_pressure(self) -> None:
        self._pressure_start = self._last_pressure_send = None
        for waiter in self._waiters:
            waiter.pressure_epoch = waiter.pressure_window = -1

    def _record_send(self, ticket: AdmissionTicket) -> None:
        if not ticket.saturated:
            self._clear_pressure()
            return
        previous = self._last_pressure_send
        if previous is None or ticket.started_at - previous > 1.25 / self.rate:
            self._pressure_start = ticket.started_at
        self._last_pressure_send = ticket.started_at

    def _admit(
        self, waiter: _Waiter, deadline: float, cancelled: threading.Event | None
    ) -> tuple[AdmissionTicket | None, float]:
        now = monotonic()
        if cancelled is not None and cancelled.is_set():
            raise asyncio.CancelledError("Rate limit admission cancelled")
        if now >= deadline:
            raise TimeoutError("Rate limit admission deadline exceeded")
        self._refill(now)
        delay = deadline - now
        if self._waiters[0] is not waiter:
            return None, delay
        if now < self.blocked_until:
            return None, min(delay, self.blocked_until - now)
        if self._tokens < 1.0 - 1e-12:
            # Only actual token pressure at the eligible FIFO head counts.
            waiter.pressure_epoch = self.state.epoch
            waiter.pressure_window = self.state.limit
            return None, min(delay, (1.0 - self._tokens) / self.rate)
        ticket = AdmissionTicket(
            epoch=self.state.epoch,
            window=self.state.limit,
            started_at=now,
            saturated=(
                waiter.pressure_epoch == self.state.epoch
                and waiter.pressure_window == self.state.limit
            ),
        )
        self._tokens = max(0.0, self._tokens - 1.0)
        self._waiters.popleft()
        self._record_send(ticket)
        self.notify_waiters()
        return ticket, 0.0

    def _remove(self, waiter: _Waiter) -> None:
        with self._condition:
            if waiter in self._waiters:
                self._waiters.remove(waiter)
                self.notify_waiters()

    def acquire(
        self, deadline: float, *, cancelled: threading.Event | None = None
    ) -> AdmissionTicket:
        waiter = _Waiter()
        with self._condition:
            self._waiters.append(waiter)
        try:
            with self._condition:
                while True:
                    ticket, delay = self._admit(waiter, deadline, cancelled)
                    if ticket is not None:
                        return ticket
                    self._condition.wait(delay)
        finally:
            self._remove(waiter)

    async def acquire_async(
        self, deadline: float, *, cancelled: threading.Event | None = None
    ) -> AdmissionTicket:
        waiter = _Waiter(asyncio.get_running_loop(), asyncio.Event())
        with self._condition:
            self._waiters.append(waiter)
        try:
            while True:
                with self._condition:
                    waiter.event.clear()
                    ticket, delay = self._admit(waiter, deadline, cancelled)
                    if ticket is not None:
                        return ticket
                notification = asyncio.create_task(waiter.event.wait())
                try:
                    # wait_for can swallow cancellation racing with completion on Python 3.11.
                    await asyncio.wait((notification,), timeout=delay)
                finally:
                    notification.cancel()
                    await asyncio.gather(notification, return_exceptions=True)
        finally:
            self._remove(waiter)

    def can_start(
        self, ticket: AdmissionTicket, deadline: float, *, cancelled: threading.Event | None = None
    ) -> bool:
        """Revalidate a granted token immediately before starting the operation."""
        with self._condition:
            if cancelled is not None and cancelled.is_set():
                raise asyncio.CancelledError("Rate limit dispatch cancelled")
            now = monotonic()
            if now >= deadline:
                raise TimeoutError("Rate limit dispatch deadline exceeded")
            return ticket.epoch == self.state.epoch and now >= self.blocked_until

    def feedback(
        self,
        ticket: AdmissionTicket,
        *,
        limited: bool = False,
        retry_after: float = 0,
        success: bool = False,
    ) -> None:
        with self._condition:
            now = monotonic()
            # Refill using the old rate before any window adjustment.
            self._refill(now)
            if limited:
                valid_retry = retry_after if math.isfinite(retry_after) and retry_after > 0 else 0
                if self.state.limited(ticket.epoch):
                    self._tokens = 0.0
                    self._clear_pressure()
                    self.blocked_until = max(self.blocked_until, now + 1.0, now + valid_retry)
                elif valid_retry > 0 and now + valid_retry > self.blocked_until:
                    self.blocked_until = now + valid_retry
                    self._clear_pressure()
                self.notify_waiters()
                return
            if (
                success
                and ticket.epoch == self.state.epoch
                and ticket.window == self.state.limit
                and now >= self.blocked_until
                and self._pressure_start is not None
                and self._last_pressure_send is not None
                and self._last_pressure_send - self._pressure_start >= 1.0 - 1e-9
                and now - self._last_pressure_send <= max(1.0, 1.25 / self.rate)
                and now - self._last_growth >= 1.0
                and self.state.increase(ticket.epoch)
            ):
                self._last_growth = now
                self._clear_pressure()
                self.notify_waiters()

    def notify_waiters(self) -> None:
        """Wake sync waiters and post async notifications to their own loops."""
        with self._condition:
            self._condition.notify_all()
            for waiter in self._waiters:
                if waiter.loop is not None:
                    try:
                        waiter.loop.call_soon_threadsafe(waiter.event.set)
                    except RuntimeError:
                        # A closing loop cannot accept notifications.
                        continue
