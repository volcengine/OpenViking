# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
import base64
import json
from types import SimpleNamespace

from openviking_gateway.host_metrics import HEADER
from openviking_gateway.observe import RequestRecord
from openviking_gateway.proxy import filtered_headers


def record(trusted=True, enabled=True):
    app = SimpleNamespace(
        state=SimpleNamespace(config=SimpleNamespace(trusted_host_headers=trusted))
    )
    request = SimpleNamespace(
        headers={HEADER.lower(): "1" if enabled else "0"},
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
