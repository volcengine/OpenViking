# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Background Feishu retries with a FIFO concurrency AIMD window and shared cooldown."""

import asyncio
import hashlib
import math
import random
import threading
import time
from collections import OrderedDict, deque
from contextlib import contextmanager
from contextvars import ContextVar
from datetime import datetime, timezone
from email.utils import parsedate_to_datetime

from openviking_cli.exceptions import ResourceExhaustedError

FEISHU_RETRY_SECONDS = 60.0
FEISHU_BACKOFF_RETRIES = 3
_MAX_WINDOWS = 256

_cancelled: ContextVar[threading.Event | None] = ContextVar("feishu_cancelled", default=None)
_registry_lock = threading.Lock()
_registry: OrderedDict[tuple[str, str, str], "_ConcurrencyWindow"] = OrderedDict()


@contextmanager
def feishu_execution_scope():
    event = threading.Event()
    token = _cancelled.set(event)
    try:
        yield
    finally:
        event.set()
        _cancelled.reset(token)


def feishu_execution_enabled() -> bool:
    return _cancelled.get() is not None


def feishu_token_key(token: str) -> str:
    return hashlib.sha256(token.encode("utf-8")).hexdigest()[:16]


def _sleep(delay: float, cancelled: threading.Event) -> None:
    if cancelled.wait(delay):
        raise asyncio.CancelledError()


def _limited(response, request) -> bool:
    code = getattr(response, "code", None)
    status = getattr(getattr(response, "raw", None), "status_code", None)
    return status == 429 or code == 99991400 or (
        code == 1061045 and "/download" in (getattr(request, "uri", "") or "")
    )


def _server_delay(response) -> float:
    headers = getattr(getattr(response, "raw", None), "headers", None) or {}
    delay = 0.0
    for key, value in headers.items():
        name = str(key).lower()
        if name not in {"retry-after", "x-ogw-ratelimit-reset"}:
            continue
        try:
            sec = float(value)
        except (ValueError, TypeError):
            if name != "retry-after":
                continue
            try:
                at = parsedate_to_datetime(str(value))
                sec = ((at if at.tzinfo else at.replace(tzinfo=timezone.utc)) - datetime.now(timezone.utc)).total_seconds()
            except (ValueError, TypeError, OverflowError):
                continue
        if math.isfinite(sec) and sec > delay:
            delay = sec
    return delay


def _transient(error: Exception) -> bool:
    import httpx
    import requests

    return isinstance(
        error,
        (
            httpx.TimeoutException, httpx.NetworkError, httpx.RemoteProtocolError,
            requests.Timeout, requests.ConnectionError, requests.exceptions.ChunkedEncodingError,
            ConnectionError, TimeoutError,
        ),
    )


class _ConcurrencyWindow:
    """FIFO concurrency AIMD window with shared cooldown for one Feishu identity."""

    def __init__(self, ceiling: int):
        self.ceiling = self.limit = max(1, ceiling)
        self.epoch = self.active = self._successes = 0
        self.blocked_until = 0.0
        self._reached = False
        self._cond = threading.Condition()
        self._waiters: deque[object] = deque()

    def acquire(self, deadline: float, cancelled: threading.Event | None = None) -> int:
        waiter = object()
        with self._cond:
            self._waiters.append(waiter)
            try:
                while True:
                    if cancelled is not None and cancelled.is_set():
                        raise asyncio.CancelledError("Feishu admission cancelled")
                    now = time.monotonic()
                    if now >= deadline:
                        raise TimeoutError("Feishu admission deadline exceeded")
                    if self._waiters[0] is not waiter:
                        wait = deadline - now
                    elif now < self.blocked_until:
                        wait = min(deadline - now, self.blocked_until - now)
                    elif self.active >= self.limit:
                        self._reached, wait = True, deadline - now
                    else:
                        self._waiters.popleft()
                        self.active += 1
                        self._reached = self._reached or self.active >= self.limit
                        if self._waiters and self.active < self.limit:
                            self._cond.notify_all()
                        return self.epoch
                    self._cond.wait(min(wait, 0.2))
            finally:
                if waiter in self._waiters:
                    self._waiters.remove(waiter)
                    self._cond.notify_all()

    def release(
        self, epoch: int, *, limited: bool = False, retry_after: float = 0.0, success: bool = False
    ) -> None:
        with self._cond:
            self.active -= 1
            now = time.monotonic()
            if limited:
                cd = retry_after if math.isfinite(retry_after) and retry_after > 0 else 0.0
                if epoch == self.epoch:
                    self.limit, self.epoch = max(1, self.limit // 2), self.epoch + 1
                    self._successes, self._reached = 0, False
                    self.blocked_until = max(self.blocked_until, now + max(1.0, cd))
                elif cd > 0:
                    self.blocked_until = max(self.blocked_until, now + cd)
            elif success and epoch == self.epoch and now >= self.blocked_until and self.limit < self.ceiling:
                self._successes = min(self.limit, self._successes + 1)
                if self._reached and self._successes >= self.limit:
                    self.limit, self._successes, self._reached = self.limit + 1, 0, False
            self._cond.notify_all()


def _get_window(key: tuple[str, str, str], max_concurrent: int) -> _ConcurrencyWindow:
    with _registry_lock:
        if (w := _registry.get(key)) is not None:
            _registry.move_to_end(key)
            with w._cond:
                w.ceiling = max(1, max_concurrent)
                if w.limit > w.ceiling:
                    w.limit, w._successes, w._reached = w.ceiling, 0, False
                w._cond.notify_all()
            return w
        if len(_registry) >= _MAX_WINDOWS:
            now = time.monotonic()
            for k in list(_registry):
                old = _registry[k]
                with old._cond:
                    if old.active == 0 and not old._waiters and now >= old.blocked_until:
                        del _registry[k]
                        if len(_registry) < _MAX_WINDOWS:
                            break
        w = _registry[key] = _ConcurrencyWindow(max_concurrent)
        return w


def _settle(request, response, error, window, epoch, deadline, backoffs, cancelled) -> float | None:
    limited = response is not None and _limited(response, request)
    if window is not None and epoch is not None:
        window.release(
            epoch,
            limited=limited,
            retry_after=_server_delay(response) if limited else 0.0,
            success=error is None and not limited and response.success(),
        )
    if cancelled.is_set():
        raise asyncio.CancelledError()
    method = getattr(request, "http_method", None)
    status = getattr(getattr(response, "raw", None), "status_code", None)
    retry = limited or status in {500, 502, 503, 504} or (error is not None and _transient(error))
    if str(getattr(method, "name", method)).upper() != "GET" or not retry:
        return None
    if limited and window is not None:
        return 0.0 if max(time.monotonic(), window.blocked_until) < deadline else None
    if backoffs >= FEISHU_BACKOFF_RETRIES:
        return None
    delay = max(2**backoffs + random.uniform(0.0, 0.25), _server_delay(response))
    return delay if time.monotonic() + delay < deadline else None


def _finish(response, error):
    if error is not None:
        raise error
    if response is None:
        raise ResourceExhaustedError("Feishu API admission deadline exceeded")
    return response


def call_feishu(invoke, request, *, key=None, max_concurrent: int = 4):
    if (cancelled := _cancelled.get()) is None:
        return invoke()
    window = _get_window(key, max_concurrent) if key is not None else None
    deadline, backoffs, response, error = time.monotonic() + FEISHU_RETRY_SECONDS, 0, None, None
    while time.monotonic() < deadline:
        if cancelled.is_set():
            raise asyncio.CancelledError()
        try:
            epoch = window.acquire(deadline, cancelled) if window is not None else None
        except TimeoutError:
            return _finish(response, error)
        try:
            response, error = invoke(), None
        except Exception as exc:
            response, error = None, exc
        except BaseException:
            if window is not None and epoch is not None:
                window.release(epoch)
            raise
        if (delay := _settle(request, response, error, window, epoch, deadline, backoffs, cancelled)) is None:
            return _finish(response, error)
        if delay:
            backoffs += 1
            _sleep(delay, cancelled)
    return _finish(response, error)


async def call_feishu_async(invoke, request, *, key=None, max_concurrent: int = 4):
    if (cancelled := _cancelled.get()) is None:
        return await invoke()
    window = _get_window(key, max_concurrent) if key is not None else None
    deadline, backoffs, response, error = time.monotonic() + FEISHU_RETRY_SECONDS, 0, None, None
    while time.monotonic() < deadline:
        if cancelled.is_set():
            raise asyncio.CancelledError()
        epoch = None
        if window is not None:
            op_cancel = threading.Event()
            work = asyncio.create_task(asyncio.to_thread(window.acquire, deadline, op_cancel))
            try:
                epoch = await asyncio.shield(work)
            except TimeoutError:
                return _finish(response, error)
            except asyncio.CancelledError:
                op_cancel.set()
                res = (await asyncio.gather(work, return_exceptions=True))[0]
                if not isinstance(res, BaseException):
                    window.release(res)
                raise
        try:
            response, error = await invoke(), None
        except Exception as exc:
            response, error = None, exc
        except BaseException:
            if window is not None and epoch is not None:
                window.release(epoch)
            raise
        if (delay := _settle(request, response, error, window, epoch, deadline, backoffs, cancelled)) is None:
            return _finish(response, error)
        if delay:
            backoffs += 1
            await asyncio.sleep(delay)
    return _finish(response, error)
