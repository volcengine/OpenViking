"""A trusted host can supply upstreams and a base profile for a single request."""

import base64
import json
import time
from pathlib import Path

import pytest
from aiohttp import web
from conftest import mcp_tool
from starlette.datastructures import Headers

from openviking_gateway import proxy
from openviking_gateway.host_metrics import HEADER
from openviking_gateway.storage import digest

AUTH = {"Authorization": "Bearer user-key"}
ACCOUNT = "k_" + digest("openviking\0user-key")
UPSTREAMS = "X-OpenViking-Upstreams"
PROFILE = "X-OpenViking-Profile"
CHAT = "/v1/chat/completions"
BODY = {"model": "model", "messages": [{"role": "user", "content": "Hello"}]}
EXAMPLES = json.loads((Path(__file__).parent / "fixtures/host-delivery.json").read_text())


def upstream(identifier, base="https://provider.example.org/v1", **fields):
    return {
        "id": identifier,
        "protocol": "chat",
        "base_url": base,
        "api_key": "key-" + identifier,
        **fields,
    }


def headers(upstreams=None, profile=None, **fields):
    result = {**AUTH, **fields}
    if upstreams is not None:
        result[UPSTREAMS] = json.dumps(upstreams)
    if profile is not None:
        result[PROFILE] = json.dumps(profile)
    return result


async def test_delivery_respects_an_issued_keys_upstream_selection(host_gateway):
    app, *_ = host_gateway
    issued = {
        "account": ACCOUNT,
        "policy_id": "default",
        "models": ["model"],
        "upstream_ids": ["owned"],
    }
    delivery = Headers(headers([upstream("other"), upstream("owned")]))
    binding = await proxy.resolve_binding(app.state.management, app.state.config, issued, delivery)
    assert [u["id"] for u in binding.upstreams] == ["owned"]
    assert binding.models == ["model"]


@pytest.mark.parametrize("example", EXAMPLES, ids=lambda example: example["name"])
async def test_shared_delivery_examples(host_gateway, gateway_backend, monkeypatch, example):
    app, client, *_ = host_gateway
    selected = next(u for u in example["upstreams"] if u["id"] == example["expected_first"])
    path = proxy.PRIMARY_PATH[example["protocol"]]
    sent = []

    # Handle the synthetic provider's URL locally, keeping the complete wire fixture intact.
    open_upstream = proxy.open_upstream

    async def local(http, method, url, wait, **kwargs):
        sent.append((url, kwargs["headers"]["Authorization"]))
        return await open_upstream(http, method, gateway_backend[0] + path, wait, **kwargs)

    monkeypatch.setattr(proxy, "open_upstream", local)
    body = {"model": example["model"], "messages": BODY["messages"]}
    if example["protocol"] == "responses":
        body = {"model": example["model"], "input": "Hello"}
    response = await client.post(
        path, json=body, headers=headers(example["upstreams"], example.get("profile"))
    )
    assert response.status_code == 200, response.text
    assert response.headers["x-openviking-upstream-id"] == selected["id"]
    assert sent == [(proxy.upstream_url(selected, path), "Bearer " + selected["api_key"])]
    [call] = (await app.state.management.logs(ACCOUNT))[0]["upstream_calls"]
    assert (call["auth_mode"] == "coding_plan") == selected.get("coding_plan", False)


async def test_affinity_uses_current_delivery_and_rotated_credentials(
    host_gateway, gateway_backend
):
    _, client, _, _, captured, _ = host_gateway
    base = gateway_backend[0]
    a = upstream("a", base + "/a/v1", priority=2)
    b = upstream("b", base + "/b/v1", priority=1)
    c = upstream("c", base + "/c/v1", priority=3)
    rotated = {**a, "base_url": base + "/rotated/v1", "api_key": "rotated"}
    session = {"X-OpenViking-Session": "affinity"}
    for candidates, winner, changed in (
        ([b, a], a, False),
        ([c, b, rotated], rotated, False),
        ([b, c], c, True),
    ):
        response = await client.post(CHAT, headers=headers(candidates, **session), json=BODY)
        assert response.status_code == 200, response.text
        assert response.headers["x-openviking-upstream-id"] == winner["id"]
        assert ("upstream_changed" in response.headers.get("x-openviking-degraded", "")) == changed
        assert captured[-1][0] == winner["base_url"].removeprefix(base) + "/chat/completions"
        assert captured[-1][2]["Authorization"] == "Bearer " + winner["api_key"]
    response = await client.post(CHAT, headers=headers(**session), json=BODY)
    assert response.status_code == 200
    assert response.headers["x-openviking-upstream-id"] == "chat"
    assert captured[-1][2]["Authorization"] == "Bearer model-secret"


@pytest.mark.parametrize(
    ("status", "unlisted", "enabled", "winner"),
    [
        (None, False, True, "b"),
        (500, False, True, "b"),
        (404, True, True, "b"),
        (404, False, True, "a"),
        (500, False, False, "a"),
    ],
)
async def test_delivered_failover_tier_and_keys(
    host_gateway, gateway_backend, status, unlisted, enabled, winner
):
    app, client, _, _, _, _ = host_gateway
    base = gateway_backend[0]
    calls = []
    received = []
    reports = []
    app.state.report_observation = reports.append

    async def record(request):
        if request.path.startswith(("/a/", "/b/")):
            calls.append((request.path, request.headers["Authorization"]))
            if request.path.startswith("/a/"):
                await request.read()
                received.append(time.time_ns() // 1000)
                if status is None:
                    request.transport.close()
                return web.json_response({"error": "unavailable"}, status=status or 500)

    app.state.test_backend["handler"] = record
    a = upstream("a", base + "/a", priority=2, failover=enabled, accept_unlisted=unlisted)
    b = upstream("b", base + "/b", priority=1, accept_unlisted=unlisted)
    hints = {
        HEADER: "1",
        "X-OpenViking-Metric-Attempt": "a" * 32 + "." + "b" * 32,
        "X-OpenViking-Metric-Account": "lab",
        "X-OpenViking-Resource-Id": "store",
        "X-OpenViking-Upstream-Url": "https://legacy.example.org",
        "X-OpenViking-Upstream-Key": "legacy",
    }
    response = await client.post(CHAT, headers=headers([a, b], **hints), json=BODY)
    assert response.status_code == (200 if winner == "b" else status)
    assert response.headers["x-openviking-upstream-id"] == winner
    facts = json.loads(base64.urlsafe_b64decode(response.headers[HEADER]))
    assert facts["forwarded"] and facts["upstream_status"] == response.status_code
    (report,) = reports
    assert 0 < report["main_send_us"] == facts["main_send_us"] <= received[0]
    expected_calls = [("/a/chat/completions", "Bearer key-a")]
    if winner == "b":
        expected_calls.append(("/b/chat/completions", "Bearer key-b"))
    assert calls == expected_calls
    row = (await app.state.management.logs(ACCOUNT))[0]
    assert [attempt["upstream_id"] for attempt in row.get("failover", [])] == (
        ["a"] if winner == "b" else []
    )


async def test_saved_response_and_child_paths_require_the_original_id(
    host_gateway, gateway_backend
):
    _, client, _, _, captured, _ = host_gateway
    base = gateway_backend[0]
    a = upstream("a", base + "/a/v1", protocol="responses")
    b = upstream("b", base + "/b/v1", protocol="responses", priority=3)
    response = await client.post(
        "/api/v3/responses", headers=headers([a]), json={"model": "model", "input": "Hello"}
    )
    assert response.status_code == 200
    rid = response.json()["id"]
    rotated = {**a, "api_key": "rotated"}
    for method, suffix in (
        ("GET", ""),
        ("GET", "/input_items"),
        ("POST", "/cancel"),
        ("DELETE", ""),
    ):
        url = "/api/v3/responses/" + rid + suffix
        response = await client.request(method, url, headers=headers([b, rotated]))
        assert response.status_code == 200
        assert response.headers["x-openviking-upstream-id"] == "a"
        assert captured[-1][0] == "/a/v1/responses/" + rid + suffix
        assert captured[-1][2]["Authorization"] == "Bearer rotated"
        before = len(captured)
        for absent in ([], [b], [{**a, "enabled": False}], [{**a, "protocol": "chat"}]):
            response = await client.request(method, url, headers=headers(absent))
            assert response.status_code == 403
            assert response.json()["reason"] == "response_upstream_disallowed"
        assert len(captured) == before


async def test_model_windows_follow_aliases_and_report_conflicts(host_gateway):
    _, client, _, _, captured, _ = host_gateway
    items = [
        upstream(
            "a",
            models=["alpha", "beta", "shared"],
            aliases={"alias": "alpha"},
            context_windows={"alpha": 32000},
        ),
        upstream(
            "b", models=["alpha", "shared"], context_windows={"alpha": 64000, "shared": 128000}
        ),
        upstream("c", enabled=False, models=["alias"]),
    ]
    auth = headers(items, {"context_window": 128000})
    response = await client.get("/v1/models?include=context_window", headers=auth)
    assert [
        (row["id"], row["context_window"], row["context_window_source"])
        for row in response.json()["data"]
    ] == [
        ("alias", 32000, "upstream"),
        ("alpha", None, "conflict"),
        ("beta", 128000, "profile_default"),
        ("shared", 128000, "mixed"),
    ]
    assert not captured


async def test_models_use_and_validate_the_request_binding(host_gateway):
    _, client, _, _, captured, _ = host_gateway
    items = [
        upstream("a", models=["alpha"], aliases={"alias": "alpha"}),
        upstream("b", enabled=False, models=["beta"]),
    ]
    for path in ("/v1/models", "/api/v3/models", "/api/compatible/v1/models"):
        response = await client.get(path, headers=headers(items))
        assert response.status_code == 200
        assert sorted(row["id"] for row in response.json()["data"]) == ["alias", "alpha"]
        response = await client.get(path, headers={**AUTH, PROFILE: "not-json"})
        assert response.status_code == 400 and response.json()["reason"] == "host_profile_invalid"
    response = await client.get("/v1/models", headers={UPSTREAMS: "not-json"})
    assert response.status_code == 401
    assert not captured


async def test_host_profile_merges_and_client_can_only_narrow_tools(host_gateway):
    app, client, _, _, captured, _ = host_gateway
    app.state.config.default_profile.gateway_tools = True
    app.state.test_backend["catalog"] = [
        {**mcp_tool("find", {}), "annotations": {"readOnlyHint": True}},
        mcp_tool("write", {}),
    ]
    for index, (overlay, context) in enumerate(
        (
            ({"recall": False}, {"tools_read_only": True}),
            ({"recall": False, "tools_read_only": True}, {"tools_read_only": False}),
        )
    ):
        response = await client.post(
            CHAT,
            json=BODY,
            headers=headers(
                profile=overlay,
                **{
                    "X-OpenViking-Session": "profile-" + str(index),
                    "X-OpenViking-Context": json.dumps(context),
                },
            ),
        )
        assert response.status_code == 200, response.text
        sent = json.loads(captured[-1][1])
        assert [tool["function"]["name"] for tool in sent["tools"]] == ["openviking_find"]
        assert "Memory data" not in str(sent)
    response = await client.post(
        CHAT,
        json=BODY,
        headers=headers(profile={"client_overrides": False}, **{"X-OpenViking-Context": "{}"}),
    )
    assert response.status_code == 403
    assert response.json()["reason"] == "context_override_not_allowed"


@pytest.mark.parametrize("gateway_config", [{"host_routing": False}])
async def test_disabled_delivery_is_opaque_and_stripped(host_gateway):
    _, client, _, _, captured, _ = host_gateway
    response = await client.post(
        CHAT, headers={**AUTH, UPSTREAMS: "malformed", PROFILE: "malformed"}, json=BODY
    )
    assert response.status_code == 200
    assert response.headers["x-openviking-upstream-id"] == "chat"
    assert all(not k.lower().startswith("x-openviking-") for k in captured[-1][2])


async def test_absent_candidates_keep_legacy_routing_but_empty_delivery_has_no_fallback(
    host_gateway,
):
    app, client, _, _, captured, _ = host_gateway
    chat = app.state.config.default_upstreams["chat"]
    chat.auth_mode = "passthrough"
    legacy = {"X-OpenViking-Upstream-Url": chat.base_url, "X-OpenViking-Upstream-Key": "legacy"}
    response = await client.post(
        CHAT, json=BODY, headers=headers(profile={"recall": False}, **legacy)
    )
    assert response.status_code == 200 and response.headers["x-openviking-upstream-id"] == "chat"
    assert captured[-1][2]["Authorization"] == "Bearer legacy"
    response = await client.post(CHAT, json=BODY, headers=headers([], **legacy))
    assert response.status_code == 404 and response.json()["reason"] == "no_matching_upstream"
    assert len(captured) == 1


MARKER = "redaction-test-marker"


@pytest.mark.parametrize(
    ("name", "values"),
    [
        (UPSTREAMS, [b'["\xff"]']),
        (UPSTREAMS, [" " * 8193]),
        (UPSTREAMS, ["{}"]),
        (UPSTREAMS, ["null"]),
        (UPSTREAMS, [json.dumps([upstream(str(i)) for i in range(17)])]),
        (UPSTREAMS, [json.dumps([upstream("a"), upstream("a")])]),
        (UPSTREAMS, [json.dumps([upstream("invalid/id")])]),
        (UPSTREAMS, [json.dumps([upstream("a", auth_mode="passthrough")])]),
        (UPSTREAMS, [json.dumps([upstream("a", api_key="")])]),
        (UPSTREAMS, [json.dumps([upstream("a", api_key="a" * 1025)])]),
        (UPSTREAMS, [json.dumps([upstream("a", api_key=MARKER + " ")])]),
        (UPSTREAMS, [json.dumps([upstream("a", base="https://mödél.example.org")])]),
        (UPSTREAMS, [json.dumps([upstream("a", **{MARKER: True})])]),
        (UPSTREAMS, [json.dumps([upstream("a", prices={MARKER: {"input": -1}})])]),
        (UPSTREAMS, ["[]", "[]"]),
        (PROFILE, [" " * 2049]),
        (PROFILE, [b'{"name":"\xff"}']),
        (PROFILE, ["[]"]),
        (PROFILE, ["null"]),
        (PROFILE, ["{}", "{}"]),
        (PROFILE, ['{"recall":false, "recall":true}']),
        (PROFILE, ['{"score_threshold":NaN}']),
        (PROFILE, [json.dumps({MARKER: 42})]),
        (PROFILE, [json.dumps({"quotas": {MARKER: -1}})]),
        (PROFILE, [json.dumps({"id": MARKER})]),
        (PROFILE, [json.dumps({"revision": MARKER})]),
    ],
)
async def test_invalid_delivery_is_rejected_without_echoing_input(host_gateway, name, values):
    app, client, _, _, captured, _ = host_gateway
    response = await client.post(
        CHAT, json=BODY, headers=[*AUTH.items(), *((name, v) for v in values)]
    )
    reason = "host_upstreams_invalid" if name == UPSTREAMS else "host_profile_invalid"
    assert response.status_code == 400
    assert response.json()["reason"] == reason
    assert response.headers["x-openviking-upstream-attempted"] == "0"
    row = (await app.state.management.logs(ACCOUNT))[0]
    assert row["error_reason"] == reason
    assert MARKER not in response.text + str(response.headers) + json.dumps(row)
    assert not captured


async def test_exact_limits_accept_ascii_padding(host_gateway, gateway_backend):
    _, client, _, _, _, _ = host_gateway
    raw = json.dumps([upstream("a", gateway_backend[0] + "/v1")])
    response = await client.post(
        CHAT, json=BODY, headers={**AUTH, UPSTREAMS: raw.ljust(8192), PROFILE: "{}".ljust(2048)}
    )
    assert response.status_code == 200
    assert response.headers["x-openviking-upstream-id"] == "a"
