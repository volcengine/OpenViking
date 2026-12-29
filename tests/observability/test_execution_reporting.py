# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
from types import SimpleNamespace

import pytest

from openviking.models.embedder import volcengine_embedders as ark
from openviking.models.vlm.backends.volcengine_vlm import VolcEngineVLM
from openviking.observability import events
from openviking.observability.reporting import runtime


@pytest.fixture
def rows(monkeypatch):
    rows = []
    bus = events.ObservabilityEventBus()
    monkeypatch.setattr(events, "_GLOBAL_EVENT_BUS", bus)
    bus.register("dashboard", runtime.make_subscriber(SimpleNamespace(report=rows.append), {}))
    return rows


def test_one_record_per_call_and_no_invented_legacy_calls(monkeypatch, rows):
    vlm = VolcEngineVLM({"api_key": "unused", "model": "ep-test", "cost_bearer": "customer"})
    for cached in (0, None):
        usage = SimpleNamespace(
            prompt_tokens=7,
            completion_tokens=3,
            prompt_tokens_details=SimpleNamespace(cached_tokens=cached),
        )
        vlm._handle_chat_completion(SimpleNamespace(usage=usage, model="model-261201"), 0.1)
    vlm._handle_chat_completion(SimpleNamespace(usage=None), 0.1)
    monkeypatch.setattr(ark, "_create_sync_ark", lambda _: None)
    embedder = ark.VolcengineDenseEmbedder("ep-test", api_key="unused", dimension=2)
    embedder.cost_bearer = "ov"
    ark._update_embedding_token_usage(
        embedder,
        SimpleNamespace(usage={"prompt_tokens": 5}, model="embed-261201"),
        duration_seconds=0.1,
    )
    ark._update_embedding_token_usage(
        embedder, SimpleNamespace(usage=None, model="embed-261201"), duration_seconds=0.1
    )
    assert [r["event_name"] for r in rows] == [
        "vlm_call",
        "vlm_call",
        "model_execution_usage",
        "embedding_call",
        "model_execution_usage",
    ]
    assert rows[0]["model_id"] == "model-261201" and rows[0]["cached_input_tokens"] == 0
    assert rows[1]["cache_status"] == "missing" and "cached_input_tokens" not in rows[1]
    for row, payer in ((rows[2], "customer"), (rows[4], "ov")):
        assert "call_count" not in row and row["input_status"] == "missing"
        assert row["cost_bearer"] == payer and row["model_name"] == "ep-test"
        assert row["duration_ms"] == 100
    assert "model_id" not in rows[2] and rows[4]["model_id"] == "embed-261201"
    assert rows[3]["model_id"] == "embed-261201" and rows[3]["channel"] == "endpoint"
    assert len({r["execution_id"] for r in rows}) == len(rows)
    assert sum(r.get("call_count", 0) for r in rows) == 3


def test_broken_enrichment_preserves_legacy_event(monkeypatch):
    rows = []

    def broken(*_):
        raise RuntimeError("observation failed")

    monkeypatch.setattr(runtime, "_model_measurement", broken)
    publish = runtime.make_subscriber(SimpleNamespace(report=rows.append), {})
    publish(events.ObservabilityEvent(event_name="vlm.call", payload={"prompt_tokens": 7}))
    assert len(rows) == 1 and rows[0]["prompt_tokens"] == 7 and rows[0]["call_count"] == 1


def test_ark_channels_preserve_missing_usage_on_failure(monkeypatch, rows):
    monkeypatch.setattr(ark, "_create_sync_ark", lambda _: None)
    for cls in (ark.VolcengineSparseEmbedder, ark.VolcengineHybridEmbedder):
        embedder = cls("ep-test", api_key="unused")
        ark._update_embedding_token_usage(
            embedder, SimpleNamespace(usage={"prompt_tokens": 0}), duration_seconds=0.1
        )
        ark._record_failed_embedding_call(embedder, duration_seconds=0.1, error=TimeoutError())
        success, failure = rows[-2:]
        assert success["channel"] == failure["channel"] == "endpoint"
        assert success["input_status"] == "complete" and failure["input_status"] == "missing"
        assert failure["prompt_tokens"] == 0 and failure["call_count"] == 1
    vlm = VolcEngineVLM({"api_key": "unused", "api_base": "https://example.org/api/plan/v3"})
    vlm.record_failed_call(duration_seconds=0.1, error=TimeoutError())
    assert rows[-1]["channel"] == "agent_plan" and rows[-1]["input_status"] == "missing"
