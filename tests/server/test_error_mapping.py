# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

"""Focused tests for HTTP server exception-to-error mapping."""

import httpx
import pytest

from openviking.models.model_error import ModelError, ModelErrorKind
from openviking.pyagfs.exceptions import (
    AGFSClientError,
    AGFSDirectoryNotEmptyError,
    AGFSHTTPError,
    AGFSInternalError,
    AGFSIsADirectoryError,
    AGFSNotADirectoryError,
    AGFSNotSupportedError,
    AGFSPluginError,
    AGFSResourceExhaustedError,
    GitConcurrentCommitError,
)
from openviking.server.error_mapping import map_exception
from openviking.server.models import ERROR_CODE_TO_HTTP_STATUS
from openviking.storage.errors import LockAcquisitionError, ResourceBusyError
from openviking.utils.circuit_breaker import CircuitBreaker, CircuitBreakerOpen
from openviking.utils.exceptions import AllCredentialsFailedError
from openviking_cli.exceptions import (
    FailedPreconditionError,
    InvalidArgumentError,
    InvalidURIError,
    NotFoundError,
    ResourceExhaustedError,
)


class _UpstreamHTTPError(Exception):
    def __init__(self, status_code: int, message: str):
        super().__init__(message)
        self.status_code = status_code


def _httpx_status_error(status_code: int, message: str) -> httpx.HTTPStatusError:
    request = httpx.Request("POST", "https://provider.example/v1/embeddings")
    response = httpx.Response(status_code, request=request)
    return httpx.HTTPStatusError(message, request=request, response=response)


def test_agfs_client_does_not_exist_maps_to_not_found():
    mapped = map_exception(
        AGFSClientError("path viking://missing does not exist"),
        resource="viking://missing",
        resource_type="file",
    )

    assert isinstance(mapped, NotFoundError)
    assert mapped.code == "NOT_FOUND"
    assert mapped.details == {"resource": "viking://missing", "type": "file"}


def test_agfs_client_invalid_uri_maps_to_invalid_uri():
    mapped = map_exception(
        AGFSClientError("Invalid URI: viking://"),
        resource="viking://",
    )

    assert isinstance(mapped, InvalidURIError)
    assert mapped.code == "INVALID_URI"
    assert mapped.details["uri"] == "viking://"


def test_agfs_http_status_keeps_storage_mapping():
    mapped = map_exception(
        AGFSHTTPError("Backend returned an error", 404),
        resource="viking://missing",
        resource_type="file",
    )

    assert isinstance(mapped, NotFoundError)
    assert mapped.code == "NOT_FOUND"
    assert mapped.message == "File not found: viking://missing"


@pytest.mark.parametrize(
    ("error", "expected_details"),
    [
        (AGFSIsADirectoryError("is a directory"), {"expected": "file", "actual": "directory"}),
        (IsADirectoryError("is a directory"), {"expected": "file", "actual": "directory"}),
        (AGFSNotADirectoryError("not a directory"), {}),
        (NotADirectoryError("not a directory"), {}),
        (AGFSPluginError("plugin error: not a directory: /resources/file.md"), {}),
        (AGFSClientError("not a directory"), {}),
        (ValueError("not a directory"), {}),
        (AGFSDirectoryNotEmptyError("directory not empty"), {}),
    ],
)
def test_file_directory_misuse_maps_to_invalid_argument(error, expected_details):
    mapped = map_exception(
        error,
        resource="viking://resources/docs",
        resource_type="file",
    )

    assert isinstance(mapped, InvalidArgumentError)
    assert mapped.code == "INVALID_ARGUMENT"
    assert ERROR_CODE_TO_HTTP_STATUS[mapped.code] == 400
    assert mapped.details == {
        "resource": "viking://resources/docs",
        **expected_details,
    }


def test_agfs_not_supported_maps_to_unimplemented():
    mapped = map_exception(AGFSNotSupportedError("git feature disabled"))

    assert mapped is not None
    assert mapped.code == "UNIMPLEMENTED"


def test_agfs_resource_limit_maps_to_resource_exhausted():
    mapped = map_exception(
        AGFSResourceExhaustedError("blob exceeds configured limit"),
        resource="viking://user/test/memories/experiences/example.md",
    )

    assert isinstance(mapped, ResourceExhaustedError)
    assert mapped.code == "RESOURCE_EXHAUSTED"


def test_value_error_invalid_uri_maps_to_invalid_uri():
    mapped = map_exception(ValueError("invalid viking URI: missing path"), resource="viking://")

    assert isinstance(mapped, InvalidURIError)
    assert mapped.code == "INVALID_URI"


def test_wrapped_upstream_401_maps_to_unauthenticated():
    try:
        raise RuntimeError("OpenAI VLM completion failed") from _UpstreamHTTPError(
            401, "OpenAI API error: api_key is required"
        )
    except RuntimeError as exc:
        mapped = map_exception(exc)

    assert mapped is not None
    assert mapped.code == "UNAUTHENTICATED"
    assert mapped.details["upstream_status_code"] == 401

    for model_err, expected_code, expected_status in (
        (
            ModelError(
                ModelErrorKind.AUTHENTICATION_ERROR,
                "MiniMax error 1004: invalid key",
                provider="minimax",
            ),
            "UNAUTHENTICATED",
            401,
        ),
        (
            ModelError(
                ModelErrorKind.QUOTA_EXHAUSTED,
                "MiniMax error 1008: insufficient balance",
                provider="minimax",
            ),
            "RESOURCE_EXHAUSTED",
            429,
        ),
        (
            ModelError(
                ModelErrorKind.CONTENT_SAFETY,
                "Model output was filtered (finish_reason=content_filter).",
                provider="openai",
            ),
            "INVALID_ARGUMENT",
            400,
        ),
        (
            ModelError(
                ModelErrorKind.INPUT_TOO_LARGE,
                "input (8192 tokens) is too large to process",
                provider="openai",
                status_code=500,
            ),
            "INVALID_ARGUMENT",
            400,
        ),
        (
            RuntimeError("Volcengine embedding failed: Error code: 429 - quota"),
            "RESOURCE_EXHAUSTED",
            429,
        ),
    ):
        mapped_model = map_exception(model_err)
        assert mapped_model is not None
        assert mapped_model.code == expected_code
        assert ERROR_CODE_TO_HTTP_STATUS[mapped_model.code] == expected_status
    assert map_exception(RuntimeError("Volcengine embedding failed: request req-401-abcd")) is None


def test_upstream_provider_payload_message_is_not_duplicated():
    provider_error = (
        "Error code: 401 - {'error': {'code': 'AuthenticationError', "
        "'message': \"The API key doesn\\'t exist. Request id: req-1\", "
        "'param': '', 'type': 'Unauthorized'}}, request_id: req-1"
    )
    try:
        raise RuntimeError(f"Volcengine embedding failed: {provider_error}") from (
            _UpstreamHTTPError(401, provider_error)
        )
    except RuntimeError as exc:
        mapped = map_exception(exc)

    assert mapped is not None
    assert mapped.code == "UNAUTHENTICATED"
    assert mapped.message == (
        "Upstream model authentication failed (HTTP 401): "
        "The API key doesn't exist. Request id: req-1"
    )
    assert mapped.message.count("The API key doesn't exist") == 1
    assert "Error code: 401" not in mapped.message


@pytest.mark.parametrize(
    ("status", "message", "expected_code"),
    [
        (429, "Volcengine embedding failed: AccountQuotaExceeded", "RESOURCE_EXHAUSTED"),
        (503, "Embedding service unavailable while checking quota", "UNAVAILABLE"),
        (504, "Embedding request timed out", "DEADLINE_EXCEEDED"),
        (429, "OpenAI embedding failed: api_key is required", "RESOURCE_EXHAUSTED"),
    ],
)
def test_upstream_status_survives_circuit_breaker(status, message, expected_code, monkeypatch):
    error = _httpx_status_error(status, message)
    breaker = CircuitBreaker(failure_threshold=1, reset_timeout=10)
    monkeypatch.setattr("openviking.utils.circuit_breaker.time.monotonic", lambda: 1000)
    breaker.record_failure(error)

    for _ in range(2):
        with pytest.raises(CircuitBreakerOpen) as blocked:
            breaker.check()
        for exc in (error, blocked.value):
            mapped = map_exception(exc)
            assert mapped is not None
            assert mapped.code == expected_code
            assert ERROR_CODE_TO_HTTP_STATUS[mapped.code] == status
            assert mapped.details["upstream_status_code"] == status

    # A failed recovery probe replaces the previous reason; recovery releases it.
    monkeypatch.setattr("openviking.utils.circuit_breaker.time.monotonic", lambda: 1011)
    breaker.check()
    breaker.record_failure(_httpx_status_error(502, "Embedding API error: Bad Gateway"))
    with pytest.raises(CircuitBreakerOpen) as blocked:
        breaker.check()
    assert map_exception(blocked.value).details["upstream_status_code"] == 502
    breaker.record_success()
    breaker.check()
    breaker.record_failure(RuntimeError("Unexpected tensor shape"))
    with pytest.raises(CircuitBreakerOpen) as blocked:
        breaker.check()
    assert map_exception(blocked.value) is None


@pytest.mark.parametrize(
    ("errors", "expected_code", "expected_status"),
    [
        (
            [_UpstreamHTTPError(429, "quota exhausted"), _UpstreamHTTPError(429, "rate limit")],
            "RESOURCE_EXHAUSTED",
            429,
        ),
        (
            [ModelError(ModelErrorKind.TRANSIENT_SERVICE_ERROR, "Bad Gateway", status_code=502)],
            "UNAVAILABLE",
            503,
        ),
        (
            [httpx.ReadTimeout("Request timed out."), httpx.ConnectTimeout("Request timed out.")],
            "DEADLINE_EXCEEDED",
            504,
        ),
        (
            [httpx.ConnectError("Connection refused"), httpx.ReadError("Connection reset")],
            "UNAVAILABLE",
            503,
        ),
        (
            [
                _UpstreamHTTPError(401, "invalid_api_key"),
                _UpstreamHTTPError(401, "invalid_api_key"),
            ],
            "UNAUTHENTICATED",
            401,
        ),
        (
            [_UpstreamHTTPError(401, "invalid_api_key"), httpx.ReadTimeout("Request timed out.")],
            "INTERNAL",
            500,
        ),
        (
            [httpx.ReadTimeout("Request timed out."), _UpstreamHTTPError(401, "invalid_api_key")],
            "INTERNAL",
            500,
        ),
        (
            [httpx.ReadTimeout("Request timed out."), RuntimeError("Unexpected tensor shape")],
            "INTERNAL",
            500,
        ),
        (
            [
                ValueError("Embedding provider api_key is required"),
                httpx.ReadTimeout("Request timed out."),
            ],
            "INTERNAL",
            500,
        ),
    ],
)
def test_upstream_failures_keep_their_status_through_wrappers(
    errors, expected_code, expected_status
):
    failures = []
    for index, error in enumerate(errors):
        wrapped = RuntimeError(f"Volcengine embedding failed: {error}")
        wrapped.__cause__ = error
        failures.append((f"credential-{index}", "unknown", wrapped, index))

    aggregate = AllCredentialsFailedError(failures)
    outer = RuntimeError(f"Embedding failed: {aggregate}")
    outer.__cause__ = aggregate
    mapped = map_exception(outer)

    assert mapped is not None
    assert mapped.code == expected_code
    assert ERROR_CODE_TO_HTTP_STATUS[mapped.code] == expected_status
    if expected_code == "INTERNAL":
        assert mapped.message == str(outer)
    else:
        assert mapped.details["upstream_error_type"] == "AllCredentialsFailedError"

    breaker = CircuitBreaker(failure_threshold=1)
    breaker.record_failure(outer)
    with pytest.raises(CircuitBreakerOpen) as blocked:
        breaker.check()
    mapped = map_exception(blocked.value)
    assert mapped.code == expected_code
    assert ERROR_CODE_TO_HTTP_STATUS[mapped.code] == expected_status


def test_model_api_key_configuration_error_maps_to_failed_precondition():
    mapped = map_exception(ValueError("VLM configuration requires 'api_key' to be set"))

    assert isinstance(mapped, FailedPreconditionError)
    assert mapped.code == "FAILED_PRECONDITION"


def test_bare_model_api_key_required_maps_to_failed_precondition():
    mapped = map_exception(ValueError("api_key is required"))

    assert isinstance(mapped, FailedPreconditionError)
    assert mapped.code == "FAILED_PRECONDITION"


def test_resource_busy_maps_to_structured_conflict():
    mapped = map_exception(
        ResourceBusyError(
            "Reexact is busy: viking://resources/docs/a.md",
            uri="viking://resources/docs/a.md",
            conflict_type="path_busy",
            retryable=True,
        ),
        resource="viking://resources/docs",
    )

    assert mapped is not None
    assert mapped.code == "CONFLICT"
    assert mapped.details == {
        "resource": "viking://resources/docs/a.md",
        "uri": "viking://resources/docs/a.md",
        "conflict_type": "path_busy",
        "retryable": True,
    }


@pytest.mark.parametrize(
    ("error", "expected_code", "expected_status"),
    [
        (LockAcquisitionError("Failed to acquire exact lock"), "CONFLICT", 409),
        (AGFSInternalError("invalid lock token: missing ':' in token"), "INTERNAL", 500),
        (AGFSInternalError("lock I/O error: failed to create lock dir"), "INTERNAL", 500),
        (AGFSInternalError("AES-GCM authentication failed: aead::Error"), "INTERNAL", 500),
        (AGFSPluginError("plugin error: backend connection lost"), "UNAVAILABLE", 503),
    ],
)
def test_storage_conflicts_remain_distinct_from_failures(error, expected_code, expected_status):
    mapped = map_exception(
        error,
        resource="viking://resources/docs/a.md",
    )

    assert mapped is not None
    assert mapped.code == expected_code
    assert ERROR_CODE_TO_HTTP_STATUS[mapped.code] == expected_status
    if expected_code == "CONFLICT":
        assert mapped.details == {
            "resource": "viking://resources/docs/a.md",
            "uri": "viking://resources/docs/a.md",
            "conflict_type": "path_busy",
            "retryable": True,
        }


def test_git_concurrent_commit_maps_to_conflict():
    err = GitConcurrentCommitError("ref moved")
    mapped = map_exception(err)
    assert mapped is not None
    assert mapped.code == "CONFLICT"
    assert ERROR_CODE_TO_HTTP_STATUS.get(mapped.code) == 409
    assert mapped.details == {"conflict_type": "git_ref_cas", "retryable": True}


def test_upstream_provider_echoed_credential_is_redacted():
    """A provider that echoes the request credential must not put it in the error."""
    provider_error = (
        "Error code: 401 - {'error': {'message': "
        '"Incorrect API key provided: sk-or-v1-0123456789abcdef. '
        'You can find your API key at https://openrouter.ai/keys"}}'
    )
    try:
        raise RuntimeError(f"OpenAI VLM completion failed: {provider_error}") from (
            _UpstreamHTTPError(401, provider_error)
        )
    except RuntimeError as exc:
        mapped = map_exception(exc)

    assert mapped is not None
    assert mapped.code == "UNAUTHENTICATED"
    assert "sk-or-v1-0123456789abcdef" not in mapped.message
    assert "sk-or-v1-0123456789abcdef" not in str(mapped.details)
    assert "[REDACTED]" in mapped.message
    # message and details must carry the same redacted text
    assert mapped.details["upstream_message"] in mapped.message


def test_upstream_assignment_credential_is_redacted():
    provider_error = "Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig rejected"
    try:
        raise RuntimeError("VLM call failed") from _UpstreamHTTPError(401, provider_error)
    except RuntimeError as exc:
        mapped = map_exception(exc)

    assert mapped is not None
    assert "eyJhbGciOiJIUzI1NiJ9.payload.sig" not in mapped.message
    assert "eyJhbGciOiJIUzI1NiJ9.payload.sig" not in str(mapped.details)


def test_upstream_message_without_credentials_is_unchanged():
    """Redaction must not alter diagnostics that carry no secret."""
    provider_error = (
        "Error code: 429 - {'error': {'message': 'Rate limit reached for model bge-m3'}}"
    )
    try:
        raise RuntimeError("Embedding call failed") from _UpstreamHTTPError(429, provider_error)
    except RuntimeError as exc:
        mapped = map_exception(exc)

    assert mapped is not None
    assert mapped.code == "RESOURCE_EXHAUSTED"
    assert mapped.details["upstream_message"] == "Rate limit reached for model bge-m3"


def test_git_auth_failure_remains_a_client_error():
    from openviking.server.responses import error_response, response_from_result
    from openviking.utils.git_auth import GIT_AUTH_FAILED, raise_git_auth_error
    from openviking_cli.exceptions import OpenVikingError

    with pytest.raises(OpenVikingError) as caught:
        raise_git_auth_error(b"fatal: Authentication failed")
    error = map_exception(caught.value)
    assert error.code == GIT_AUTH_FAILED
    assert ERROR_CODE_TO_HTTP_STATUS.get(error.code, 500) == 400
    assert error_response(error.code, error.message).status_code == 400
    assert (
        response_from_result(
            {"status": "error", "code": error.code, "errors": [error.message]}
        ).status_code
        == 400
    )
