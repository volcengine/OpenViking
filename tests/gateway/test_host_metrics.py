# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
import base64
import json
from types import SimpleNamespace

from openviking_gateway.host_metrics import HEADER, Observation, facts


def test_budget_skip_is_distinct_from_an_empty_recall():
    for reason, expected in (("budget", "skipped"), ("empty", "empty")):
        record = SimpleNamespace(metrics={"recall_reason": reason, "recall_count": 0})
        assert facts(record, Observation(None, None))["recall_outcome"] == expected


async def test_request_observation_preserves_gateway_outcome(tmp_path, gateway_backend, capsys):
    from conftest import serve_gateway

    config = {"trusted_host_headers": True, "request_log_sink": "stdout"}
    async with serve_gateway(tmp_path, gateway_backend, config) as gateway:
        app, client, _, issued, captured, _ = gateway
        reported = []
        app.state.report_observation = reported.append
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
                    "X-OpenViking-Resource-Id": "store",
                    "X-OpenViking-Metric-Account": "lab",
                },
                json={
                    "model": "error",
                    "messages": [{"role": "user", "content": "private prompt"}],
                },
            )
            assert response.status_code == status and len(captured) == before + int(valid)
            facts = json.loads(base64.urlsafe_b64decode(response.headers[HEADER]))
            assert facts["metric_attempt"] == attempt and facts["forwarded"] is valid
            assert facts.get("upstream_status") == (status if valid else None)
            records = [json.loads(line) for line in capsys.readouterr().out.splitlines()]
            assert all("dashboard_event" not in row for row in records)
            if not valid:
                assert not reported
                continue
            (logged,) = reported
            assert logged["metric_attempt"] == attempt
            assert logged["forwarded"] is valid
            assert logged.get("main_send_us") == facts.get("main_send_us")
            assert "private prompt" not in json.dumps(logged)
            assert not {"session", "credential_id", "upstream_calls"}.intersection(logged)


async def test_host_routed_request_preserves_forwarding_metrics(host_gateway):
    _, client, *_ = host_gateway
    response = await client.post(
        "/v1/chat/completions",
        headers={"Authorization": "Bearer user-key", HEADER: "1"},
        json={"model": "model", "messages": [{"role": "user", "content": "Hello"}]},
    )
    assert response.status_code == 200, response.text
    assert response.headers["x-openviking-upstream-id"] == "chat"
    facts = json.loads(base64.urlsafe_b64decode(response.headers[HEADER]))
    assert facts["forwarded"] is True and facts["main_send_us"] > 0
