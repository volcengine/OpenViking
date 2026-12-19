# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

"""Request ID validation, propagation, and logging tests."""

from __future__ import annotations

import asyncio
import gc
import logging
import weakref
from types import SimpleNamespace
from uuid import UUID

import httpx
from fastapi import FastAPI, Request

from openviking.metrics.datasources import HttpRequestLifecycleDataSource
from openviking.observability.context import get_root_observability_context
from openviking.observability.http_observability_middleware import (
    HTTPObservabilityMiddleware,
)
from openviking.server.app import create_app
from openviking.server.config import ServerConfig
from openviking.server.request_id import REQUEST_ID_HEADER, RequestIdMiddleware


class _CaptureHandler(logging.Handler):
    def __init__(self, records: list[logging.LogRecord]) -> None:
        super().__init__()
        self._records = records

    def emit(self, record: logging.LogRecord) -> None:
        self._records.append(record)


def _make_test_app() -> FastAPI:
    app = FastAPI()
    app.add_middleware(HTTPObservabilityMiddleware)
    app.add_middleware(RequestIdMiddleware)
    return app


async def _request(app: FastAPI, path: str, **kwargs) -> httpx.Response:
    transport = httpx.ASGITransport(app=app, raise_app_exceptions=False)
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
        return await client.get(path, **kwargs)


def _assert_generated_request_id(value: str) -> None:
    assert UUID(value).version == 4


async def test_request_context_is_reused_and_released_after_response() -> None:
    app = _make_test_app()
    payload_refs = []

    class RequestPayload:
        pass

    @app.get("/items/{item_id}")
    async def item(item_id: str, request: Request):
        request.state.payload = RequestPayload()
        payload_refs.append(weakref.ref(request.state.payload))
        root = get_root_observability_context()
        return {"item_id": item_id, "observability_request_id": root.request_id}

    gc_was_enabled = gc.isenabled()
    gc.disable()
    try:
        response = await _request(
            app,
            "/items/42",
            headers={REQUEST_ID_HEADER: "resource-import-20260728-001"},
        )
        assert get_root_observability_context() is None
        assert payload_refs[0]() is None
    finally:
        if gc_was_enabled:
            gc.enable()

    assert response.status_code == 200
    assert response.headers[REQUEST_ID_HEADER] == "resource-import-20260728-001"
    assert response.json()["observability_request_id"] == "resource-import-20260728-001"


async def test_missing_request_id_generates_uuid_for_health_and_cors_exposes_it(
    client: httpx.AsyncClient,
) -> None:
    response = await client.get(
        "/health",
        headers={"Origin": "https://example.test"},
    )

    assert response.status_code == 200
    _assert_generated_request_id(response.headers[REQUEST_ID_HEADER])
    assert REQUEST_ID_HEADER.lower() in response.headers["Access-Control-Expose-Headers"].lower()


async def test_invalid_request_ids_are_replaced_without_logging_raw_values() -> None:
    app = _make_test_app()
    records: list[logging.LogRecord] = []
    server_logger = logging.getLogger("openviking")

    handler = _CaptureHandler(records)
    completion_logger = logging.getLogger("openviking.observability.http")
    level = completion_logger.level
    completion_logger.setLevel(logging.INFO)
    server_logger.addHandler(handler)
    try:
        cases = [
            [(REQUEST_ID_HEADER, "")],
            [(REQUEST_ID_HEADER, "contains spaces")],
            [(REQUEST_ID_HEADER, "x" * 129)],
            [(REQUEST_ID_HEADER, "first"), (REQUEST_ID_HEADER, "second")],
        ]
        responses = [await _request(app, "/items", headers=headers) for headers in cases]
    finally:
        server_logger.removeHandler(handler)
        completion_logger.setLevel(level)

    assert all(response.status_code == 404 for response in responses)
    for response in responses:
        _assert_generated_request_id(response.headers[REQUEST_ID_HEADER])
    completion_records = [record for record in records if hasattr(record, "http_status_code")]
    assert [record.request_id for record in completion_records] == [
        response.headers[REQUEST_ID_HEADER] for response in responses
    ]
    rendered = "\n".join(record.getMessage() for record in records)
    assert all(raw not in rendered for raw in ("contains spaces", "x" * 129, "first", "second"))


async def test_request_id_with_slash_suffix_is_accepted_verbatim() -> None:
    app = _make_test_app()

    @app.get("/items/{item_id}")
    async def item(item_id: str):
        return {"item_id": item_id}

    response = await _request(
        app,
        "/items/42",
        headers={REQUEST_ID_HEADER: "4257d51f-61c7-49d4-b78d-773e19a2c461/g6hr"},
    )

    assert response.status_code == 200
    assert response.headers[REQUEST_ID_HEADER] == "4257d51f-61c7-49d4-b78d-773e19a2c461/g6hr"


async def test_unhandled_500_keeps_request_id_for_log_and_response(monkeypatch) -> None:
    app = create_app(config=ServerConfig(), service=SimpleNamespace())
    records: list[logging.LogRecord] = []
    completed_requests: list[dict] = []
    monkeypatch.setattr(
        HttpRequestLifecycleDataSource,
        "record_request",
        lambda **kwargs: completed_requests.append(kwargs),
    )
    server_logger = logging.getLogger("openviking")

    handler = _CaptureHandler(records)
    server_logger.addHandler(handler)

    @app.get("/_request-id-test/boom")
    async def boom():
        raise RuntimeError("synthetic failure")

    try:
        response = await _request(
            app,
            "/_request-id-test/boom",
            headers={REQUEST_ID_HEADER: "failed-request-001"},
        )
    finally:
        server_logger.removeHandler(handler)

    assert response.status_code == 500
    assert response.headers[REQUEST_ID_HEADER] == "failed-request-001"
    error_records = [
        record
        for record in records
        if record.name == "openviking.server.app" and "Unhandled exception" in record.getMessage()
    ]
    assert len(error_records) == 1
    assert error_records[0].request_id == "failed-request-001"
    assert "request_id=" not in error_records[0].getMessage()
    assert len(completed_requests) == 1
    assert completed_requests[0]["error_code"] == "INTERNAL"
    assert completed_requests[0]["error_message"] == "Internal server error"
    assert completed_requests[0]["error_details"] is None
    assert "synthetic failure" not in str(completed_requests[0])


async def test_mapped_exception_audit_matches_public_response(monkeypatch) -> None:
    app = create_app(config=ServerConfig(), service=SimpleNamespace())
    completed_requests: list[dict] = []
    monkeypatch.setattr(
        HttpRequestLifecycleDataSource,
        "record_request",
        lambda **kwargs: completed_requests.append(kwargs),
    )

    @app.get("/_request-id-test/invalid")
    async def invalid():
        raise ValueError("invalid page size")

    response = await _request(app, "/_request-id-test/invalid")

    assert response.status_code == 400
    assert response.json()["error"]["code"] == "INVALID_ARGUMENT"
    assert len(completed_requests) == 1
    assert completed_requests[0]["status"] == "400"
    assert completed_requests[0]["error_code"] == "INVALID_ARGUMENT"
    assert completed_requests[0]["error_message"] == "invalid page size"
    assert completed_requests[0]["error_details"] == response.json()["error"]["details"]


async def test_concurrent_requests_do_not_mix_or_leak_request_ids() -> None:
    app = _make_test_app()
    records: list[logging.LogRecord] = []
    server_logger = logging.getLogger("openviking")
    business_logger = logging.getLogger("openviking.service.concurrent_test")

    handler = _CaptureHandler(records)
    server_logger.addHandler(handler)
    gate = asyncio.Event()
    arrivals = 0

    @app.get("/work/{label}")
    async def work(label: str):
        nonlocal arrivals
        arrivals += 1
        if arrivals == 2:
            gate.set()
        await gate.wait()
        business_logger.info("finished label=%s", label)
        return {"label": label}

    try:
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
            first, second = await asyncio.wait_for(
                asyncio.gather(
                    client.get("/work/first", headers={REQUEST_ID_HEADER: "request-first"}),
                    client.get("/work/second", headers={REQUEST_ID_HEADER: "request-second"}),
                ),
                timeout=2,
            )
    finally:
        server_logger.removeHandler(handler)

    assert first.headers[REQUEST_ID_HEADER] == "request-first"
    assert second.headers[REQUEST_ID_HEADER] == "request-second"
    business_records = [record for record in records if record.name == business_logger.name]
    assert {record.args[0]: record.request_id for record in business_records} == {
        "first": "request-first",
        "second": "request-second",
    }


async def test_completion_log_includes_client_addr() -> None:
    app = _make_test_app()
    records: list[logging.LogRecord] = []
    server_logger = logging.getLogger("openviking")
    handler = _CaptureHandler(records)
    completion_logger = logging.getLogger("openviking.observability.http")
    level = completion_logger.level
    completion_logger.setLevel(logging.INFO)
    server_logger.addHandler(handler)

    @app.get("/items/{item_id}")
    async def item(item_id: str):
        return {"item_id": item_id}

    try:
        transport = httpx.ASGITransport(app=app, client=("10.0.0.4", 51000))
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
            response = await client.get("/items/42")
    finally:
        server_logger.removeHandler(handler)
        completion_logger.setLevel(level)

    assert response.status_code == 200
    completion_records = [record for record in records if hasattr(record, "http_status_code")]
    assert len(completion_records) == 1
    assert completion_records[0].client_addr == "10.0.0.4:51000"
    assert "client_addr=10.0.0.4:51000" in completion_records[0].getMessage()
