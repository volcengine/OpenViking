# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Background Feishu retries, with adaptive pacing for server-owned applications."""

import asyncio
import math
import random
import re
import threading
import time
from contextlib import contextmanager
from contextvars import ContextVar
from dataclasses import dataclass, field
from datetime import datetime, timezone
from email.utils import parsedate_to_datetime

from openviking_cli.exceptions import ResourceExhaustedError

FEISHU_RETRY_SECONDS = 60.0
FEISHU_BACKOFF_RETRIES = 3
_execution: ContextVar["_Execution | None"] = ContextVar("feishu_execution", default=None)
_identity: ContextVar[str | None] = ContextVar("feishu_default_identity", default=None)
_registry_lock = threading.Lock()
_registry: dict[tuple[str, str, str], "_Bucket"] = {}
_last_sweep = 0.0


@dataclass
class _Execution:
    cancelled: threading.Event = field(default_factory=threading.Event)


@contextmanager
def feishu_execution_scope():
    token = _execution.set(_Execution())
    try:
        yield
    finally:
        _execution.reset(token)


@contextmanager
def feishu_identity_scope(app_id: str | None):
    token = _identity.set(app_id if isinstance(app_id, str) and app_id else None)
    try:
        yield
    finally:
        _identity.reset(token)


async def run_feishu_sync(func, *args, **kwargs):
    """Notify blocked threads on cancellation and join started physical I/O."""
    execution = _execution.get()
    if execution is None:
        return await asyncio.to_thread(func, *args, **kwargs)
    _check_cancelled(execution)
    operation = _Execution()
    token = _execution.set(operation)
    try:
        work = asyncio.create_task(asyncio.to_thread(func, *args, **kwargs))
        cancellation = None
        while not work.done():
            try:
                await asyncio.shield(work)
            except asyncio.CancelledError as exc:
                if work.cancelled():
                    raise
                cancellation = exc
                operation.cancelled.set()
                with _registry_lock:
                    entries = list(_registry.values())
                for entry in entries:
                    entry.limiter.notify_waiters()
            except BaseException:
                if cancellation is None:
                    raise
        if cancellation is not None:
            if not work.cancelled():
                work.exception()
            raise cancellation
        return work.result()

    finally:
        _execution.reset(token)


def _check_cancelled(execution):
    if execution.cancelled.is_set():
        raise asyncio.CancelledError()


def _sleep(delay, cancelled):
    if cancelled.wait(delay):
        raise asyncio.CancelledError()


def _method(request):
    method = getattr(request, "http_method", None)
    return str(getattr(method, "name", method)).upper()


def _quota(request):
    """Normalize resource identifiers; group only known shared quotas."""
    uri = getattr(request, "uri", "") or "/unknown"
    if re.fullmatch(r"/open-apis/docx/v1/documents/[^/]+/blocks", uri):
        return "docx.blocks", 4.0
    if re.fullmatch(r"/open-apis/wiki/v2/spaces/[^/]+/nodes", uri):
        return "wiki.children", 80 / 60
    if re.fullmatch(r"/open-apis/drive/v1/files/[^/]+/download", uri):
        return "drive.download", 4.0
    # SDK URIs contain :placeholders; raw requests interpolate identifiers.
    uri = re.sub(r"(/open-apis/doc/v2/)(?!meta/)[^/]+(?=/raw_content$)", r"\1:id", uri)
    uri = re.sub(
        r"/(documents|blocks|spaces|spreadsheets|apps|tables|files|medias|mindnotes|whiteboards|export_tasks|folder)/[^/]+",
        r"/\1/:id",
        uri,
    )
    uri = re.sub(r"/values/[^/]+", "/values/:range", uri)
    uri = re.sub(r"/meta/[^/]+", "/meta/:id", uri)
    return f"{_method(request)} {uri}", 1.0


def _limited(response, request):
    code = getattr(response, "code", None)
    status = getattr(getattr(response, "raw", None), "status_code", None)
    return (
        status == 429
        or code == 99991400
        or (code == 1061045 and "/download" in (getattr(request, "uri", "") or ""))
    )


def _server_delay(response):
    headers = getattr(getattr(response, "raw", None), "headers", None) or {}
    delays = [0.0]
    for key, value in headers.items():
        name = str(key).lower()
        if name not in {"retry-after", "x-ogw-ratelimit-reset"}:
            continue
        try:
            seconds = float(value)
        except (ValueError, TypeError):
            if name != "retry-after":
                continue
            try:
                at = parsedate_to_datetime(str(value))
                if at.tzinfo is None:
                    at = at.replace(tzinfo=timezone.utc)
                seconds = (at - datetime.now(timezone.utc)).total_seconds()
            except (ValueError, TypeError, OverflowError):
                continue
        if math.isfinite(seconds) and seconds > 0:
            delays.append(seconds)
    return max(delays)


def _transient(error):
    import httpx
    import requests

    return isinstance(
        error,
        (
            httpx.TimeoutException,
            httpx.NetworkError,
            httpx.RemoteProtocolError,
            requests.Timeout,
            requests.ConnectionError,
            requests.exceptions.ChunkedEncodingError,
            ConnectionError,
            TimeoutError,
        ),
    )


@dataclass
class _Bucket:
    limiter: object
    borrowers: int = 0
    last_used: float = field(default_factory=time.monotonic)


@contextmanager
def _borrow(request, domain, app_id):
    global _last_sweep
    execution = _execution.get()
    if execution is None or not app_id or app_id != _identity.get():
        yield None
        return
    from openviking.utils.adaptive_rate_limit import AdaptiveRateLimiter

    group, rate = _quota(request)
    key = (domain.rstrip("/"), app_id, group)
    with _registry_lock:
        now = time.monotonic()
        if now - _last_sweep >= 60:
            for expired in [
                key
                for key, entry in _registry.items()
                if entry.borrowers == 0
                and now - max(entry.last_used, entry.limiter.blocked_until) >= 600
            ]:
                del _registry[expired]
            _last_sweep = now
        entry = _registry.get(key)
        if entry is None:
            entry = _registry[key] = _Bucket(AdaptiveRateLimiter(rate))
        entry.borrowers += 1
    try:
        yield entry.limiter
    finally:
        with _registry_lock:
            entry.borrowers -= 1
            entry.last_used = time.monotonic()


class _Attempt:
    """One logical API call owns one retry budget, regardless of its strategy."""

    def __init__(self, request, execution, limiter):
        self.request, self.execution, self.limiter = request, execution, limiter
        self.deadline = time.monotonic() + FEISHU_RETRY_SECONDS
        self.backoffs = 0
        self.response = self.error = None

    def delay(self, ticket):
        _check_cancelled(self.execution)
        limited = self.response is not None and _limited(self.response, self.request)
        if self.limiter is not None and ticket is not None:
            self.limiter.feedback(
                ticket,
                limited=limited,
                retry_after=_server_delay(self.response) if limited else 0,
                success=self.error is None and not limited and self.response.success(),
            )
        status = getattr(getattr(self.response, "raw", None), "status_code", None)
        retry = (
            limited
            or status in {500, 502, 503, 504}
            or (self.error is not None and _transient(self.error))
        )
        if _method(self.request) != "GET" or not retry:
            return None
        if limited and self.limiter is not None:
            return (
                0.0 if max(time.monotonic(), self.limiter.blocked_until) < self.deadline else None
            )
        if self.backoffs >= FEISHU_BACKOFF_RETRIES:
            return None
        delay = 2**self.backoffs + random.uniform(0.0, 0.25)
        delay = max(delay, _server_delay(self.response))
        if time.monotonic() + delay >= self.deadline:
            return None
        self.backoffs += 1
        return delay

    def result(self):
        if self.error is not None:
            raise self.error
        if self.response is None:
            raise ResourceExhaustedError("Feishu API admission deadline exceeded")
        return self.response


def call_feishu(invoke, request, *, domain="", app_id=None):
    execution = _execution.get()
    if execution is None:
        return invoke()
    with _borrow(request, domain, app_id) as limiter:
        attempt = _Attempt(request, execution, limiter)
        while time.monotonic() < attempt.deadline:
            _check_cancelled(execution)
            try:
                ticket = (
                    limiter.acquire(attempt.deadline, cancelled=execution.cancelled)
                    if limiter
                    else None
                )
                _check_cancelled(execution)
                if limiter and not limiter.can_start(
                    ticket, attempt.deadline, cancelled=execution.cancelled
                ):
                    continue
            except TimeoutError as exc:
                if attempt.response is not None or attempt.error is not None:
                    return attempt.result()
                raise ResourceExhaustedError("Feishu API admission deadline exceeded") from exc
            try:
                attempt.response, attempt.error = invoke(), None
            except Exception as exc:
                attempt.response, attempt.error = None, exc
            delay = attempt.delay(ticket)
            if delay is None:
                return attempt.result()
            if delay:
                _sleep(delay, execution.cancelled)
        return attempt.result()


async def call_feishu_async(invoke, request, *, domain="", app_id=None):
    execution = _execution.get()
    if execution is None:
        return await invoke()
    with _borrow(request, domain, app_id) as limiter:
        attempt = _Attempt(request, execution, limiter)
        while time.monotonic() < attempt.deadline:
            _check_cancelled(execution)
            try:
                ticket = (
                    await limiter.acquire_async(attempt.deadline, cancelled=execution.cancelled)
                    if limiter
                    else None
                )
                _check_cancelled(execution)
                if limiter and not limiter.can_start(
                    ticket, attempt.deadline, cancelled=execution.cancelled
                ):
                    continue
            except TimeoutError as exc:
                if attempt.response is not None or attempt.error is not None:
                    return attempt.result()
                raise ResourceExhaustedError("Feishu API admission deadline exceeded") from exc
            try:
                attempt.response, attempt.error = await invoke(), None
            except Exception as exc:
                attempt.response, attempt.error = None, exc
            delay = attempt.delay(ticket)
            if delay is None:
                return attempt.result()
            if delay:
                await asyncio.sleep(delay)
        return attempt.result()


def default_app_id():
    """Return trusted identity only inside server-created execution context."""
    return _identity.get() if _execution.get() is not None else None
