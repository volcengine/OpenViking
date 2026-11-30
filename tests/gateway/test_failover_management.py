"""The opt-in switch survives persistence and imported source refreshes."""

import pytest

from openviking_gateway.config import GatewayConfig
from openviking_gateway.models import Upstream


def test_old_configuration_defaults_to_no_failover():
    settings = {"name": "old", "protocol": "chat", "base_url": "https://model.example/v1"}
    assert Upstream.model_validate(settings).failover is False
    config = GatewayConfig(
        default_upstreams={"old": settings, "new": {**settings, "failover": True}}
    )
    assert config.default_upstreams["old"].failover is False
    assert config.default_upstreams["new"].failover is True


@pytest.mark.parametrize("enabled", [False, True])
async def test_management_round_trip_persists_failover(running_gateway, enabled):
    app, client, admin, _, _, _ = running_gateway
    original = (await client.get("/admin/upstreams/chat", headers=admin)).json()
    assert original["failover"] is False
    response = await client.put(
        "/admin/upstreams/chat",
        headers=admin,
        json={
            "name": "chat",
            "protocol": "chat",
            "base_url": original["base_url"],
            "failover": enabled,
        },
    )
    assert response.status_code == 200, response.text
    assert response.json()["failover"] is enabled
    saved = (await client.get("/admin/upstreams/chat", headers=admin)).json()
    assert saved["failover"] is enabled
    stored = await app.state.management.get("tenant", "upstreams", "chat")
    assert stored["failover"] is enabled
    assert stored["api_key"] == "model-secret"


@pytest.mark.parametrize("enabled", [False, True])
async def test_vlm_reimport_preserves_failover_setting(running_gateway, enabled):
    app, client, _, _, _, _ = running_gateway
    candidate = {
        "id": "vlm-failover",
        "name": "main",
        "protocol": "chat",
        "base_url": "https://model.example/v1",
        "api_key": "first",
    }

    async def source(account):
        return {"upstreams": [candidate], "skipped": []}

    app.state.vlm_source = source
    root = {"X-API-Key": "root"}
    response = await client.post("/admin/upstreams/import-vlm", headers=root)
    assert response.status_code == 200, response.text
    previous = await app.state.management.get("tenant", "upstreams", "vlm-failover")
    assert previous["failover"] is False
    await app.state.management.save(
        "tenant", "upstreams", "vlm-failover", {**previous, "failover": enabled}
    )
    candidate.update(api_key="second", base_url="https://model.example/v2")
    response = await client.post("/admin/upstreams/import-vlm", headers=root)
    assert response.status_code == 200, response.text
    saved = await app.state.management.get("tenant", "upstreams", "vlm-failover")
    assert saved["failover"] is enabled
    assert saved["api_key"] == "second" and saved["base_url"] == "https://model.example/v2"
