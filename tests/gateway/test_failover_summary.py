"""Failover of compaction summaries and transport reads before the client starts."""

import asyncio
from types import SimpleNamespace

import pytest
from aiohttp import web
from test_compaction import summary_response

from openviking_gateway.observe import RequestRecord
from openviking_gateway.proxy import ProxyRequest
from openviking_gateway.tool_protocols.common import SUMMARY_HEADROOM, SummaryError, sse

CHAT = "/v1/chat/completions"
BODY = {"model": "model", "messages": [{"role": "user", "content": "Deploy safely?"}]}
AUTH = {"Authorization": "Bearer other"}


@pytest.fixture
def gateway_config(gateway_backend):
    return {
        "openviking_keys": True,
        "upstream_timeout_seconds": 0.2,
        "summary_timeout_seconds": 0.2,
        "default_upstreams": {
            name: {
                "name": name,
                "protocol": "chat",
                "base_url": gateway_backend[0] + "/v1",
                "api_key": name,
                "priority": 3 - i,
                "failover": name != "c",
            }
            for i, name in enumerate("abc")
        },
        "default_profile": {
            "recall": False,
            "profile": False,
            "soul": False,
            "capture": False,
            "gateway_tools": False,
            "compaction": True,
            "context_window": 1024,
            "summary_max_tokens": 1000,
        },
    }


def summary_proxy(app):
    proxy = ProxyRequest(
        app,
        SimpleNamespace(headers={}, url=SimpleNamespace(query="")),
        CHAT.lstrip("/"),
        {},
        RequestRecord(app, None, recorded=False),
    )
    proxy.model = "model"
    proxy.candidates = [
        {"id": name, **upstream.model_dump()}
        for name, upstream in app.state.config.default_upstreams.items()
    ]
    return proxy, SimpleNamespace(upstream=proxy.candidates[0])


@pytest.mark.parametrize("status", [402, 429, 500, 503, 403])
async def test_summary_status_failover_records_each_attempt(running_gateway, status):
    app, _, _, _, _, _ = running_gateway
    calls = []

    async def backend(request):
        if request.path != CHAT:
            return None
        name = request.headers["Authorization"].removeprefix("Bearer ")
        calls.append(name)
        if name == "a":
            return web.json_response(
                {"error": {"code": "InvalidSubscription"}, "usage": {"prompt_tokens": 7}},
                status=status,
            )
        return web.json_response({**summary_response("chat"), "usage": {"prompt_tokens": 20}})

    app.state.test_backend["handler"] = backend
    proxy, prepared = summary_proxy(app)
    result = await proxy.summarize(prepared, BODY)
    assert result["choices"][0]["message"]["content"]
    assert calls == ["a", "b"]
    first, second = proxy.metrics["upstream_calls"]
    assert first["status"] == status and not first["complete"]
    assert first["usage"] == {"prompt_tokens": 7}
    assert second["status"] == 200 and second["complete"]
    assert proxy.metrics["failover"] == [
        {"upstream_id": "a", "status": status, "reason": "upstream_error", "kind": "summary"}
    ]


async def test_summary_chain_honors_every_switch(running_gateway):
    app, _, _, _, _, _ = running_gateway
    calls = []

    async def backend(request):
        if request.path != CHAT:
            return None
        calls.append(request.headers["Authorization"])
        return web.json_response({"error": {"code": "exhausted"}}, status=429)

    app.state.test_backend["handler"] = backend
    proxy, prepared = summary_proxy(app)
    proxy.candidates[1]["failover"] = False
    with pytest.raises(SummaryError, match="summary_http_429"):
        await proxy.summarize(prepared, BODY)
    assert calls == ["Bearer a", "Bearer b"]
    assert len(proxy.metrics["upstream_calls"]) == 2
    assert len(proxy.metrics["failover"]) == 1


@pytest.mark.parametrize("status", [400, 401, 403])
async def test_other_summary_errors_do_not_switch(running_gateway, status):
    app, _, _, _, _, _ = running_gateway
    calls = []

    async def backend(request):
        if request.path != CHAT:
            return None
        calls.append(request.headers["Authorization"])
        return web.json_response({"error": {"code": "InvalidKey"}}, status=status)

    app.state.test_backend["handler"] = backend
    proxy, prepared = summary_proxy(app)
    with pytest.raises(SummaryError, match=f"summary_http_{status}"):
        await proxy.summarize(prepared, BODY)
    assert calls == ["Bearer a"]
    assert "failover" not in proxy.metrics


async def test_summary_timeout_does_not_switch(running_gateway):
    app, _, _, _, _, _ = running_gateway
    release = asyncio.Event()
    calls = []

    async def backend(request):
        if request.path != CHAT:
            return None
        calls.append(request.headers["Authorization"])
        await release.wait()
        return web.json_response(summary_response("chat"))

    app.state.test_backend["handler"] = backend
    proxy, prepared = summary_proxy(app)
    try:
        with pytest.raises(SummaryError, match="summary_unavailable"):
            await proxy.summarize(prepared, BODY)
    finally:
        release.set()
    assert calls == ["Bearer a"]
    assert "failover" not in proxy.metrics


@pytest.mark.parametrize("reject_headroom", [False, True])
async def test_compaction_moves_main_request_and_400_retry_stays_on_replacement(
    running_gateway, reject_headroom
):
    app, client, _, _, _, _ = running_gateway
    calls = []

    async def backend(request):
        if request.path != CHAT:
            return None
        name = request.headers["Authorization"].removeprefix("Bearer ")
        body = await request.json()
        cap = body.get("max_tokens")
        calls.append((name, cap, body))
        if name == "a":
            return web.json_response({"error": {"code": "QuotaExceeded"}}, status=429)
        if reject_headroom and cap and cap > 1000:
            return web.json_response({"error": {"code": "max_tokens"}}, status=400)
        return web.json_response(summary_response("chat", "Use the blue cluster."))

    app.state.test_backend["handler"] = backend
    body = {
        "model": "model",
        "messages": [
            {"role": "user", "content": "Background " * 1000},
            {"role": "assistant", "content": "Use blue."},
            {"role": "user", "content": "Verify the deployment?"},
        ],
    }
    response = await client.post(CHAT, headers=AUTH, json=body)
    assert response.status_code == 200, response.text
    expected = [("a", 1000 + SUMMARY_HEADROOM), ("b", 1000 + SUMMARY_HEADROOM)]
    if reject_headroom:
        expected.append(("b", 1000))
    assert [(name, cap) for name, cap, _ in calls] == [*expected, ("b", None)]
    assert "gateway-compaction" in str(calls[-1][2])
    [record] = await app.state.management.logs("other")
    assert record["upstream_id"] == "b"
    assert record["degradation"] == "upstream_changed"
    assert record["compaction_tokens"] > 0
    assert [call["kind"] for call in record["upstream_calls"]] == [
        *["summary" for _ in expected],
        "model",
    ]


@pytest.mark.parametrize("summary", [False, True])
async def test_qualifying_status_does_not_wait_for_stalled_body(running_gateway, summary):
    app, client, _, _, _, _ = running_gateway
    release = asyncio.Event()
    calls = []

    async def backend(request):
        if request.path != CHAT:
            return None
        name = request.headers["Authorization"].removeprefix("Bearer ")
        calls.append(name)
        if name != "a":
            return web.json_response(summary_response("chat"))
        response = web.StreamResponse(status=429)
        response.content_length = 100
        await response.prepare(request)
        await release.wait()
        return response

    app.state.test_backend["handler"] = backend
    try:
        if summary:
            proxy, prepared = summary_proxy(app)
            await proxy.summarize(prepared, BODY)
        else:
            response = await client.post(CHAT, headers=AUTH, json=BODY)
            assert response.status_code == 200, response.text
    finally:
        release.set()
    assert calls == ["a", "b"]


@pytest.mark.parametrize("stream", [False, True])
async def test_disconnect_after_headers_before_body_can_switch(running_gateway, stream):
    app, client, _, _, _, _ = running_gateway
    calls = []

    async def backend(request):
        if request.path != CHAT:
            return None
        name = request.headers["Authorization"].removeprefix("Bearer ")
        calls.append(name)
        if name != "a":
            return None
        response = web.StreamResponse(
            headers={"Content-Type": "text/event-stream" if stream else "application/json"}
        )
        response.content_length = 100
        await response.prepare(request)
        request.transport.close()
        return response

    app.state.test_backend["handler"] = backend
    response = await client.post(CHAT, headers=AUTH, json={**BODY, "stream": stream})
    assert response.status_code == 200, response.text
    assert "hello" in response.text
    assert calls == ["a", "b"]
    [record] = await app.state.management.logs("other")
    assert record["failover"][0]["reason"] == "upstream_disconnected"
    assert record["upstream_calls"][0]["status"] == 200


async def test_stream_failure_after_first_chunk_never_switches(running_gateway):
    app, client, _, _, _, _ = running_gateway
    calls = []
    first = sse({"choices": [{"delta": {"content": "Already sent"}, "finish_reason": None}]})

    async def backend(request):
        if request.path != CHAT:
            return None
        calls.append(request.headers["Authorization"])
        response = web.StreamResponse(headers={"Content-Type": "text/event-stream"})
        await response.prepare(request)
        await response.write(first)
        await asyncio.sleep(0.05)
        request.transport.close()
        return response

    app.state.test_backend["handler"] = backend
    response = await client.post(CHAT, headers=AUTH, json={**BODY, "stream": True})
    assert response.status_code == 200
    assert response.content.startswith(first)
    assert "upstream_disconnected" in response.text
    assert calls == ["Bearer a"]
    [record] = await app.state.management.logs("other")
    assert "failover" not in record


async def test_nonqualifying_403_with_stream_content_type_preserves_bytes(running_gateway):
    app, client, _, _, _, _ = running_gateway
    raw = b'{"error":{"code":"PermissionDenied","message":"original bytes"}}'
    calls = []

    async def backend(request):
        if request.path != CHAT:
            return None
        calls.append(request.headers["Authorization"])
        return web.Response(
            body=raw,
            status=403,
            headers={"Content-Type": "text/event-stream", "Retry-After": "9"},
        )

    app.state.test_backend["handler"] = backend
    response = await client.post(CHAT, headers=AUTH, json={**BODY, "stream": True})
    assert response.status_code == 403
    assert response.content == raw
    assert response.headers["retry-after"] == "9"
    assert calls == ["Bearer a"]
    [record] = await app.state.management.logs("other")
    assert "failover" not in record


@pytest.mark.parametrize("stream", [False, True])
async def test_403_body_timeout_never_switches(running_gateway, stream):
    app, client, _, _, _, _ = running_gateway
    release = asyncio.Event()
    calls = []

    async def backend(request):
        if request.path != CHAT:
            return None
        calls.append(request.headers["Authorization"])
        response = web.StreamResponse(
            status=403,
            headers={"Content-Type": "text/event-stream" if stream else "application/json"},
        )
        response.content_length = 100
        await response.prepare(request)
        await response.write(b'{"error":')
        await release.wait()
        return response

    app.state.test_backend["handler"] = backend
    try:
        response = await client.post(CHAT, headers=AUTH, json={**BODY, "stream": stream})
    finally:
        release.set()
    assert response.status_code == 504
    assert response.json()["reason"] == "upstream_timeout"
    assert calls == ["Bearer a"]
    [record] = await app.state.management.logs("other")
    assert "failover" not in record
    assert record["upstream_calls"][0]["status"] == 403
    assert record["upstream_calls"][0]["error"] == "upstream_timeout"


async def test_cancel_before_first_stream_chunk_closes_without_failover(running_gateway):
    app, client, _, _, _, _ = running_gateway
    ready, release = asyncio.Event(), asyncio.Event()
    calls = []

    async def backend(request):
        if request.path != CHAT:
            return None
        calls.append(request.headers["Authorization"])
        response = web.StreamResponse(headers={"Content-Type": "text/event-stream"})
        await response.prepare(request)
        ready.set()
        await release.wait()
        return response

    app.state.test_backend["handler"] = backend
    pending = asyncio.create_task(client.post(CHAT, headers=AUTH, json={**BODY, "stream": True}))
    try:
        await ready.wait()
        pending.cancel()
        with pytest.raises(asyncio.CancelledError):
            await pending
    finally:
        release.set()
    assert calls == ["Bearer a"]
    [record] = await app.state.management.logs("other")
    assert "failover" not in record
    assert record["upstream_calls"][0]["error"] == "client_disconnected"


async def test_unreachable_summary_upstream_can_switch(running_gateway):
    import socket

    app, _, _, _, _, _ = running_gateway
    proxy, prepared = summary_proxy(app)
    with socket.socket() as listener:
        listener.bind(("127.0.0.1", 0))
        port = listener.getsockname()[1]
    prepared.upstream["base_url"] = f"http://127.0.0.1:{port}/v1"
    result = await proxy.summarize(prepared, BODY)
    assert result["choices"][0]["message"]["content"] == "hello"
    assert proxy.metrics["failover"] == [
        {
            "upstream_id": "a",
            "status": None,
            "reason": "upstream_unreachable",
            "kind": "summary",
        }
    ]


@pytest.mark.parametrize("protocol", ["chat", "anthropic", "responses"])
async def test_prefetched_winning_stream_runs_tools_on_winning_upstream(running_gateway, protocol):
    from test_native_tools import native_response, request_body, wire_response

    app, client, _, _, _, _ = running_gateway
    app.state.config.default_profile.gateway_tools = True
    app.state.config.default_profile.disabled_tools = []
    app.state.config.default_profile.compaction = False
    for upstream in app.state.config.default_upstreams.values():
        upstream.protocol = protocol
        if protocol == "anthropic":
            upstream.base_url = upstream.base_url.removesuffix("/v1")
    path = {"chat": CHAT, "anthropic": "/v1/messages", "responses": "/v1/responses"}[protocol]
    calls = []

    async def backend(request):
        if request.path == "/mcp":
            return web.json_response(
                {
                    "jsonrpc": "2.0",
                    "id": 1,
                    "result": {"content": [{"type": "text", "text": "blue"}]},
                }
            )
        if request.path != path:
            return None
        name = request.headers["Authorization"].removeprefix("Bearer ")
        calls.append(name)
        if name == "a":
            return web.json_response({"error": {"code": "RateLimit"}}, status=429)
        number = len(calls) - 1
        value = native_response(protocol, number, owned=number == 1)
        if protocol == "chat":
            choice = value["choices"][0]
            delta = choice["message"]
            if "tool_calls" in delta:
                delta["tool_calls"] = [
                    {"index": index, **call} for index, call in enumerate(delta["tool_calls"])
                ]
            first = {"id": value["id"], "choices": [{"index": 0, "delta": delta}]}
            last = {
                "choices": [{"index": 0, "delta": {}, "finish_reason": choice["finish_reason"]}],
                "usage": value["usage"],
            }
            return web.Response(
                body=sse(first) + sse(last) + b"data: [DONE]\n\n",
                content_type="text/event-stream",
            )
        return await wire_response(request, protocol, value, True)

    app.state.test_backend["handler"] = backend
    response = await client.post(path, headers=AUTH, json=request_body(protocol, True))
    assert response.status_code == 200, response.text
    from openviking_gateway.protocols import SSEDecoder
    from openviking_gateway.tool_protocols import ResponseCapture

    capture = ResponseCapture(protocol)
    capture.events(
        [
            value
            for frame in SSEDecoder().feed(response.content)
            if (value := SSEDecoder.data(frame))
        ]
    )
    assert "answer-2" in str(capture.message)
    assert calls == ["a", "b", "b"]
    [record] = await app.state.management.logs("other")
    assert record["upstream_id"] == "b"
    assert record["upstream_calls"][-1]["kind"] == "tool_continuation"
    assert record["upstream_calls"][-1]["complete"]
    assert "hidden_tool_loop_failed" not in record.get("degradations", [])
