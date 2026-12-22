# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
import asyncio
import base64
import json
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock, patch

import aiohttp
import pytest

from openviking_gateway import host_metrics, proxy
from openviking_gateway.host_metrics import HEADER, forwarding_trace
from openviking_gateway.metric_recovery import RecoveryWriter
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


async def test_unrequested_trace_does_not_record_a_send():
    trace = forwarding_trace()
    trace.freeze()
    for disabled in (record(trusted=False), record(enabled=False)):
        ctx = trace.trace_config_ctx(trace_request_ctx=disabled)
        await trace.on_request_headers_sent.send(None, ctx, None)
        assert not disabled.main_forwarded and not hasattr(disabled, "main_send_us")
        assert disabled.main_call_count is None


@pytest.mark.parametrize("cancel", [True, False])
async def test_summary_billing_and_cancellation_are_independent_of_metrics(cancel, monkeypatch):
    broken = Mock(side_effect=RuntimeError("observation unavailable"))
    monkeypatch.setattr(host_metrics, "summary_calls", broken)
    request = Mock(record=record(), sealing=False, outgoing=AsyncMock(return_value={}))
    response = AsyncMock(status=200)
    response.read.return_value = b'{"ok":1}'
    if cancel:
        response.read.side_effect = asyncio.CancelledError()
    request.app.state.http.post.return_value = AsyncMock()
    request.app.state.http.post.return_value.__aenter__.return_value = response
    with (
        patch.object(proxy, "check_coding_plan"),
        patch.object(proxy, "upstream_headers", return_value={}),
        patch.object(proxy, "tool_protocol"),
    ):
        call = proxy.ProxyRequest.summary_call(request, None, {}, {"protocol": "chat"})
        if cancel:
            with pytest.raises(asyncio.CancelledError):
                await call
        else:
            assert await call == {"ok": 1}
    request.billing.end.assert_called_once()
    assert request.billing.end.call_args.kwargs["error"] == (
        "client_disconnected" if cancel else ""
    )
    broken.assert_not_called()
    assert HEADER not in request.record.headers()


@pytest.mark.parametrize("early", [True, False])
async def test_summary_during_failover_does_not_change_first_send_metrics(early):
    r = record(attempt="a" * 32 + "." + "b" * 32)
    r.recovery_scope = "c" * 64
    calls = r.metrics["upstream_calls"] = [{"kind": "summary", "duration_ms": 8}] if early else []
    trace = forwarding_trace()
    trace.freeze()
    ctx = trace.trace_config_ctx(trace_request_ctx=r)

    async def send():
        calls.append({"kind": "model"})
        await trace.on_request_headers_sent.send(None, ctx, None)
        await host_metrics.main_body(b"{}", r).write(AsyncMock())

    await send()
    first = decode(r)
    assert first["summary_attempted"] is early
    assert first["summary_ms"] == (8 if early else 0)
    calls.append({"kind": "summary", "duration_ms": 50})
    await send()
    assert decode(r) == first
    writer = RecoveryWriter(None)
    writer.offer(r)
    _, receipt = writer.queue.get_nowait()
    assert json.loads(base64.urlsafe_b64decode(json.loads(receipt)["metrics"])) == first


@pytest.mark.parametrize("bounded", [True, False])
async def test_body_retains_aiohttp_write_and_cancellation_semantics(bounded):
    r = record()
    trace = forwarding_trace()
    trace.freeze()
    ctx = trace.trace_config_ctx(trace_request_ctx=r)
    await trace.on_request_headers_sent.send(None, ctx, None)
    body = host_metrics.main_body(b"abc", r)
    writer = SimpleNamespace(write=AsyncMock(side_effect=asyncio.CancelledError()))
    with pytest.raises(asyncio.CancelledError):
        if bounded:
            await body.write_with_length(writer, 2)
        else:
            await body.write(writer)
    writer.write.assert_awaited_once_with(b"ab" if bounded else b"abc")
    assert decode(r)["forwarded"] is None
    assert "main_send_us" not in decode(r)


@pytest.mark.parametrize("gateway_config", [{}, {"trusted_host_headers": True}])
async def test_forwarding_trace_requires_trust_and_request_opt_in(running_gateway):
    app, client, _, issued, captured, _ = running_gateway
    trusted = app.state.config.trusted_host_headers
    assert bool(app.state.http.trace_configs) is trusted
    with patch.object(proxy, "open_upstream", wraps=proxy.open_upstream) as upstream:
        for enabled in (False, True):
            headers = {
                "Authorization": "Bearer " + issued["key"],
                "X-OpenViking-Metric-Attempt": "a" * 32 + "." + "b" * 32,
            }
            if enabled:
                headers[HEADER] = "1"
            with patch.object(app.state.management, "log", wraps=app.state.management.log) as log:
                response = await client.post(
                    "/v1/chat/completions",
                    headers=headers,
                    json={"model": "model", "messages": [{"role": "user", "content": "hello"}]},
                )
            assert response.status_code == 200
            ctx = upstream.await_args.kwargs.get("trace_request_ctx")
            assert (ctx is not None) is (trusted and enabled)
            assert (HEADER in response.headers) is (trusted and enabled)
            _, body, sent = captured[-1]
            assert int(sent["Content-Length"]) == len(body)
            assert "Transfer-Encoding" not in sent
            if not (trusted and enabled):
                assert isinstance(upstream.await_args.kwargs["data"], bytes)
                assert not {"summary_attempted", "metric_attempt", "forwarded"}.intersection(
                    log.await_args.args[1]
                )


def test_main_attempt_and_session_isolation(monkeypatch):
    r = record()
    r.attempted = True
    assert not decode(r)["forwarded"]
    r.identify({"id": "credential", "account": "account", "user_id": "member-secret"})
    r.main_forwarded = True
    r.main_send_ms = 930
    r.metrics.update(
        kind="user",
        protocol="anthropic",
        session="private-session",
        session_source="new",
        recall_reason="recall_timeout",
        recall_count=0,
        added_ms=930,
        upstream_calls=[{"kind": "summary", "duration_ms": 800}],
    )
    monkeypatch.delenv("OPENVIKING_GATEWAY_SESSION_HMAC_KEY", raising=False)
    assert "session_key" not in decode(r)
    monkeypatch.setenv("OPENVIKING_GATEWAY_SESSION_HMAC_KEY", "x" * 32)
    facts = decode(r)
    assert facts["forwarded"] and facts["recall_outcome"] == "timeout"
    assert facts["added_ms"] == 930 and facts["summary_ms"] == 800
    assert "private-session" not in str(facts) and "member-secret" not in str(facts)
    r.metrics["session_source"] = "reply_match"
    assert decode(r)["session_key"] == facts["session_key"]
    r.user_id = "another"
    assert decode(r)["session_key"] != facts["session_key"]


async def test_main_send_boundaries():
    import socket

    async def run():
        r = record()
        r.metrics.update(added_ms=0)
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


async def test_write_failure_and_subsequent_retry_do_not_invent_first_send_time():
    from aiohttp.http_writer import StreamWriter

    messages = asyncio.Queue()

    async def upstream(reader, writer):
        try:
            try:
                await reader.readuntil(b"\r\n\r\n")
            except asyncio.IncompleteReadError as error:
                messages.put_nowait(error.partial)
                return
            messages.put_nowait(await reader.readexactly(2))
            writer.write(b"HTTP/1.1 200 OK\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
            await writer.drain()
        finally:
            writer.close()

    async with (
        await asyncio.start_server(upstream, "127.0.0.1", 0) as server,
        aiohttp.ClientSession(trace_configs=[forwarding_trace()]) as client,
    ):
        url = f"http://127.0.0.1:{server.sockets[0].getsockname()[1]}"
        r = record()
        r.metrics["added_ms"] = 99
        with (
            patch.object(StreamWriter, "write", side_effect=ConnectionResetError()),
            pytest.raises(aiohttp.ClientError),
        ):
            await client.post(url, data=host_metrics.main_body(b"{}", r), trace_request_ctx=r)
        assert await asyncio.wait_for(messages.get(), 2) == b""
        facts = decode(r)
        assert facts["forwarded"] is None
        assert "added_ms" not in facts and "main_send_us" not in facts
        await client.post(url, data=host_metrics.main_body(b"{}", r), trace_request_ctx=r)
        assert await asyncio.wait_for(messages.get(), 2) == b"{}"
        facts = decode(r)
        assert facts["forwarded"] is True
        assert "added_ms" not in facts and "main_send_us" not in facts


async def test_written_request_cancelled_before_headers_is_recoverable():
    received = asyncio.Event()

    async def upstream(reader, writer):
        try:
            await reader.readuntil(b"\r\n\r\n")
            if await reader.readexactly(2) == b"{}":
                received.set()
            await reader.read()
        finally:
            writer.close()

    r = record(attempt="a" * 32 + "." + "b" * 32)
    r.recovery_scope = "c" * 64
    async with (
        await asyncio.start_server(upstream, "127.0.0.1", 0) as server,
        aiohttp.ClientSession(trace_configs=[forwarding_trace()]) as client,
    ):
        url = f"http://127.0.0.1:{server.sockets[0].getsockname()[1]}"
        task = asyncio.create_task(
            client.post(url, data=host_metrics.main_body(b"{}", r), trace_request_ctx=r)
        )
        await asyncio.wait_for(received.wait(), 2)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
    r.fail(499, "client_disconnected")
    writer = RecoveryWriter(None)
    writer.offer(r)
    _, receipt = writer.queue.get_nowait()
    facts = json.loads(base64.urlsafe_b64decode(json.loads(receipt)["metrics"]))
    assert facts["forwarded"] is True and facts["main_send_us"] > 0
    assert facts == decode(r)


@pytest.mark.parametrize("gateway_config", [{"trusted_host_headers": True}])
async def test_measurement_failures_preserve_upstream_and_cleanup(running_gateway, monkeypatch):
    app, client, _, issued, captured, _ = running_gateway
    broken = Mock(side_effect=RuntimeError("measurement unavailable"))
    monkeypatch.setattr(host_metrics, "time", SimpleNamespace(time_ns=broken))
    monkeypatch.setattr(app.state, "metric_recovery", SimpleNamespace(offer=broken), raising=False)
    response = await client.post(
        "/v1/chat/completions",
        headers={
            "Authorization": "Bearer " + issued["key"],
            HEADER: "1",
            "X-OpenViking-Metric-Attempt": "a" * 32 + "." + "b" * 32,
        },
        json={"model": "model", "messages": [{"role": "user", "content": "hello"}]},
    )
    assert response.status_code == 200 and len(captured) == 1
    assert broken.call_count == 2
    facts = json.loads(base64.urlsafe_b64decode(response.headers[HEADER]))
    assert facts["forwarded"] is True
    assert "main_send_us" not in facts and "added_ms" not in facts
    assert app.state.stats.inflight_requests == app.state.stats.inflight_streams == 0


def test_attempt_scope_and_summary_only():
    attempt = "a" * 32 + "." + "b" * 32
    r = record(attempt=attempt)
    r.metrics["upstream_calls"] = [{"kind": "summary"}]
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


def test_upstream_evidence_excludes_local_and_summary_failures():
    r = record(attempt="a" * 32 + "." + "b" * 32)
    r.metrics["upstream_calls"] = [{"kind": "summary"}]
    r.metrics.update(status=401, upstream_status=401)
    assert "upstream_status" not in decode(r)
    r.main_forwarded = True
    assert decode(r)["upstream_status"] == 401
    r.metrics.update(status=502)
    assert "upstream_status" not in decode(r)
    assert decode(r)["forwarded"]
    assert "added_ms" not in decode(r)


async def test_trusted_gateway_log_agrees_with_host_header():
    for enabled in (True, False):
        r = record(enabled=enabled, attempt="a" * 32 + "." + "b" * 32)
        r.app.state.management = SimpleNamespace(log=AsyncMock())
        r.account = "tenant"
        r.main_forwarded = True
        r.main_send_us = 1777000000000000
        r.metrics.update(status=200, upstream_status=200)
        await r.emit()
        logged = r.app.state.management.log.await_args.args[1]
        for field in ("forwarded", "summary_attempted", "main_send_us"):
            if enabled:
                assert logged[field] == decode(r)[field]
            else:
                assert field not in logged


async def test_gateway_provider_response_and_local_rejection(tmp_path, gateway_backend, capsys):
    from conftest import serve_gateway

    config = {"trusted_host_headers": True, "request_log_sink": "stdout"}
    async with serve_gateway(tmp_path, gateway_backend, config) as gateway:
        _, client, _, issued, captured, _ = gateway
        for valid, status in ((False, 401), (True, 429)):
            capsys.readouterr()
            attempt = ("a" if valid else "b") * 32 + "." + "c" * 32
            before = len(captured)
            response = await client.post(
                "/v1/chat/completions",
                headers={
                    "Authorization": "Bearer " + (issued["key"] if valid else "ovgw_unknown"),
                    HEADER: "1",
                    "X-OpenViking-Metric-Attempt": attempt,
                },
                json={"model": "error", "messages": [{"role": "user", "content": "hello"}]},
            )
            assert response.status_code == status and len(captured) == before + int(valid)
            facts = json.loads(base64.urlsafe_b64decode(response.headers[HEADER]))
            assert facts["metric_attempt"] == attempt and facts["forwarded"] is valid
            assert facts.get("upstream_status") == (status if valid else None)
            records = [json.loads(line) for line in capsys.readouterr().out.splitlines()]
            logged = [row for row in records if row.get("metric_attempt") == attempt]
            assert len(logged) == 1
            assert logged[0]["forwarded"] is valid
            assert logged[0].get("main_send_us") == facts.get("main_send_us")
