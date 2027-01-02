# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: Apache-2.0
"""Tests for shared model retry helpers."""

import logging

import httpx
import openai
import pytest

from openviking.models.model_error import ModelError, ModelErrorKind, model_error_boundary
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


@pytest.mark.parametrize(
    ("status_code", "sdk_cls", "code", "expected_kind"),
    [
        (400, openai.BadRequestError, "ServiceUnavailable", ModelErrorKind.TRANSIENT_SERVICE_ERROR),
        (400, openai.BadRequestError, "InternalError", ModelErrorKind.TRANSIENT_SERVICE_ERROR),
        (400, openai.BadRequestError, "SystemBusy", ModelErrorKind.TRANSIENT_SERVICE_ERROR),
        (400, openai.BadRequestError, "ServerOverloaded", ModelErrorKind.TRANSIENT_SERVICE_ERROR),
        (400, openai.BadRequestError, "Throttling.RateQuota", ModelErrorKind.RATE_LIMIT_ERROR),
        (429, openai.RateLimitError, "Throttling.AllocationQuota", ModelErrorKind.RATE_LIMIT_ERROR),
    ],
)
def test_retry_sync_retries_transient_provider_codes(
    status_code, sdk_cls, code, expected_kind, monkeypatch
):
    attempts = {"count": 0}
    monkeypatch.setattr("openviking.utils.model_retry.time.sleep", lambda _delay: None)
    monkeypatch.setattr("openviking.utils.model_retry.rate_limit_retry_delay", lambda _attempt: 0.0)
    sdk_error = sdk_cls(
        "provider gateway error",
        response=httpx.Response(status_code, request=httpx.Request("POST", "https://example.test")),
        body={"error": {"code": code, "message": "temporary provider failure"}},
    )

    @model_error_boundary
    def _call():
        attempts["count"] += 1
        if attempts["count"] < 3:
            raise sdk_error
        return "ok"

    assert retry_sync(_call, max_retries=3, model_errors_only=True) == "ok"
    assert attempts["count"] == 3
    from openviking.models.model_error import model_error_kind

    assert model_error_kind(sdk_error) is expected_kind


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
