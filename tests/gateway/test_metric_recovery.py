# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
import asyncio
import base64
import json
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from openviking_gateway.host_metrics import HEADER as METRICS_HEADER
from openviking_gateway.metric_recovery import HEADER, PREFIX, RecoveryWriter, recovery_writer
from openviking_gateway.observe import RequestRecord
from openviking_gateway.proxy import filtered_headers

ATTEMPT = "a" * 32 + "." + "b" * 32
SCOPE = "d" * 64


def request(app, *, scope=SCOPE, attempt=ATTEMPT, enabled="1"):
    req = SimpleNamespace(
        headers={
            HEADER: scope,
            "x-openviking-request-metrics": enabled,
            "x-openviking-metric-attempt": attempt,
            "x-openviking-resource-id": "private-resource",
        },
        method="POST",
        scope={},
        url=SimpleNamespace(path="/v1/chat/completions"),
    )
    r = RequestRecord(app, req)
    r.identify({"id": "private-key", "account": "private-account", "user_id": "private-user"})
    r.metrics.update(
        kind="user",
        session="private-session",
        session_source="new",
        recall_reason="ok",
        recall_count=2,
        protocol="openai",
        upstream_status=200,
    )
    r.main_forwarded = True
    r.main_send_us = 123456
    r.fail(499, "client_disconnected")
    return r


def application(trusted=True):
    return SimpleNamespace(
        state=SimpleNamespace(
            config=SimpleNamespace(trusted_host_headers=trusted, request_log_sink="store"),
            management=SimpleNamespace(log=AsyncMock()),
        )
    )


async def test_disconnect_before_headers_and_duplicate_finalizer(monkeypatch):
    redis = pytest.importorskip("redis.asyncio")
    app = application()
    client = SimpleNamespace(set=AsyncMock(side_effect=[TimeoutError(), True]), aclose=AsyncMock())
    monkeypatch.setattr(redis.Redis, "from_url", lambda *a, **k: client)
    monkeypatch.setenv("OPENVIKING_GATEWAY_METRIC_REDIS_URL", "redis://localhost")
    monkeypatch.setenv("OPENVIKING_GATEWAY_SESSION_HMAC_KEY", "x" * 32)
    async with recovery_writer(app):
        r = request(app)
        # Neither headers() nor decorate() was reached. Sink failure cannot cancel recovery.
        app.state.management.log.side_effect = RuntimeError()
        await r.emit()
        await r.emit()
    client.aclose.assert_awaited_once()
    assert client.set.await_count == 2
    first, second = client.set.await_args_list
    assert first == second
    key, raw = first.args
    assert key == PREFIX + SCOPE
    assert first.kwargs == {"ex": 900, "nx": True}
    receipt = json.loads(raw)
    assert receipt["scope"] == SCOPE
    data = base64.urlsafe_b64decode(receipt["metrics"])
    assert b"private-" not in data and b"private-" not in raw
    m = json.loads(data)
    assert m["main_send_us"] == 123456 and m["forwarded"] is True
    assert m["metric_attempt"] == ATTEMPT and m["recall_count"] == 2
    assert m["recall_outcome"] == "hit" and len(m["session_key"]) == 64
    assert "upstream_status" not in m


async def test_untrusted_disabled_or_malformed_never_persisted(monkeypatch):
    monkeypatch.delenv("OPENVIKING_GATEWAY_METRIC_REDIS_URL", raising=False)
    app = application()
    async with recovery_writer(app):
        assert not hasattr(app.state, "metric_recovery")
    writer = RecoveryWriter(None)
    for trusted, kwargs in (
        (False, {}),
        (True, {"enabled": "0"}),
        (True, {"attempt": "bad"}),
        (True, {"scope": "bad"}),
    ):
        app = application(trusted)
        app.state.metric_recovery = writer
        await request(app, **kwargs).emit()
    assert writer.queue.empty()
    assert not filtered_headers({HEADER: SCOPE}, request=True)
    assert not filtered_headers({HEADER: SCOPE})


async def test_saturation_and_redis_failure_are_isolated():
    app = application()
    client = SimpleNamespace(set=AsyncMock(side_effect=TimeoutError()))
    writer = RecoveryWriter(client, capacity=1)
    app.state.metric_recovery = writer
    await request(app).emit()
    await request(app).emit()
    assert writer.dropped == 1
    task = asyncio.create_task(writer.run())
    try:
        await asyncio.wait_for(writer.queue.join(), 2)
        assert client.set.await_count == 3 and writer.failed == 1
        assert app.state.management.log.await_count == 2
    finally:
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)


@pytest.mark.parametrize("length", [0, 31, 32])
def test_session_coverage_on_headers_and_recovery(monkeypatch, length):
    monkeypatch.setenv("OPENVIKING_GATEWAY_SESSION_HMAC_KEY", "x" * length)
    writer = RecoveryWriter(None)
    keys = []
    for session, source in (("one", "new"), ("one", "reply_match"), ("two", "header")):
        r = request(application())
        r.metrics.update(session="private-" + session, session_source=source)
        header = r.headers()[METRICS_HEADER]
        writer.offer(r)
        _, data = writer.queue.get_nowait()
        receipt = json.loads(data)["metrics"]
        for encoded in (header, receipt):
            raw = base64.urlsafe_b64decode(encoded)
            assert b"private-" not in raw
            facts = json.loads(raw)
            assert facts["session_source"] == source
            if length < 32:
                assert "session_key" not in facts
            else:
                assert len(facts["session_key"]) == 64
                keys.append(facts["session_key"])
    if keys:
        assert len(set(keys[:4])) == len(set(keys[4:])) == 1
        assert keys[0] != keys[-1]
