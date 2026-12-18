# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
from types import SimpleNamespace

import pytest

from openviking.metrics.datasources import EmbeddingEventDataSource, VLMEventDataSource
from openviking.metrics.datasources.base import EventMetricDataSource
from openviking.observability.events import ObservabilityEvent
from openviking.observability.reporting.runtime import make_subscriber


@pytest.mark.parametrize(
    ("cached", "state"), [(0, "complete"), (8, "complete"), (None, "missing"), (11, "invalid")]
)
def test_provider_usage_survives_export(monkeypatch, cached, state):
    events = []
    subscriber = make_subscriber(SimpleNamespace(report=events.append), {})

    def emit(name, values):
        event = ObservabilityEvent(event_name=name, payload={**values, "event_id": "stable"})
        subscriber(event)
        subscriber(event)

    monkeypatch.setattr(EventMetricDataSource, "_emit", emit)
    VLMEventDataSource.record_call(
        provider="volcengine",
        model_name="ep-configured",
        response_model="model-260915",
        api_base="https://private.example/api/plan/v3?secret=hidden",
        source_type="session_commit",
        duration_seconds=0.2,
        prompt_tokens=10,
        completion_tokens=3,
        cached_input_tokens=cached,
        error_code="filtered",
    )
    fact = events[0]
    assert events[1]["execution_id"] == fact["execution_id"] == "stable"
    assert fact["scene"] == "knowledge_memory" and fact["usage_purpose"] == "memory_extract"
    assert fact["model_id"] == "model-260915" and fact["model_name"] == "ep-configured"
    assert fact["usage_status"] == "complete" and fact["cache_status"] == state
    assert fact["channel"] == "agent_plan" and "hidden" not in str(fact)
    if state == "complete":
        assert fact["cached_input_tokens"] == cached
    else:
        assert "cached_input_tokens" not in fact


def test_embedding_channel_and_missing_version(monkeypatch):
    events = []
    subscriber = make_subscriber(SimpleNamespace(report=events.append), {})

    def emit(name, values):
        subscriber(ObservabilityEvent(event_name=name, payload=values))

    monkeypatch.setattr(EventMetricDataSource, "_emit", emit)
    EmbeddingEventDataSource.record_call(
        provider="volcengine",
        model_name="ep-test",
        response_model="ep-test",
        api_base="https://example.test/api/coding/v3/",
        duration_seconds=0.1,
        prompt_tokens=0,
        completion_tokens=None,
        source_type="semantic_search",
    )
    fact = events[0]
    assert fact["scene"] == "embedding" and fact["usage_status"] == "complete"
    assert fact["channel"] == "coding_plan" and fact["usage_purpose"] == "search_query"
    assert "model_id" not in fact and "cache_status" not in fact


def test_chat_adapter_distinguishes_missing_usage_and_zero_cache(monkeypatch):
    from openviking.models.vlm.backends.volcengine_vlm import VolcEngineVLM

    facts = []
    subscriber = make_subscriber(SimpleNamespace(report=facts.append), {})

    def emit(name, fields):
        subscriber(ObservabilityEvent(event_name=name, payload=fields))

    monkeypatch.setattr(EventMetricDataSource, "_emit", emit)
    vlm = VolcEngineVLM(
        {"api_key": "unused", "api_base": "https://example.test/api/v3", "model": "ep-deployment"}
    )
    usage = SimpleNamespace(
        prompt_tokens=14,
        completion_tokens=2,
        prompt_tokens_details=SimpleNamespace(cached_tokens=0),
    )
    for value in (usage, None):
        vlm._handle_chat_completion(
            SimpleNamespace(usage=value, model="model-260915", choices=[]), 0.02
        )
    assert len(facts) == 2
    assert facts[0]["cached_input_tokens"] == 0
    assert facts[0]["model_id"] == "model-260915" and facts[0]["channel"] == "endpoint"
    assert facts[1]["usage_status"] == "missing" and "cached_input_tokens" not in facts[1]
    assert facts[0]["execution_id"] != facts[1]["execution_id"]
