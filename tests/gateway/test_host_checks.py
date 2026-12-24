"""Trusted hosts check an unsaved upstream without an OpenViking credential."""

import json
import logging
import sqlite3
from contextlib import closing

import pytest


@pytest.mark.parametrize("operation", ["test", "models"])
async def test_host_checks_are_absent_by_default(running_gateway, operation):
    _, client, *_ = running_gateway
    assert (await client.post("/host/upstreams/" + operation, json={})).status_code == 404


@pytest.mark.parametrize("gateway_config", [{"default_profile": {"gateway_tools": True}}])
async def test_host_checks_contact_only_the_model_provider(host_gateway, caplog):
    caplog.set_level(logging.DEBUG)
    app, client, _, _, captured, writes = host_gateway
    upstream = {
        "protocol": "chat",
        "base_url": app.state.openviking_url + "/v1",
        "api_key": "private-check-credential",
    }

    def stored_rows():
        snapshot = {}
        for name in ("management.sqlite3", "kernel.sqlite3"):
            with closing(sqlite3.connect(app.state.config.directory / name)) as connection:
                snapshot[name] = list(connection.iterdump())
        return snapshot

    before = stored_rows()
    for operation, payload in (
        ("test", {}),
        ("test", {"model": "private-check-model"}),
        ("models", {}),
    ):
        response = await client.post(
            "/host/upstreams/" + operation, json={"upstream": upstream, **payload}
        )
        assert response.status_code == 200, response.text
        assert response.json()["reason"] == "passed"
        assert upstream["api_key"] not in response.text + str(response.headers)
    assert [path for path, *_ in captured] == ["/v1/models", "/v1/chat/completions", "/v1/models"]
    assert all(
        headers["Authorization"] == "Bearer " + upstream["api_key"] for _, _, headers in captured
    )
    assert "tools" not in json.loads(captured[1][1])
    assert not app.state.test_backend.get("tools_calls") and not writes
    assert stored_rows() == before
    assert app.state.stats.requests == 0
    assert upstream["api_key"] not in caplog.text and "private-check-model" not in caplog.text


@pytest.mark.parametrize("gateway_config", [{"default_upstreams": {}, "upstream_egress": "public"}])
async def test_host_checks_use_connection_egress_policy(host_gateway):
    _, client, _, _, captured, _ = host_gateway
    for addresses in (
        {"base_url": "https://127.0.0.1"},
        {"base_url": "https://localhost"},
        {"base_url": "https://model.example", "models_url": "https://127.0.0.1/models"},
    ):
        upstream = {"protocol": "chat", "api_key": "example", **addresses}
        for operation in ("test", "models"):
            response = await client.post(
                "/host/upstreams/" + operation, json={"upstream": upstream}
            )
            assert response.status_code == 200
            assert response.json()["reason"] == "upstream_address_blocked"
    assert not captured


@pytest.mark.parametrize(
    "operation,payload,kind",
    [("test", {}, "connection"), ("test", {"model": "model"}, "model"), ("models", {}, "models")],
)
async def test_host_reports_unsupported_credential_as_check_result(
    host_gateway, operation, payload, kind
):
    app, client, _, _, captured, _ = host_gateway
    upstream = {
        "protocol": "chat",
        "base_url": app.state.openviking_url + "/v1",
        "api_key": "sk-ant-oat-example",
    }
    response = await client.post(
        "/host/upstreams/" + operation, json={"upstream": upstream, **payload}
    )
    assert response.status_code == 200
    result = response.json()
    assert result["kind"] == kind and result["reason"] == "oauth_credential_unsupported"
    assert result["ok"] is False and not captured
    assert upstream["api_key"] not in response.text


@pytest.mark.parametrize("operation", ["test", "models"])
async def test_admin_unsupported_credential_keeps_http_error(running_gateway, operation):
    app, client, admin, _, captured, _ = running_gateway
    upstream = await app.state.management.get("tenant", "upstreams", "chat")
    upstream["api_key"] = "sk-ant-oat-example"
    await app.state.management.save("tenant", "upstreams", "chat", upstream)
    response = await client.post("/admin/upstreams/chat/" + operation, headers=admin, json={})
    assert response.status_code == 403
    assert response.json()["reason"] == "oauth_credential_unsupported" and not captured


@pytest.mark.parametrize(
    "changes",
    [
        {"api_key": "test-private-value "},
        {"id": "??test-private-value"},
        {"test-private-value": 1},
        {"auth_mode": "passthrough"},
        {"api_key": ""},
    ],
)
async def test_host_check_validation_redacts_input(host_gateway, changes):
    app, client, _, _, captured, _ = host_gateway
    upstream = {
        "protocol": "chat",
        "base_url": app.state.openviking_url,
        "api_key": "test-private-value",
        **changes,
    }
    response = await client.post("/host/upstreams/test", json={"upstream": upstream})
    assert response.status_code == 422
    assert response.json()["reason"] == "invalid_configuration"
    assert "test-private-value" not in response.text and not captured
