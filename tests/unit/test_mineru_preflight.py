# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Unit tests for the MinerU startup preflight (wait_for_mineru_ready)."""

import httpx
import pytest

from openviking.service.mineru_preflight import wait_for_mineru_ready

ENDPOINT = "http://127.0.0.1:8000"
HEALTH_URL = "http://127.0.0.1:8000/health"


class _FakeResponse:
    def __init__(self, status_code=200, payload=None, json_error=None):
        self.status_code = status_code
        self._payload = payload
        self._json_error = json_error

    def json(self):
        if self._json_error is not None:
            raise self._json_error
        return self._payload


def _make_fake_client(get_handler):
    class _FakeClient:
        def __init__(self, **kwargs):
            self.kwargs = kwargs

        async def __aenter__(self):
            return self

        async def __aexit__(self, *exc):
            return False

        async def get(self, url, **kwargs):
            return get_handler(url)

    return _FakeClient


@pytest.fixture
def patch_httpx(monkeypatch):
    def _apply(get_handler):
        monkeypatch.setattr(httpx, "AsyncClient", _make_fake_client(get_handler))

    return _apply


@pytest.mark.asyncio
async def test_ready_immediately(patch_httpx):
    patch_httpx(lambda url: _FakeResponse(payload={"protocol_version": 2, "status": "healthy"}))

    # Should return without raising.
    await wait_for_mineru_ready(ENDPOINT)


@pytest.mark.asyncio
async def test_ready_after_unhealthy(patch_httpx):
    calls = {"count": 0}

    def handler(url):
        calls["count"] += 1
        if calls["count"] == 1:
            return _FakeResponse(status_code=503, payload={"status": "starting"})
        return _FakeResponse(payload={"protocol_version": 2, "status": "healthy"})

    patch_httpx(handler)

    await wait_for_mineru_ready(ENDPOINT)
    assert calls["count"] == 2


@pytest.mark.asyncio
async def test_timeout_raises(patch_httpx):
    patch_httpx(lambda url: _FakeResponse(payload={"protocol_version": 2, "status": "unhealthy"}))

    with pytest.raises(RuntimeError) as exc_info:
        await wait_for_mineru_ready(ENDPOINT, timeout=0.05)

    message = str(exc_info.value)
    assert HEALTH_URL in message
    assert ENDPOINT in message
    assert "status='unhealthy'" in message


@pytest.mark.asyncio
async def test_network_error_raises(patch_httpx):
    def handler(url):
        raise httpx.ConnectError("connection refused")

    patch_httpx(handler)

    with pytest.raises(RuntimeError) as exc_info:
        await wait_for_mineru_ready(ENDPOINT, timeout=0.05)

    message = str(exc_info.value)
    assert HEALTH_URL in message
    assert "connection refused" in message


@pytest.mark.asyncio
async def test_hosted_preflight_distinguishes_missing_batch_from_bad_endpoint(patch_httpx):
    status_code = 200
    code = -60012

    def handler(url):
        assert url.startswith(f"{ENDPOINT}/extract-results/batch/")
        return _FakeResponse(status_code=status_code, payload={"code": code})

    patch_httpx(handler)

    await wait_for_mineru_ready(ENDPOINT, token="test-token")
    code = "A0211"
    with pytest.raises(RuntimeError, match="A0211"):
        await wait_for_mineru_ready(ENDPOINT, timeout=0.05, token="test-token")

    status_code = 404
    code = None
    with pytest.raises(RuntimeError, match="HTTP 404"):
        await wait_for_mineru_ready(ENDPOINT, timeout=0.05, token="test-token")


def _route_handler(routes):
    """Route health probes by path; unlisted paths answer 404 like FastAPI."""

    def handler(url):
        path = url.split("://", 1)[-1].split("/", 1)[-1]
        path = "/" + path
        if path in routes:
            return routes[path]
        return _FakeResponse(status_code=404, payload={"detail": "Not Found"})

    return handler


@pytest.mark.asyncio
async def test_v1_health_reports_sync_protocol(patch_httpx):
    patch_httpx(
        _route_handler(
            {
                "/v1/health": _FakeResponse(
                    payload={
                        "status": "ok",
                        "version": "4.0.12",
                        "features": {"output_formats": ["markdown", "zip"]},
                    }
                )
            }
        )
    )

    protocol = await wait_for_mineru_ready(ENDPOINT)

    assert protocol is not None
    assert protocol.mode == "v1"
    assert protocol.variant == "sync"
    assert protocol.version == "4.0.12"


@pytest.mark.asyncio
async def test_v1_health_with_task_output_formats_reports_tasks(patch_httpx):
    patch_httpx(
        _route_handler(
            {
                "/v1/health": _FakeResponse(
                    payload={
                        "status": "ok",
                        "version": "4.4.3",
                        "features": {"task_output_formats": ["default"], "sources": ["upload"]},
                    }
                )
            }
        )
    )

    protocol = await wait_for_mineru_ready(ENDPOINT, api_mode="v1")

    assert protocol is not None
    assert protocol.variant == "tasks"


@pytest.mark.asyncio
async def test_legacy_route_keeps_a_3x_endpoint_on_the_legacy_protocol(patch_httpx):
    patch_httpx(
        _route_handler(
            {
                "/health": _FakeResponse(payload={"protocol_version": 2, "status": "healthy"}),
                "/v1/health": _FakeResponse(payload={"status": "ok", "version": "4.0.12"}),
            }
        )
    )

    protocol = await wait_for_mineru_ready(ENDPOINT)

    assert protocol is not None
    assert protocol.mode == "legacy"


@pytest.mark.asyncio
async def test_explicit_legacy_mode_never_probes_v1(patch_httpx):
    calls = []

    def handler(url):
        calls.append(url)
        return _FakeResponse(status_code=404, payload={"detail": "Not Found"})

    patch_httpx(handler)

    with pytest.raises(RuntimeError) as exc_info:
        await wait_for_mineru_ready(ENDPOINT, timeout=0.05, api_mode="legacy")

    assert all(url.endswith("/health") for url in calls)
    assert "/v1/health" not in str(exc_info.value)
    assert "404" in str(exc_info.value)


@pytest.mark.asyncio
async def test_unhealthy_legacy_service_does_not_probe_v1(patch_httpx):
    calls = []

    def handler(url):
        calls.append(url)
        return _FakeResponse(status_code=503, payload={"status": "starting"})

    patch_httpx(handler)

    with pytest.raises(RuntimeError):
        await wait_for_mineru_ready(ENDPOINT, timeout=0.05)

    assert all(url.endswith("/health") for url in calls)
