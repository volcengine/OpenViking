# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: Apache-2.0
"""Tests for shared model retry helpers."""

import httpx
import openai
import pytest

from openviking.models.model_error import ModelError, ModelErrorKind, model_error_boundary
from openviking.utils.exceptions import AllCredentialsFailedError
from openviking.utils.model_retry import (
    extract_metric_error_code,
    is_retryable_rate_limit_error,
    retry_async,
    retry_sync,
)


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


def test_retry_sync_does_not_retry_quota_exceeded():
    """Structured quota exhaustion takes precedence over the retryable HTTP 429."""
    attempts = {"count": 0}
    sdk_error = openai.RateLimitError(
        "rate limited",
        response=httpx.Response(429, request=httpx.Request("POST", "https://example.test")),
        body={"error": {"code": "insufficient_quota"}},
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
    assert is_retryable_rate_limit_error(raised.value) is False
    assert (
        is_retryable_rate_limit_error(
            ModelError(ModelErrorKind.RATE_LIMIT_ERROR, "rate limited", status_code=429)
        )
        is True
    )
    assert (
        is_retryable_rate_limit_error(
            ModelError(ModelErrorKind.UNKNOWN, "resource exhausted", status_code=429)
        )
        is True
    )
    assert is_retryable_rate_limit_error(RuntimeError("Error code: 429 - TooManyRequests")) is True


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
