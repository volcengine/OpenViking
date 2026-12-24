# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: Apache-2.0
"""Tests for shared model retry helpers."""

import asyncio
import logging
import time

import httpx
import openai
import pytest

from openviking.models.model_error import ModelError, ModelErrorKind, model_error_boundary
from openviking.utils.adaptive_rate_limit import AdaptiveRateLimiter
from openviking.utils.aimd import AimdState
from openviking.utils.exceptions import AllCredentialsFailedError
from openviking.utils.model_retry import (
    extract_metric_error_code,
    retry_async,
    retry_sync,
)


@pytest.mark.parametrize("asynchronous", [False, True])
@pytest.mark.parametrize("exhausted", [False, True])
async def test_retry_logs_only_attempts_without_sensitive_text(
    monkeypatch, caplog, asynchronous, exhausted
):
    secret = "secret-key /private/sensitive/file.md private-peer private-body"
    error = RuntimeError(secret)
    capture_logger = logging.getLogger("test.model.retry")
    caplog.set_level(logging.DEBUG, logger=capture_logger.name)
    monkeypatch.setattr("openviking.utils.model_retry.time.sleep", lambda _: None)
    calls = 0

    async def no_sleep(_):
        pass

    def call():
        nonlocal calls
        calls += 1
        if exhausted or calls == 1:
            raise error
        return "ok"

    async def async_call():
        return call()

    async def run():
        options = {
            "max_retries": 2,
            "is_retryable": lambda _: True,
            "logger": capture_logger,
            "operation_name": "embed",
        }
        if asynchronous:
            return await retry_async(async_call, **options)
        return retry_sync(call, **options)

    monkeypatch.setattr("openviking.utils.model_retry.asyncio.sleep", no_sleep)
    if exhausted:
        with pytest.raises(RuntimeError) as caught:
            await run()
        assert caught.value is error
    else:
        assert await run() == "ok"
    records = [record for record in caplog.records if record.name == capture_logger.name]
    assert len(records) == (2 if exhausted else 1)
    assert all(
        record.levelno == logging.INFO and record.error_type == "RuntimeError" for record in records
    )
    assert all(record.operation == "embed" and record.exc_info is None for record in records)
    assert secret not in caplog.text
    assert all(secret not in str(record.__dict__) for record in records)


class _ProviderError(RuntimeError):
    def __init__(self, *, status_code=None, error_code=None, code=None, body=None):
        super().__init__("provider request failed")
        self.status_code = status_code
        self.error_code = error_code
        self.code = code
        self.body = body


def test_extract_metric_error_code_prefers_structured_provider_code():
    assert (
        extract_metric_error_code(_ProviderError(status_code=429, code="RateLimitExceeded"))
        == "429"
    )
    assert extract_metric_error_code(
        _ProviderError(body={"error": {"code": "InvalidParameter"}})
    ) == ("InvalidParameter")


def test_extract_metric_error_code_uses_safe_fallbacks_only():
    assert extract_metric_error_code(TimeoutError("request timed out")) == "timeout"
    assert extract_metric_error_code(ConnectionError("connection reset")) == "connection_error"
    wrapped_timeout = RuntimeError("request failed")
    wrapped_timeout.__cause__ = TimeoutError("request timed out")
    assert extract_metric_error_code(wrapped_timeout) == "timeout"
    assert extract_metric_error_code(RuntimeError("request_id=not-a-metric-label")) == "unknown"


def test_all_credentials_failed_prefers_transient_over_auth():
    err = AllCredentialsFailedError(
        [
            (
                "cred-a",
                ModelErrorKind.AUTHENTICATION_ERROR,
                ModelError(ModelErrorKind.AUTHENTICATION_ERROR, "unauthorized"),
                0,
            ),
            (
                "cred-b",
                ModelErrorKind.TRANSIENT_SERVICE_ERROR,
                ModelError(ModelErrorKind.TRANSIENT_SERVICE_ERROR, "server error"),
                1,
            ),
        ]
    )
    assert err.kind is ModelErrorKind.TRANSIENT_SERVICE_ERROR


def test_retry_sync_retries_transient_error_until_success(monkeypatch):
    attempts = {"count": 0}
    monkeypatch.setattr("openviking.utils.model_retry.time.sleep", lambda _delay: None)
    sdk_error = openai.InternalServerError(
        "Internal server error",
        response=httpx.Response(500, request=httpx.Request("POST", "https://example.test")),
        body={"error": {"code": 500, "type": "server_error", "message": "Internal server error"}},
    )

    @model_error_boundary
    def _call():
        attempts["count"] += 1
        if attempts["count"] < 3:
            raise sdk_error
        return "ok"

    assert retry_sync(_call, max_retries=3, model_errors_only=True) == "ok"
    assert attempts["count"] == 3


@pytest.mark.asyncio
async def test_retry_async_preserves_local_error_without_parsing_message():
    attempts = {"count": 0}
    error = RuntimeError("HTTP 503 is input data, not an API failure")

    @model_error_boundary
    async def _call():
        attempts["count"] += 1
        raise error

    with pytest.raises(RuntimeError) as raised:
        await retry_async(_call, max_retries=3, model_errors_only=True)

    assert raised.value is error
    assert attempts["count"] == 1


# --- rate-limit backoff ---


def _rate_limit_error() -> ModelError:
    return ModelError(
        ModelErrorKind.RATE_LIMIT_ERROR,
        "Error code: 429 - Rate limit reached for requests",
        status_code=429,
    )


def test_retry_sync_uses_rate_limit_backoff_for_rate_limit_errors(monkeypatch):
    delays: list[float] = []
    attempts: list[int] = []
    monkeypatch.setattr(
        "openviking.utils.model_retry.time.sleep", lambda delay: delays.append(delay)
    )
    monkeypatch.setattr(
        "openviking.utils.model_retry.rate_limit_retry_delay",
        lambda attempt: attempts.append(attempt) or float(attempt),
    )
    error = _rate_limit_error()

    @model_error_boundary
    def _call():
        raise error

    with pytest.raises(ModelError) as raised:
        retry_sync(_call, max_retries=3)

    assert raised.value is error
    assert attempts == [1, 2, 3]
    assert delays == [1.0, 2.0, 3.0]


@pytest.mark.asyncio
async def test_retry_async_uses_rate_limit_backoff_for_rate_limit_errors(monkeypatch):
    delays: list[float] = []
    attempts: list[int] = []

    async def _sleep(delay):
        delays.append(delay)

    monkeypatch.setattr("openviking.utils.model_retry.asyncio.sleep", _sleep)
    monkeypatch.setattr(
        "openviking.utils.model_retry.rate_limit_retry_delay",
        lambda attempt: attempts.append(attempt) or float(attempt),
    )
    error = _rate_limit_error()

    @model_error_boundary
    async def _call():
        raise error

    with pytest.raises(ModelError) as raised:
        await retry_async(_call, max_retries=3)

    assert raised.value is error
    assert attempts == [1, 2, 3]
    assert delays == [1.0, 2.0, 3.0]


def test_retry_sync_keeps_generic_backoff_for_other_transient_errors(monkeypatch):
    delays: list[float] = []
    monkeypatch.setattr(
        "openviking.utils.model_retry.time.sleep", lambda delay: delays.append(delay)
    )

    def _fail():
        raise TimeoutError("timed out")

    with pytest.raises(TimeoutError):
        retry_sync(_fail, max_retries=3, base_delay=0.5, max_delay=8.0, jitter=False)

    assert delays == [0.5, 1.0, 2.0]


@pytest.mark.parametrize("code", ["insufficient_quota", "credit_balance_exhausted"])
def test_retry_sync_does_not_retry_quota_exceeded(code):
    """Structured quota exhaustion takes precedence over the retryable HTTP 429."""
    attempts = {"count": 0}
    sdk_error = openai.RateLimitError(
        "rate limited",
        response=httpx.Response(429, request=httpx.Request("POST", "https://example.test")),
        body={"error": {"code": code}},
    )

    @model_error_boundary
    def _call():
        attempts["count"] += 1
        raise sdk_error

    with pytest.raises(ModelError) as raised:
        retry_sync(_call, max_retries=5, model_errors_only=True)

    assert raised.value.kind is ModelErrorKind.QUOTA_EXHAUSTED
    assert raised.value.__cause__ is sdk_error
    assert attempts["count"] == 1


@pytest.mark.asyncio
async def test_retry_async_does_not_retry_quota_exceeded():
    """Quota-exceeded errors should NOT be retried (async)."""
    attempts = {"count": 0}

    async def _call():
        attempts["count"] += 1
        raise ModelError(ModelErrorKind.QUOTA_EXHAUSTED, "AccountQuotaExceeded", status_code=429)

    with pytest.raises(ModelError, match="AccountQuotaExceeded"):
        await retry_async(_call, max_retries=5)

    assert attempts["count"] == 1


@pytest.mark.parametrize(
    ("status_code", "sdk_cls", "body"),
    [
        (
            500,
            openai.InternalServerError,
            {"error": {"code": "context_length_exceeded", "message": "Maximum context length"}},
        ),
        (
            500,
            openai.InternalServerError,
            {
                "error": {
                    "code": 500,
                    "type": "server_error",
                    "message": (
                        "input (8525 tokens) is too large to process. "
                        "increase the physical batch size (current batch size: 2048)"
                    ),
                }
            },
        ),
        (
            400,
            openai.BadRequestError,
            {"code": 20015, "message": "The parameter is invalid.", "data": None},
        ),
    ],
)
def test_input_too_large_does_not_retry_or_trip_breaker(status_code, sdk_cls, body, monkeypatch):
    from openviking.utils.circuit_breaker import CircuitBreaker

    breaker = CircuitBreaker()
    attempts = {"count": 0}
    monkeypatch.setattr("openviking.utils.model_retry.time.sleep", lambda _delay: None)
    sdk_error = sdk_cls(
        "Input rejected",
        response=httpx.Response(status_code, request=httpx.Request("POST", "https://example.test")),
        body=body,
    )

    @model_error_boundary
    def _call():
        attempts["count"] += 1
        raise sdk_error

    # Repeated bad inputs must not block a subsequent valid request.
    for _ in range(5):
        with pytest.raises(ModelError) as raised:
            retry_sync(_call, max_retries=3, model_errors_only=True)
        assert raised.value.kind is ModelErrorKind.INPUT_TOO_LARGE
        breaker.record_failure(raised.value)

    assert attempts["count"] == 5
    breaker.check()


async def test_exhausted_model_recovery_does_not_retry_entire_step():
    from openviking.utils.model_aimd import ModelRecoveryExhausted

    calls = 0

    async def extract():
        nonlocal calls
        calls += 1
        if calls == 1:
            raise ModelRecoveryExhausted(RuntimeError("provider rate limit"))
        return "unexpected replay"

    with pytest.raises(ModelRecoveryExhausted):
        await retry_async(extract, max_retries=3, base_delay=0, max_delay=0)
    assert calls == 1


def test_aimd_state_preserves_epoch_during_growth_and_configuration():
    state = AimdState(7)
    assert state.limited(0) and not state.limited(0)
    assert (state.limit, state.epoch) == (3, 1)
    assert state.increase(1) and not state.increase(0)
    state.configure(2)
    state.configure(7)
    assert (state.limit, state.ceiling, state.epoch) == (2, 7, 1)
    assert state.limited(1) and state.limited(2)
    assert (state.limit, state.epoch) == (1, 3)
    state.configure(1)
    assert not state.increase(3)


def test_adaptive_limit_ignores_stale_decrease_but_preserves_reset(monkeypatch):
    now = [100.0]
    monkeypatch.setattr("openviking.utils.adaptive_rate_limit.monotonic", lambda: now[0])
    limiter = AdaptiveRateLimiter(10)
    ticket = limiter.acquire(110)
    limiter.feedback(ticket, limited=True)
    now[0] = 100.5
    limiter.feedback(ticket, limited=True)
    assert (limiter.state.limit, limiter.state.epoch, limiter.rate) == (10, 1, 5)
    assert limiter.blocked_until == 101
    limiter.feedback(ticket, limited=True, retry_after=4)
    limiter.feedback(ticket, success=True)
    assert limiter.blocked_until == 104.5
    now[0] = 104.5
    current = limiter.acquire(110)
    assert (current.window, current.epoch, current.saturated) == (10, 1, False)


@pytest.mark.parametrize("loaded", [False, True])
async def test_adaptive_growth_requires_continuous_token_pressure(monkeypatch, loaded):
    now = [100.0]
    monkeypatch.setattr("openviking.utils.adaptive_rate_limit.monotonic", lambda: now[0])
    limiter = AdaptiveRateLimiter(20)
    old = limiter.acquire(120)
    limiter.feedback(old, limited=True)
    now[0] = 101
    limiter.acquire(120)
    for _ in range(12):
        if loaded:
            pending = asyncio.create_task(limiter.acquire_async(120))
            await asyncio.sleep(0)
            now[0] += 0.1
            limiter.notify_waiters()
            ticket = await asyncio.wait_for(pending, 1)
        else:
            now[0] += 1
            ticket = limiter.acquire(120)
        limiter.feedback(old, success=True)
    assert limiter.state.limit == 10
    limiter.feedback(ticket, success=True)
    assert (limiter.state.limit, limiter.state.epoch) == (11 if loaded else 10, 1)
    limiter.feedback(ticket, success=True)
    assert limiter.state.limit == (11 if loaded else 10)


def test_adaptive_capacity_one_and_fixed_deadline():
    limiter = AdaptiveRateLimiter(1)
    deadline = time.monotonic() + 0.01
    limiter.acquire(deadline)
    with pytest.raises(TimeoutError):
        limiter.acquire(deadline)
    assert time.monotonic() >= deadline
    with pytest.raises(TimeoutError):
        limiter.acquire(deadline)


async def test_adaptive_cancel_race_preserves_token_and_fifo(monkeypatch):
    now = [100.0]
    monkeypatch.setattr("openviking.utils.adaptive_rate_limit.monotonic", lambda: now[0])
    limiter = AdaptiveRateLimiter(10)
    limiter.acquire(110)
    cancelled = asyncio.create_task(limiter.acquire_async(110))
    await asyncio.sleep(0)
    await asyncio.sleep(0)
    now[0] = 101
    limiter.notify_waiters()
    await asyncio.sleep(0)
    asyncio.get_running_loop().call_soon(cancelled.cancel)
    with pytest.raises(asyncio.CancelledError):
        await cancelled
    assert limiter.acquire(110).started_at == 101
    first = asyncio.create_task(limiter.acquire_async(110))
    await asyncio.sleep(0)
    second = asyncio.create_task(limiter.acquire_async(110))
    await asyncio.sleep(0)
    now[0] = 101.1
    limiter.notify_waiters()
    assert (await asyncio.wait_for(first, 1)).started_at == 101.1
    assert not second.done()
    now[0] = 101.2
    limiter.notify_waiters()
    assert (await asyncio.wait_for(second, 1)).started_at == 101.2
