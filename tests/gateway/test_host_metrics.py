# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
import base64
import json
from types import SimpleNamespace

from openviking_gateway.host_metrics import HEADER
from openviking_gateway.observe import RequestRecord
from openviking_gateway.proxy import filtered_headers


def record(trusted=True, enabled=True, attempt=""):
    app = SimpleNamespace(
        state=SimpleNamespace(config=SimpleNamespace(trusted_host_headers=trusted))
    )
    request = SimpleNamespace(
        headers={
            HEADER.lower(): "1" if enabled else "0",
            "x-openviking-metric-attempt": attempt,
        },
        url=SimpleNamespace(path="/v1/messages"),
        scope={},
        method="POST",
    )
    return RequestRecord(app, request)


def decode(r):
    return json.loads(base64.urlsafe_b64decode(r.headers()[HEADER]))


def test_no_client_or_provider_metrics():
    assert HEADER not in record(False).headers()
    assert HEADER not in record(enabled=False).headers()
    assert HEADER not in filtered_headers({HEADER: "forged"})
    assert HEADER not in filtered_headers({HEADER: "1"}, request=True)


def test_main_attempt_and_session_isolation(monkeypatch):
    r = record()
    r.attempted = True
    assert not decode(r)["forwarded"]
    r.identify({"id": "credential", "account": "account", "user_id": "member-secret"})
    r.main_forwarded = True
    r.metrics.update(
        kind="user",
        protocol="anthropic",
        session="private-session",
        session_source="new",
        recall_reason="recall_timeout",
        recall_count=0,
        added_ms=930,
        pre_forward_summary_ms=800,
    )
    monkeypatch.delenv("OPENVIKING_GATEWAY_SESSION_HMAC_KEY", raising=False)
    assert "session_key" not in decode(r)
    monkeypatch.setenv("OPENVIKING_GATEWAY_SESSION_HMAC_KEY", "x" * 32)
    facts = decode(r)
    assert facts["forwarded"] and facts["recall_outcome"] == "timeout"
    assert facts["added_ms"] - facts["summary_ms"] == 130
    assert "private-session" not in str(facts) and "member-secret" not in str(facts)
    r.metrics["session_source"] = "reply_match"
    assert decode(r)["session_key"] == facts["session_key"]
    r.user_id = "another"
    assert decode(r)["session_key"] != facts["session_key"]


async def test_main_send_boundaries():
    import asyncio
    import socket

    import aiohttp
    import pytest

    from openviking_gateway.host_metrics import forwarding_trace

    async def run():
        r = record()
        r.metrics.update(added_ms=0, pre_forward_summary_ms=0)
        async with aiohttp.ClientSession(trace_configs=[forwarding_trace()]) as client:
            with socket.socket() as refused:
                refused.bind(("127.0.0.1", 0))
                with pytest.raises(aiohttp.ClientConnectorError):
                    await client.post(
                        f"http://127.0.0.1:{refused.getsockname()[1]}", trace_request_ctx=r
                    )
            assert not decode(r)["forwarded"] and "added_ms" not in decode(r)

            async def reply(reader, writer):
                await reader.readuntil(b"\r\n\r\n")
                writer.write(b"HTTP/1.1 503 Busy\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
                await writer.drain()
                writer.close()

            async with await asyncio.start_server(reply, "127.0.0.1", 0) as server:
                url = f"http://127.0.0.1:{server.sockets[0].getsockname()[1]}"
                await client.post(url)
                assert not r.main_forwarded
                await client.post(url, trace_request_ctx=r)
                first = decode(r)
                assert first["forwarded"] and first["added_ms"] >= 0
                assert first["main_send_us"] > 0 and first["summary_attempted"] is False
                await client.post(url, trace_request_ctx=r)
                assert decode(r) == first

    await run()


def test_attempt_scope_and_summary_only():
    attempt = "a" * 32 + "." + "b" * 32
    r = record(attempt=attempt)
    r.summary_attempted = True
    facts = decode(r)
    assert facts["metric_attempt"] == attempt
    assert facts["summary_attempted"] and not facts["forwarded"]
    assert "main_send_us" not in facts
    assert "metric_attempt" not in decode(record(attempt="bad"))
    assert "metric_attempt" not in record(trusted=False, attempt=attempt).metrics
    assert not filtered_headers({"X-OpenViking-Metric-Attempt": attempt}, request=True)


def test_recall_outcomes_never_imply_a_session_or_a_hit():
    r = record()
    assert "recall_outcome" not in decode(r)
    for reason, degradation, outcome in (
        ("disabled", [], "skipped"),
        ("recall_timeout", ["recall_failed"], "timeout"),
        ("openviking_error", ["recall_failed"], "error"),
        ("empty", [], "empty"),
    ):
        r.metrics.update(recall_reason=reason, recall_count=0, degradations=degradation)
        facts = decode(r)
        assert facts["recall_outcome"] == outcome and facts["recall_count"] == 0
        assert "session_key" not in facts
