"""Opt-in failover rebuilds the original request for each managed upstream."""

import asyncio
import json
import socket

import pytest
from aiohttp import web
from test_app import completion, tool_call
from test_compaction import summary_response

from openviking_gateway.proxy import ProxyRequest
from openviking_gateway.tool_protocols.common import SUMMARY_HEADROOM, sse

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


def reject(status=429, body=ERROR, content_type="application/json"):
    return web.Response(
        body=body,
        status=status,
        headers={"Content-Type": content_type, "Retry-After": "7", "Request-Id": "failed-a"},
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
            return reject(*failures[name])
        return None

    app.state.test_backend["handler"] = handle
    return calls


async def log(app):
    rows = await app.state.management.logs("other")
    assert len(rows) == 1
    return rows[0]


async def test_default_off_preserves_error_bytes_headers_and_log(running_gateway):
    app, client, _, _, _, _ = running_gateway
    calls = backend(app, {"a": (429, ERROR)})
    response = await client.post(CHAT, headers=AUTH, json=BODY)
    assert response.status_code == 429 and response.content == ERROR
    assert response.headers["retry-after"] == "7"
    assert response.headers["request-id"] == "failed-a"
    assert [name for name, _, _ in calls] == ["a"]
    row = await log(app)
    assert "failover" not in row and row["upstream_id"] == "a"
    assert len(row["upstream_calls"]) == 1


@pytest.mark.parametrize("status", [402, 429, 500])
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


async def test_timings_cover_every_attempt_once(running_gateway, monkeypatch):
    app, client, _, _, _, _ = running_gateway
    app.state.config.default_upstreams["a"].failover = True
    prepare = ProxyRequest.prepare

    async def slow_prepare(self):
        await asyncio.sleep(0.05)
        await prepare(self)

    async def handle(request):
        if request.headers.get("Authorization") == "Bearer a-secret":
            await asyncio.sleep(0.15)
            return reject()

    monkeypatch.setattr(ProxyRequest, "prepare", slow_prepare)
    app.state.test_backend["handler"] = handle
    response = await client.post(CHAT, headers=AUTH, json=BODY)
    assert response.status_code == 200, response.text
    row = await log(app)
    assert row["prepare_ms"] >= 100
    # The first byte is the answering upstream's, not counted from the failed attempt.
    assert row["duration_ms"] - row["upstream_ttfb_ms"] >= 150


@pytest.mark.parametrize(
    "status,body,stream,retried",
    [
        (403, b'{"error":{"code":"InvalidSubscription"}}', False, True),
        (403, b'{"code":"AccountOverdueError"}', False, True),
        (403, ERROR, False, False),
        (403, b'{"error":{"code":"AccountOverdueError"}}', True, False),
        (400, ERROR, False, False),
    ],
    ids=["subscription", "overdue", "other-403", "stream-403", "400"],
)
async def test_only_billing_403_codes_trigger_fallback(
    running_gateway, status, body, stream, retried
):
    app, client, _, _, _, _ = running_gateway
    app.state.config.default_upstreams["a"].failover = True
    content_type = "text/event-stream" if stream else "application/json"
    calls = backend(app, {"a": (status, body, content_type)})
    response = await client.post(CHAT, headers=AUTH, json={**BODY, "stream": stream})
    if retried:
        assert response.status_code == 200, response.text
        assert [name for name, _, _ in calls] == ["a", "b"]
        assert (await log(app))["failover"][0]["status"] == 403
    else:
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
    calls = backend(app, {"a": (429, ERROR), "b": (503, ERROR), "c": (502, ERROR)})
    response = await client.post(CHAT, headers=AUTH, json=BODY)
    assert response.status_code == (502 if middle_enabled else 503)
    expected = ["a", "b", "c"] if middle_enabled else ["a", "b"]
    assert [name for name, _, _ in calls] == expected
    # The upstream that answered, after failover.
    assert response.headers["x-openviking-upstream-id"] == expected[-1]
    row = await log(app)
    assert row["upstream_id"] == expected[-1]
    assert [item["upstream_id"] for item in row["failover"]] == expected[:-1]
    assert len(row["upstream_calls"]) == len(expected)


async def test_unlisted_models_use_their_own_tier(running_gateway):
    app, client, _, _, _, _ = running_gateway
    upstreams = app.state.config.default_upstreams
    for name in "abc":
        upstreams[name].failover = True
    upstreams["b"].accept_unlisted = True
    upstreams["c"].accept_unlisted, upstreams["c"].models = True, ["other"]
    # A listed model never reaches C, which accepts it only as unlisted.
    calls = backend(app, {"a": (429, ERROR), "b": (503, ERROR)})
    response = await client.post(CHAT, headers=AUTH, json=BODY)
    assert response.status_code == 503
    assert [name for name, _, _ in calls] == ["a", "b"]
    # A model no upstream lists goes to those that accept it, and fails over among them only.
    calls = backend(app, {"b": (503, ERROR)})
    response = await client.post(CHAT, headers=AUTH, json={**BODY, "model": "unlisted"})
    assert response.status_code == 200, response.text
    assert [(name, body["model"]) for name, body, _ in calls] == [
        ("b", "unlisted"),
        ("c", "unlisted"),
    ]


@pytest.mark.parametrize(
    "model,switches,failing,called",
    [
        ("unlisted", "a", "a", "ab"),
        ("model", "a", "a", "a"),
        ("unlisted", "", "a", "a"),
        ("unlisted", "abc", "abc", "abc"),
    ],
    ids=["unlisted", "listed", "switch-off", "all-404"],
)
async def test_404_fails_over_only_for_an_unlisted_model(
    running_gateway, model, switches, failing, called
):
    app, client, _, _, _, _ = running_gateway
    upstreams = app.state.config.default_upstreams
    for name in "abc":
        upstreams[name].accept_unlisted = True
        upstreams[name].failover = name in switches
    calls = backend(app, dict.fromkeys(failing, (404, ERROR)))
    response = await client.post(CHAT, headers=AUTH, json={**BODY, "model": model})
    assert [name for name, _, _ in calls] == list(called)
    assert response.headers["x-openviking-upstream-id"] == called[-1]
    if called[-1] in failing:
        assert response.status_code == 404 and response.content == ERROR
    else:
        assert response.status_code == 200, response.text
    row = await log(app)
    expected = [
        {"upstream_id": name, "status": 404, "reason": "upstream_error"} for name in called[:-1]
    ]
    assert row.get("failover", []) == expected


async def test_empty_list_accepting_unlisted_is_only_a_fallback(running_gateway):
    app, client, _, _, _, _ = running_gateway
    upstreams = app.state.config.default_upstreams
    # A sorts first, but with no list and accept_unlisted it never outranks one naming the model.
    upstreams["a"].accept_unlisted, upstreams["a"].models = True, []
    calls = backend(app, {})
    response = await client.post(CHAT, headers=AUTH, json=BODY)
    assert response.status_code == 200, response.text
    assert [name for name, _, _ in calls] == ["b"]
    calls = backend(app, {})
    await client.post(CHAT, headers=AUTH, json={**BODY, "model": "unlisted"})
    assert [name for name, _, _ in calls] == ["a"]


@pytest.mark.parametrize(
    "excluded",
    [
        {"auth_mode": "passthrough"},
        {"coding_plan": True},
    ],
    ids=["passthrough", "blocked-plan"],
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
async def test_connection_failure_falls_back_with_transport_reason(
    running_gateway, resetting_server, failure
):
    app, client, _, _, _, _ = running_gateway
    upstream = app.state.config.default_upstreams["a"]
    upstream.failover = True
    if failure == "unreachable":
        with socket.socket() as sock:
            sock.bind(("127.0.0.1", 0))
            upstream.base_url = f"http://127.0.0.1:{sock.getsockname()[1]}/v1"
    else:
        upstream.base_url = resetting_server
    calls = backend(app, {})
    response = await client.post(CHAT, headers=AUTH, json=BODY)
    assert response.status_code == 200, response.text
    assert [name for name, _, _ in calls] == ["b"]
    row = await log(app)
    assert row["failover"] == [
        {"upstream_id": "a", "status": None, "reason": "upstream_" + failure}
    ]
    assert row["upstream_calls"][0]["status"] is None


async def test_timeout_waiting_for_response_headers_never_retries(running_gateway):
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
        response = await client.post(CHAT, headers=AUTH, json=BODY)
    finally:
        release.set()
    assert response.status_code == 504 and response.json()["reason"] == "upstream_timeout"
    assert calls == ["Bearer a-secret"]
    row = await log(app)
    assert "failover" not in row
    assert len(row["upstream_calls"]) == 1
    assert row["upstream_calls"][0]["error"] == "upstream_timeout"


async def test_recall_is_replayed_in_same_session_and_next_turn_starts_at_original(
    running_gateway,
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
    headers = {**AUTH, "X-OpenViking-Session": "failover-recall"}
    response = await client.post(CHAT, headers=headers, json=BODY)
    assert response.status_code == 200, response.text
    assert len(recalls) == 1
    assert len(attempts) == 2
    assert "Memory data" in json.dumps(attempts[0][1])
    assert attempts[0][1] == attempts[1][1]
    first = await log(app)
    assert first["degradation"] == "upstream_changed" and first["recall_count"] == 1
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


async def test_target_rebuilds_vendor_fields_window_and_tool_policy(running_gateway):
    app, client, _, _, _, _ = running_gateway
    upstreams = app.state.config.default_upstreams
    upstreams["a"].failover = True
    upstreams["a"].vendor = "ark"
    upstreams["a"].context_windows = {"model": 8192}
    upstreams["b"].context_windows = {"model": 16384}
    upstreams["b"].allow_gateway_tools = False
    app.state.config.default_profile.gateway_tools = True
    app.state.config.default_profile.disabled_tools = []
    calls = backend(app, {"a": (429, ERROR)})
    response = await client.post(CHAT, headers=AUTH, json=BODY)
    assert response.status_code == 200, response.text
    first, second = [body for _, body, _ in calls]
    assert "prompt_cache_key" in first and "prompt_cache_key" not in second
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


async def test_other_endpoints_are_forwarded_once(running_gateway):
    app, client, _, _, _, _ = running_gateway
    app.state.config.default_upstreams["a"].failover = True
    calls = backend(app, {"a": (503, ERROR)}, path="/v1/files")
    response = await client.post("/v1/files", headers=AUTH, json={"purpose": "assistants"})
    assert response.status_code == 503 and response.content == ERROR
    assert [name for name, _, _ in calls] == ["a"]
    assert "failover" not in await log(app)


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


async def test_hidden_tool_continuation_failure_does_not_restart_on_another_upstream(
    running_gateway,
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
        if len(calls) == 1:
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
    assert calls == ["Bearer a-secret", "Bearer a-secret"]
    row = await log(app)
    assert "hidden_tool_loop_failed" in row.get("degradations", [row.get("degradation")])
    assert "failover" not in row
    assert [call["kind"] for call in row["upstream_calls"]] == ["model", "tool_continuation"]
    assert row["upstream_calls"][-1]["status"] == 429
    # What the loop did before it failed is still in the record.
    assert row["hidden_rounds"] == 1 and row["first_upstream_input_tokens"] == 100
    assert [(t["name"], t["outcome"]) for t in row["tools"]] == [("openviking_find", "done")]
    assert row["upstream_calls"][0]["stop_reason"] == "tool_calls"


async def test_compaction_summary_and_main_request_fail_over_separately(running_gateway):
    app, client, _, _, _, _ = running_gateway
    upstreams = app.state.config.default_upstreams
    upstreams["a"].failover = upstreams["b"].failover = True
    profile = app.state.config.default_profile
    profile.compaction, profile.context_window, profile.summary_max_tokens = True, 1024, 1000
    calls = []

    async def handle(request):
        if request.path != CHAT:
            return None
        name = request.headers["Authorization"].removeprefix("Bearer ").removesuffix("-secret")
        body = await request.json()
        calls.append((name, body.get("max_tokens"), body))
        if name == "a":
            return reject()
        return web.json_response(summary_response("chat", "Use the blue cluster."))

    app.state.test_backend["handler"] = handle
    body = {
        "model": "model",
        "messages": [
            {"role": "user", "content": "Background " * 1000},
            {"role": "assistant", "content": "Use blue."},
            {"role": "user", "content": "Verify the deployment?"},
        ],
    }
    response = await client.post(
        CHAT, headers={**AUTH, "X-OpenViking-Session": "compaction"}, json=body
    )
    assert response.status_code == 200, response.text
    cap = 1000 + SUMMARY_HEADROOM
    assert [(name, tokens) for name, tokens, _ in calls] == [
        ("a", cap),
        ("b", cap),
        ("a", None),
        ("b", None),
    ]
    assert "gateway-compaction" in str(calls[-1][2])
    row = await log(app)
    assert row["upstream_id"] == "b" and row["compaction_tokens"] > 0
    assert row["failover"] == [
        {"upstream_id": "a", "status": 429, "reason": "upstream_error", "kind": "summary"},
        {"upstream_id": "a", "status": 429, "reason": "upstream_error"},
    ]
    assert [call["kind"] for call in row["upstream_calls"]] == [
        "summary",
        "summary",
        "model",
        "model",
    ]


async def test_stream_failure_after_first_chunk_never_switches(running_gateway):
    app, client, _, _, _, _ = running_gateway
    app.state.config.default_upstreams["a"].failover = True
    calls = []
    first = sse({"choices": [{"delta": {"content": "Already sent"}, "finish_reason": None}]})

    async def handle(request):
        if request.path != CHAT:
            return None
        calls.append(request.headers["Authorization"])
        response = web.StreamResponse(headers={"Content-Type": "text/event-stream"})
        await response.prepare(request)
        await response.write(first)
        await asyncio.sleep(0.05)
        request.transport.close()
        return response

    app.state.test_backend["handler"] = handle
    response = await client.post(CHAT, headers=AUTH, json={**BODY, "stream": True})
    assert response.status_code == 200
    assert response.content.startswith(first)
    assert "upstream_disconnected" in response.text
    assert calls == ["Bearer a-secret"]
    assert "failover" not in await log(app)


def cut_off(status, release=None):
    """Send ``status`` headers, then lose the body: drop the connection, or stall on ``release``."""

    async def respond(request):
        response = web.StreamResponse(status=status, headers={"Content-Type": "application/json"})
        response.content_length = 4096
        await response.prepare(request)
        await response.write(b'{"error":')
        if release is None:
            request.transport.close()
        else:
            await release.wait()
        return response

    return respond


async def test_403_whose_body_is_lost_is_not_resent(running_gateway):
    app, client, _, _, _, _ = running_gateway
    app.state.config.default_upstreams["a"].failover = True
    calls = []

    async def handle(request):
        if request.path != CHAT:
            return None
        calls.append(request.headers["Authorization"])
        return await cut_off(403)(request)

    app.state.test_backend["handler"] = handle
    response = await client.post(CHAT, headers=AUTH, json=BODY)
    assert response.status_code >= 500
    assert calls == ["Bearer a-secret"]
    row = await log(app)
    assert "failover" not in row
    assert row["upstream_calls"][0]["status"] == 403


def summary_backend(app, summary):
    """Answer the first summary request with ``summary``; everything else succeeds."""
    calls = []

    async def handle(request):
        if request.path != CHAT:
            return None
        name = request.headers["Authorization"].removeprefix("Bearer ").removesuffix("-secret")
        body = await request.json()
        kind = "summary" if body.get("max_tokens") == 1000 + SUMMARY_HEADROOM else "model"
        calls.append((name, kind))
        if kind == "summary" and len(calls) == 1:
            return await summary(request)
        if kind == "summary":
            return web.json_response(summary_response("chat", "Use the blue cluster."))
        return None

    app.state.test_backend["handler"] = handle
    app.state.config.default_upstreams["a"].failover = True
    profile = app.state.config.default_profile
    profile.compaction, profile.context_window, profile.summary_max_tokens = True, 1024, 1000
    body = {
        "model": "model",
        "messages": [
            {"role": "user", "content": "Background " * 1000},
            {"role": "assistant", "content": "Use blue."},
            {"role": "user", "content": "Verify the deployment?"},
        ],
    }
    return calls, body


async def test_summary_lost_after_status_is_not_resent(running_gateway):
    app, client, _, _, _, _ = running_gateway
    calls, body = summary_backend(app, cut_off(200))
    await client.post(CHAT, headers={**AUTH, "X-OpenViking-Session": "lost"}, json=body)
    assert calls[0] == ("a", "summary") and ("b", "summary") not in calls, calls
    assert not any(hop.get("kind") == "summary" for hop in (await log(app)).get("failover", []))


async def test_summary_failure_status_switches_without_waiting_for_body(running_gateway):
    app, client, _, _, _, _ = running_gateway
    release = asyncio.Event()
    calls, body = summary_backend(app, cut_off(429, release))
    try:
        response = await client.post(
            CHAT, headers={**AUTH, "X-OpenViking-Session": "stalled"}, json=body
        )
    finally:
        release.set()
    assert response.status_code == 200, response.text
    assert [call for call in calls if call[1] == "summary"] == [("a", "summary"), ("b", "summary")]
    assert (await log(app))["failover"][0] == {
        "upstream_id": "a",
        "status": 429,
        "reason": "upstream_error",
        "kind": "summary",
    }


async def test_upstream_id_header_encodes_ids_a_header_cannot_carry(running_gateway):
    # An upstream ID is any string its creator put in the management route's path.
    app, client, _, _, _, _ = running_gateway
    upstreams = app.state.config.default_upstreams
    upstreams["方舟\r\nx: 1"] = upstreams["a"].model_copy(update={"priority": 9})
    response = await client.post(CHAT, headers=AUTH, json=BODY)
    assert response.status_code == 200, response.text
    assert response.headers["x-openviking-upstream-id"] == "%E6%96%B9%E8%88%9F%0D%0Ax:%201"
