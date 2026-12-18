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
    subscriber = make_subscriber(SimpleNamespace(report=events.append), {}, execution=True)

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
    subscriber = make_subscriber(SimpleNamespace(report=events.append), {}, execution=True)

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
    assert "model_id" not in fact and fact["cache_status"] == "not_applicable"


def test_chat_adapter_distinguishes_missing_usage_and_zero_cache(monkeypatch):
    from openviking.models.vlm.backends.volcengine_vlm import VolcEngineVLM

    facts = []
    subscriber = make_subscriber(SimpleNamespace(report=facts.append), {}, execution=True)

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


def test_parallel_reporting_preserves_legacy(monkeypatch):
    from openviking.models.embedder.volcengine_embedders import _record_embedding_usage
    from openviking.models.vlm.backends.volcengine_vlm import VolcEngineVLM

    def replay(enabled):
        native, executions = [], []
        first = make_subscriber(SimpleNamespace(report=native.append), {})
        second = make_subscriber(SimpleNamespace(report=executions.append), {}, execution=True)

        def emit(name, fields):
            event = ObservabilityEvent(event_name=name, payload=fields)
            first(event)
            if enabled:
                second(event)

        monkeypatch.setattr(EventMetricDataSource, "_emit", emit)
        vlm = VolcEngineVLM({"api_key": "unused", "model": "ep-test"})
        for usage in (SimpleNamespace(prompt_tokens=5, completion_tokens=3), None):
            vlm._handle_chat_completion(SimpleNamespace(usage=usage, choices=[]), 0.02)
        _record_embedding_usage(SimpleNamespace(model_name="m"), SimpleNamespace(usage=None), 0.03)
        EmbeddingEventDataSource.record_call(
            provider="volcengine",
            model_name="m",
            prompt_tokens=7,
            completion_tokens=0,
            duration_seconds=0.03,
        )
        return [
            {k: v for k, v in e.items() if k not in {"event_id", "timestamp"}} for e in native
        ], executions

    before, _ = replay(False)
    after, executions = replay(True)
    assert before == after
    assert [(e["event_name"], e["prompt_tokens"], e["call_count"]) for e in after] == [
        ("vlm_call", 5, 1),
        ("embedding_call", 7, 1),
    ]
    assert all("execution_id" not in e for e in after)
    assert [e["usage_status"] for e in executions] == ["complete", "missing", "missing", "complete"]
    assert all(e["event_name"] == "model_execution_usage" for e in executions)


@pytest.mark.asyncio
@pytest.mark.parametrize("legacy_enabled, shared", [(True, False), (False, False), (True, True)])
async def test_execution_writer_is_separate(tmp_path, legacy_enabled, shared):
    import json

    from openviking.observability.events import try_publish_event
    from openviking.observability.reporting import runtime

    old = tmp_path / "legacy.jsonl"
    new = old if shared else tmp_path / "executions.jsonl"
    settings = SimpleNamespace(
        enabled=legacy_enabled,
        file_log={"path": str(old)},
        telemetry={
            "queue_capacity": 12,
            "execution": {"enabled": True, "path": str(new), "queue_capacity": 4},
        },
    )
    try:
        legacy = await runtime.start_reporting(settings)
        assert bool(legacy) == legacy_enabled
        if shared:
            assert runtime._execution_reporter is None
        else:
            assert runtime._execution_reporter.queue.maxsize == 4
            if legacy:
                assert (
                    legacy.queue.maxsize == 12
                    and legacy.queue is not runtime._execution_reporter.queue
                )
        try_publish_event("vlm.call", {"prompt_tokens": 5, "completion_tokens": 2, "event_id": "a"})
        try_publish_event("vlm.usage_missing", {"usage_missing": True, "event_id": "b"})
        try_publish_event("file_mutation", {"operation": "delete"})
    finally:
        await runtime.stop_reporting()
    if legacy_enabled:
        rows = [json.loads(row) for row in old.read_text().splitlines()]
        assert [r["event_name"] for r in rows] == ["vlm_call", "file_mutation"]
        assert sum(r.get("call_count", 0) for r in rows) == 1
    else:
        assert not old.exists()
    if not shared:
        facts = [json.loads(row) for row in new.read_text().splitlines()]
        assert [(r["execution_id"], r["usage_status"]) for r in facts] == [
            ("a", "complete"),
            ("b", "missing"),
        ]


def test_attempt_retry_replay_and_alias(monkeypatch):
    from openviking.metrics.datasources.model_usage import model_attempt

    facts, legacy = [], []
    current = make_subscriber(SimpleNamespace(report=facts.append), {}, execution=True)
    old = make_subscriber(SimpleNamespace(report=legacy.append), {})

    def emit(name, fields):
        event = ObservabilityEvent(event_name=name, payload=fields)
        old(event)
        current(event)

    def report():
        VLMEventDataSource.record_call(
            provider="volcengine",
            model_name="ep-x",
            response_model="latest",
            duration_seconds=0.1,
            prompt_tokens=5,
            completion_tokens=2,
            source_type="compile",
        )

    monkeypatch.setattr(EventMetricDataSource, "_emit", emit)
    with model_attempt():
        report()
        with model_attempt():
            report()
        report()
    report()
    assert facts[0]["execution_id"] == facts[2]["execution_id"] != facts[1]["execution_id"]
    assert facts[0]["execution_id_source"] == "attempt"
    assert facts[3]["execution_id_source"] == "event"
    assert all("model_id" not in fact for fact in facts)
    assert all(fact["usage_purpose"] == "compile_subcall" for fact in facts)
    assert all(e["usage_purpose"] == "compile" and "attempt_id" not in e for e in legacy)
