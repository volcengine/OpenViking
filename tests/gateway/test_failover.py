"""Opt-in failover rebuilds the original request for each managed upstream."""

import asyncio
import json
import socket

import pytest
from aiohttp import web
from test_app import completion, tool_call

CHAT = "/v1/chat/completions"
BODY = {"model": "model", "messages": [{"role": "user", "content": "Deploy the cluster?"}]}
AUTH = {"Authorization": "Bearer other"}
ERROR = b'{ "error": {"code": "QuotaExceeded", "message": "try later"} }'


@pytest.fixture
def gateway_config(gateway_backend):
    return {
        "openviking_keys": True,
        "upstream_timeout_seconds": 0.2,
        "default_upstreams": {
            name: {
                "name": name,
                "protocol": "chat",
                "base_url": gateway_backend[0] + "/v1",
                "api_key": name + "-secret",
                "priority": 2 - index,
                "models": ["model"],
            }
            for index, name in enumerate("abc")
        },
        "default_profile": {
            "recall": False,
            "profile": False,
            "soul": False,
            "capture": False,
            "compaction": False,
            "gateway_tools": False,
        },
    }


def reject(status=429, body=ERROR):
    return web.Response(
        body=body,
        status=status,
        headers={"Content-Type": "application/json", "Retry-After": "7", "Request-Id": "failed-a"},
    )


def backend(app, failures, *, path=CHAT):
    """Capture every model attempt, including errors omitted by the shared fixture."""
    calls = []

    async def handle(request):
        if request.path != path:
            return None
        name = request.headers["Authorization"].removeprefix("Bearer ").removesuffix("-secret")
        calls.append((name, await request.json(), dict(request.headers)))
        if name in failures:
            status, body = failures[name]
            return reject(status, body)
        return None

    app.state.test_backend["handler"] = handle
    return calls


async def log(app):
    rows = await app.state.management.logs("other")
    assert len(rows) == 1
    return rows[0]


@pytest.mark.parametrize("stream", [False, True])
async def test_default_off_preserves_error_bytes_headers_and_log(running_gateway, stream):
    app, client, _, _, _, _ = running_gateway
    calls = backend(app, {"a": (429, ERROR)})
    response = await client.post(CHAT, headers=AUTH, json={**BODY, "stream": stream})
    assert response.status_code == 429 and response.content == ERROR
    assert response.headers["retry-after"] == "7"
    assert response.headers["request-id"] == "failed-a"
    assert [name for name, _, _ in calls] == ["a"]
    row = await log(app)
    assert "failover" not in row and row["upstream_id"] == "a"
    assert len(row["upstream_calls"]) == 1


@pytest.mark.parametrize("status", [402, 429, 500, 503, 599])
async def test_qualifying_status_records_failed_and_successful_attempts(running_gateway, status):
    app, client, _, _, _, _ = running_gateway
    upstreams = app.state.config.default_upstreams
    upstreams["a"].failover = True
    upstreams["a"].aliases = {"model": "a-model"}
    upstreams["b"].aliases = {"model": "b-model"}
    calls = backend(app, {"a": (status, ERROR)})
    response = await client.post(CHAT, headers=AUTH, json=BODY)
    assert response.status_code == 200, response.text
    assert [(name, body["model"]) for name, body, _ in calls] == [
        ("a", "a-model"),
        ("b", "b-model"),
    ]
    row = await log(app)
    assert row["upstream_id"] == "b"
    assert row["failover"] == [{"upstream_id": "a", "status": status, "reason": "upstream_error"}]
    first, second = row["upstream_calls"]
    assert first["kind"] == second["kind"] == "model"
    assert first["status"] == status and not first["complete"]
    assert first["error"] == "upstream_error"
    assert second["status"] == 200 and second["complete"]
    assert [first["model"], second["model"]] == ["a-model", "b-model"]


@pytest.mark.parametrize(
    "code", ["AccountOverdueError", "OperationDenied.ServiceOverdue", "InvalidSubscription"]
)
@pytest.mark.parametrize("envelope", ["error.code", "error.type", "code"])
async def test_only_billing_403_codes_trigger_fallback(running_gateway, code, envelope):
    app, client, _, _, _, _ = running_gateway
    app.state.config.default_upstreams["a"].failover = True
    value = {"code": code} if envelope == "code" else {"error": {envelope.split(".")[1]: code}}
    calls = backend(app, {"a": (403, json.dumps(value).encode())})
    response = await client.post(CHAT, headers=AUTH, json=BODY)
    assert response.status_code == 200, response.text
    assert [name for name, _, _ in calls] == ["a", "b"]
    assert (await log(app))["failover"][0]["status"] == 403


@pytest.mark.parametrize(
    "status,body",
    [
        (400, ERROR),
        (401, ERROR),
        (404, ERROR),
        (403, ERROR),
        (403, b"not json"),
        (403, b'{"error":{"code":"Forbidden","type":"InvalidSubscription"}}'),
    ],
)
async def test_nonqualifying_errors_are_relayed_unchanged(running_gateway, status, body):
    app, client, _, _, _, _ = running_gateway
    app.state.config.default_upstreams["a"].failover = True
    calls = backend(app, {"a": (status, body)})
    response = await client.post(CHAT, headers=AUTH, json=BODY)
    assert response.status_code == status and response.content == body
    assert response.headers["retry-after"] == "7"
    assert [name for name, _, _ in calls] == ["a"]
    assert "failover" not in await log(app)


@pytest.mark.parametrize("middle_enabled", [False, True])
async def test_each_failed_upstream_controls_the_next_hop(running_gateway, middle_enabled):
    app, client, _, _, _, _ = running_gateway
    upstreams = app.state.config.default_upstreams
    upstreams["a"].failover = True
    upstreams["b"].failover = middle_enabled
    # The destination's switch cannot permit leaving B when B's own switch is off.
    upstreams["c"].failover = True
    calls = backend(app, {"a": (429, ERROR), "b": (503, ERROR)})
    response = await client.post(CHAT, headers=AUTH, json=BODY)
    assert response.status_code == (200 if middle_enabled else 503)
    expected = ["a", "b", "c"] if middle_enabled else ["a", "b"]
    assert [name for name, _, _ in calls] == expected
    row = await log(app)
    assert row["upstream_id"] == expected[-1]
    assert [item["upstream_id"] for item in row["failover"]] == expected[:-1]
    assert len(row["upstream_calls"]) == len(expected)


async def test_exhausted_chain_returns_last_error_without_revisiting_upstreams(running_gateway):
    app, client, _, _, _, _ = running_gateway
    for upstream in app.state.config.default_upstreams.values():
        upstream.failover = True
    calls = backend(app, dict.fromkeys("abc", (429, ERROR)))
    response = await client.post(CHAT, headers=AUTH, json=BODY)
    assert response.status_code == 429 and response.content == ERROR
    assert [name for name, _, _ in calls] == ["a", "b", "c"]
    assert [item["upstream_id"] for item in (await log(app))["failover"]] == ["a", "b"]


@pytest.mark.parametrize(
    "excluded",
    [
        {"auth_mode": "passthrough"},
        {"api_key": ""},
        {"enabled": False},
        {"coding_plan": True},
        {"models": ["unrelated"]},
        {"protocol": "responses"},
    ],
    ids=["passthrough", "missing-key", "disabled", "blocked-plan", "model", "protocol"],
)
async def test_ineligible_target_is_skipped_without_forwarding_client_key(
    running_gateway, excluded
):
    app, client, _, _, _, _ = running_gateway
    upstreams = app.state.config.default_upstreams
    upstreams["a"].failover = True
    for field, value in excluded.items():
        setattr(upstreams["b"], field, value)
    calls = backend(app, {"a": (429, ERROR)})
    response = await client.post(
        CHAT, headers={**AUTH, "X-OpenViking-Upstream-Key": "client-private-key"}, json=BODY
    )
    assert response.status_code == 200, response.text
    assert [name for name, _, _ in calls] == ["a", "c"]
    assert calls[-1][2]["Authorization"] == "Bearer c-secret"
    assert "client-private-key" not in json.dumps(calls)
    assert not any(name.lower().startswith("x-openviking-") for name in calls[-1][2])


async def test_only_passthrough_targets_leave_original_error_intact(running_gateway):
    app, client, _, _, _, _ = running_gateway
    upstreams = app.state.config.default_upstreams
    upstreams["a"].failover = True
    for name in "bc":
        upstreams[name].auth_mode = "passthrough"
    calls = backend(app, {"a": (429, ERROR)})
    response = await client.post(CHAT, headers=AUTH, json=BODY)
    assert response.status_code == 429 and response.content == ERROR
    assert [name for name, _, _ in calls] == ["a"]
    assert "failover" not in await log(app)


async def test_failover_cannot_bypass_a_blocked_primary_coding_plan(running_gateway):
    app, client, _, _, _, _ = running_gateway
    upstream = app.state.config.default_upstreams["a"]
    upstream.failover = upstream.coding_plan = True
    calls = backend(app, {})
    response = await client.post(CHAT, headers=AUTH, json=BODY)
    assert response.status_code == 403 and "Coding Plan" in response.text
    assert calls == []
    assert "failover" not in await log(app)


async def test_explicit_upstream_url_cannot_fail_over_to_another_url(running_gateway):
    app, client, _, _, _, _ = running_gateway
    upstreams = app.state.config.default_upstreams
    upstreams["a"].failover = True
    upstreams["b"].base_url += "/b"
    upstreams["c"].base_url += "/c"
    calls = backend(app, {"a": (429, ERROR)})
    response = await client.post(
        CHAT, headers={**AUTH, "X-OpenViking-Upstream-URL": upstreams["a"].base_url}, json=BODY
    )
    assert response.status_code == 429 and response.content == ERROR
    assert [name for name, _, _ in calls] == ["a"]
    assert "failover" not in await log(app)


async def test_stream_fallback_relays_all_sse_bytes_once(running_gateway):
    app, client, _, _, _, _ = running_gateway
    app.state.config.default_upstreams["a"].failover = True
    calls = []
    data = (
        b'data: {"id":"r-1","choices":[{"delta":{"content":"hello"}}]}\r\n\r\n'
        b'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n'
        b"data: [DONE]\n\n"
    )

    async def handle(request):
        if request.path != CHAT:
            return None
        calls.append(request.headers["Authorization"])
        if calls[-1] == "Bearer a-secret":
            return reject()
        response = web.StreamResponse(headers={"Content-Type": "text/event-stream"})
        await response.prepare(request)
        for start in range(0, len(data), 11):
            await response.write(data[start : start + 11])
        await response.write_eof()
        return response

    app.state.test_backend["handler"] = handle
    response = await client.post(CHAT, headers=AUTH, json={**BODY, "stream": True})
    assert response.status_code == 200 and response.content == data
    assert calls == ["Bearer a-secret", "Bearer b-secret"]
    assert (await log(app))["upstream_calls"][-1]["complete"]


@pytest.mark.parametrize("failure", ["unreachable", "disconnected"])
async def test_connection_failure_falls_back_with_transport_reason(running_gateway, failure):
    app, client, _, _, _, _ = running_gateway
    upstream = app.state.config.default_upstreams["a"]
    upstream.failover = True
    server = None
    if failure == "unreachable":
        with socket.socket() as sock:
            sock.bind(("127.0.0.1", 0))
            port = sock.getsockname()[1]
    else:

        async def reset(reader, writer):
            await reader.readuntil(b"\r\n\r\n")
            writer.close()
            await writer.wait_closed()

        server = await asyncio.start_server(reset, "127.0.0.1", 0)
        port = server.sockets[0].getsockname()[1]
    upstream.base_url = f"http://127.0.0.1:{port}/v1"
    calls = backend(app, {})
    try:
        response = await client.post(CHAT, headers=AUTH, json=BODY)
    finally:
        if server:
            server.close()
            await server.wait_closed()
    assert response.status_code == 200, response.text
    assert [name for name, _, _ in calls] == ["b"]
    row = await log(app)
    assert row["failover"] == [
        {"upstream_id": "a", "status": None, "reason": "upstream_" + failure}
    ]
    assert row["upstream_calls"][0]["status"] is None


@pytest.mark.parametrize("stream", [False, True])
async def test_timeout_waiting_for_response_headers_never_retries(running_gateway, stream):
    app, client, _, _, _, _ = running_gateway
    app.state.config.default_upstreams["a"].failover = True
    calls = []
    release = asyncio.Event()

    async def handle(request):
        if request.path != CHAT:
            return None
        calls.append(request.headers["Authorization"])
        await release.wait()
        return web.json_response({})

    app.state.test_backend["handler"] = handle
    try:
        response = await client.post(CHAT, headers=AUTH, json={**BODY, "stream": stream})
    finally:
        release.set()
    assert response.status_code == 504 and response.json()["reason"] == "upstream_timeout"
    assert calls == ["Bearer a-secret"]
    row = await log(app)
    assert "failover" not in row
    assert len(row["upstream_calls"]) == 1
    assert row["upstream_calls"][0]["error"] == "upstream_timeout"


@pytest.mark.parametrize("anonymous", [False, True])
async def test_recall_is_replayed_in_same_session_and_next_turn_starts_at_original(
    running_gateway, anonymous
):
    app, client, _, _, _, _ = running_gateway
    app.state.config.default_upstreams["a"].failover = True
    app.state.config.default_profile.recall = True
    recalls, attempts = [], []

    async def handle(request):
        if request.path == "/api/v1/search/search":
            recalls.append(await request.json())
        if request.path != CHAT:
            return None
        name = request.headers["Authorization"]
        attempts.append((name, await request.json()))
        return reject() if name == "Bearer a-secret" else None

    app.state.test_backend["handler"] = handle
    headers = AUTH if anonymous else {**AUTH, "X-OpenViking-Session": "failover-recall"}
    response = await client.post(CHAT, headers=headers, json=BODY)
    assert response.status_code == 200, response.text
    assert len(recalls) == 1
    assert len(attempts) == 2
    assert "Memory data" in json.dumps(attempts[0][1])
    assert attempts[0][1] == attempts[1][1]
    first = await log(app)
    assert first["degradation"] == "upstream_changed" and first["recall_count"] == 1
    assert first["recall_ms"] >= 0
    assert first["session_source"] == ("new" if anonymous else "header")
    follow = {
        **BODY,
        "messages": [
            *BODY["messages"],
            response.json()["choices"][0]["message"],
            {"role": "user", "content": "What should I do next?"},
        ],
    }
    response = await client.post(CHAT, headers=headers, json=follow)
    assert response.status_code == 200, response.text
    assert [name for name, _ in attempts] == [
        "Bearer a-secret",
        "Bearer b-secret",
        "Bearer a-secret",
        "Bearer b-secret",
    ]
    rows = await app.state.management.logs("other")
    assert {row["session"] for row in rows} == {first["session"]}
    assert all(row["upstream_id"] == "b" for row in rows)


@pytest.mark.parametrize("source_vendor,target_vendor", [("ark", "generic"), ("generic", "ark")])
async def test_target_rebuilds_vendor_fields_alias_window_and_tool_policy(
    running_gateway, source_vendor, target_vendor
):
    app, client, _, _, _, _ = running_gateway
    upstreams = app.state.config.default_upstreams
    upstreams["a"].failover = True
    upstreams["a"].vendor, upstreams["b"].vendor = source_vendor, target_vendor
    upstreams["a"].aliases, upstreams["b"].aliases = {"model": "first"}, {"model": "second"}
    upstreams["a"].context_windows, upstreams["b"].context_windows = (
        {"first": 8192},
        {"second": 16384},
    )
    upstreams["b"].allow_gateway_tools = False
    app.state.config.default_profile.gateway_tools = True
    app.state.config.default_profile.disabled_tools = []
    calls = backend(app, {"a": (429, ERROR)})
    response = await client.post(CHAT, headers=AUTH, json=BODY)
    assert response.status_code == 200, response.text
    first, second = [body for _, body, _ in calls]
    assert first["model"] == "first" and second["model"] == "second"
    assert ("prompt_cache_key" in first) is (source_vendor == "ark")
    assert ("prompt_cache_key" in second) is (target_vendor == "ark")
    assert any(tool["function"]["name"].startswith("openviking_") for tool in first["tools"])
    assert not second.get("tools")
    assert (await log(app))["context_window"] == 16384


async def test_anthropic_signed_thinking_is_removed_only_from_fallback(running_gateway):
    app, client, _, _, _, _ = running_gateway
    for upstream in app.state.config.default_upstreams.values():
        upstream.protocol = "anthropic"
        upstream.base_url = upstream.base_url.removesuffix("/v1")
    app.state.config.default_upstreams["a"].failover = True
    path = "/v1/messages"
    calls = backend(app, {"a": (429, ERROR)}, path=path)
    thinking = {"type": "thinking", "thinking": "Private reasoning", "signature": "signed-by-a"}
    request = {
        "model": "model",
        "max_tokens": 64,
        "messages": [
            *BODY["messages"],
            {"role": "assistant", "content": [thinking, {"type": "text", "text": "Use blue."}]},
            {"role": "user", "content": "Proceed?"},
        ],
    }
    response = await client.post(
        path, headers={**AUTH, "X-OpenViking-Session": "thinking"}, json=request
    )
    assert response.status_code == 200, response.text
    assert thinking in calls[0][1]["messages"][1]["content"]
    assert "signed-by-a" not in json.dumps(calls[1][1])
    assert "Private reasoning" not in json.dumps(calls[1][1])
    assert "Use blue." in json.dumps(calls[1][1])
    assert (await log(app))["degradation"] == "upstream_changed"


async def test_responses_mapping_stays_on_winner_and_resource_requests_do_not_retry(
    running_gateway,
):
    app, client, _, _, captured, _ = running_gateway
    for upstream in app.state.config.default_upstreams.values():
        upstream.protocol = "responses"
        upstream.failover = True
    calls = backend(app, {"a": (429, ERROR)}, path="/v1/responses")
    response = await client.post(
        "/v1/responses", headers=AUTH, json={"model": "model", "input": "Deploy?"}
    )
    assert response.status_code == 200, response.text
    assert [name for name, _, _ in calls] == ["a", "b"]
    response = await client.get("/v1/responses/resp-1", headers=AUTH)
    assert response.status_code == 200, response.text
    assert captured[-1][2]["Authorization"] == "Bearer b-secret"
    resource_calls = []

    async def handle(request):
        if request.path == "/v1/responses/resp-1":
            resource_calls.append(request.headers["Authorization"])
            return reject()
        return None

    app.state.test_backend["handler"] = handle
    response = await client.get("/v1/responses/resp-1", headers=AUTH)
    assert response.status_code == 429 and response.content == ERROR
    assert resource_calls == ["Bearer b-secret"]
    rows = await app.state.management.logs("other")
    assert len([row for row in rows if row.get("failover")]) == 1


async def test_sealing_session_is_reused_without_duplicate_vault_calls(running_gateway):
    app, client, _, _, _, _ = running_gateway
    app.state.config.default_upstreams["a"].failover = True
    app.state.config.default_profile.seal_secrets = True
    app.state.test_backend["version"] = "0.5.7.dev44"
    app.state.viking.identities.clear()
    privacy = app.state.test_backend["privacy"]
    secret = "ghp_NEWSECRET1234567890"
    snapshots, bodies = [], []

    async def handle(request):
        if request.path != CHAT:
            return None
        bodies.append(await request.json())
        snapshots.append(len(privacy.calls))
        return reject() if len(bodies) == 1 else None

    app.state.test_backend["handler"] = handle
    response = await client.post(
        CHAT,
        headers=AUTH,
        json={**BODY, "messages": [{"role": "user", "content": "Use " + secret}]},
    )
    assert response.status_code == 200, response.text
    assert len(bodies) == 2 and bodies[0] == bodies[1]
    assert snapshots[0] > 0 and snapshots[0] == snapshots[1]
    assert privacy.enrolled == 1
    assert secret not in json.dumps(bodies)
    assert "ov_privacy:" in json.dumps(bodies)


@pytest.mark.parametrize("initial_failure", [False, True])
async def test_hidden_tool_continuation_failure_does_not_restart_on_another_upstream(
    running_gateway,
    initial_failure,
):
    app, client, _, _, _, _ = running_gateway
    app.state.config.default_upstreams["a"].failover = True
    app.state.config.default_upstreams["b"].failover = True
    app.state.config.default_profile.gateway_tools = True
    app.state.config.default_profile.disabled_tools = []
    calls = []

    async def handle(request):
        if request.path == "/mcp":
            return web.json_response(
                {
                    "jsonrpc": "2.0",
                    "id": 1,
                    "result": {"content": [{"type": "text", "text": "blue"}]},
                }
            )
        if request.path != CHAT:
            return None
        calls.append(request.headers["Authorization"])
        if len(calls) == 1 + initial_failure:
            return web.json_response(
                completion(
                    {"role": "assistant", "content": "Looking.", "tool_calls": [tool_call()]},
                    "tool_calls",
                )
            )
        return reject()

    app.state.test_backend["handler"] = handle
    response = await client.post(CHAT, headers=AUTH, json=BODY)
    assert response.status_code == 429 and response.content == ERROR
    assert calls == (
        ["Bearer a-secret", "Bearer b-secret", "Bearer b-secret"]
        if initial_failure
        else ["Bearer a-secret", "Bearer a-secret"]
    )
    row = await log(app)
    assert "hidden_tool_loop_failed" in row.get("degradations", [row.get("degradation")])
    if initial_failure:
        assert row["failover"] == [{"upstream_id": "a", "status": 429, "reason": "upstream_error"}]
    else:
        assert "failover" not in row
    assert [call["kind"] for call in row["upstream_calls"]] == (
        ["model"] * (1 + initial_failure) + ["tool_continuation"]
    )
    assert row["upstream_calls"][-1]["status"] == 429
