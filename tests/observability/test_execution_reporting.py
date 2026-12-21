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
    from openviking.models.embedder.volcengine_embedders import _update_embedding_token_usage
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
        _update_embedding_token_usage(
            SimpleNamespace(model_name="m"), SimpleNamespace(usage=None), duration_seconds=0.03
        )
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


@pytest.mark.asyncio
async def test_reuse_ingest_preserves_legacy_and_purpose(tmp_path):
    import json

    from openviking.observability.events import try_publish_event
    from openviking.observability.reporting import runtime
    from openviking.observability.reporting.fact_context import (
        bind_embedding_purpose,
        bind_system_task,
        bind_vlm_purpose,
    )

    path = tmp_path / "metric.jsonl"
    settings = SimpleNamespace(
        enabled=True,
        file_log={"path": str(path), "file_mode": "0600"},
        telemetry={
            "deployment": {"account_id": "cloud", "resource_id": "lib", "region": "cn"},
            "queue_capacity": 256,
            "execution": {
                "enabled": True,
                "path": str(path),
                "reuse_metric_ingest": True,
                "queue_capacity": 256,
            },
        },
    )
    try:
        original = await runtime.start_reporting(settings)
        second = runtime._execution_reporter
        assert second and original.queue is not second.queue
        for i in range(30):
            with bind_vlm_purpose("resource_summary"):
                try_publish_event(
                    "vlm.call",
                    {
                        "event_id": f"summary{i}",
                        "source_type": "compile",
                        "account_id": "space",
                        "user_id": "a",
                        "prompt_tokens": 12,
                        "completion_tokens": 3,
                        "error_code": "filtered",
                    },
                )
            with bind_system_task("workspace_init"), bind_embedding_purpose("resource"):
                try_publish_event(
                    "embedding.call",
                    {"event_id": f"init{i}", "prompt_tokens": 5, "error_code": "OK"},
                )
            try_publish_event(
                "vlm.usage_missing",
                {"event_id": f"unknown{i}", "usage_missing": True, "source_type": "workspace_init"},
            )
    finally:
        await runtime.stop_reporting()
    rows = [json.loads(line) for line in path.read_text().splitlines()]
    old = [r for r in rows if r["schema_version"] == "1.0"]
    new = [r for r in rows if r["schema_version"] == "2.0"]
    assert original.sent == len(old) == 60
    assert second.sent == len(new) == 90
    assert {row["producer_seq"] for row in new} == set(range(1, 91))
    assert len({row["producer_shard"] for row in new}) == 1
    assert all("producer_seq" not in row for row in old)
    assert all(r["usage_purpose"] == "compile" for r in old if r["event_name"] == "vlm_call")
    assert sum(r["call_count"] for r in old) == 60
    assert len({r["event_id"] for r in new}) == 90
    for r in new:
        if r["event_id"].startswith("summary"):
            assert (r["scope_type"], r["actor_type"], r["usage_purpose"], r["purpose_source"]) == (
                "space",
                "user",
                "resource_summary",
                "call_site",
            )
            assert r["execution_status"] == "failed" and r["prompt_tokens"] == 12
        elif r["event_id"].startswith("init"):
            assert (r["scope_type"], r["actor_type"], r["usage_purpose"]) == (
                "library_system",
                "system",
                "resource",
            )
            assert r["cache_status"] == "not_applicable"
        else:
            assert r["scope_type"] == "unknown" and r["usage_status"] == "missing"
            assert r["actor_type"] == "unknown" and r["purpose_source"] != "call_site"


@pytest.mark.parametrize(
    "name,expected",
    [
        ("ep-deploy-260201", False),
        ("latest", False),
        ("test-999999", False),
        ("seed-20250229", False),
        ("seed-20240229", True),
        ("model-260301", True),
    ],
)
def test_actual_model_version(name, expected):
    from openviking.metrics.datasources.model_usage import _execution_fields

    fields = _execution_fields("volcengine", None, name)
    assert (fields.get("model_id") == name) == expected


def test_failed_embedding_and_partial_vlm_keep_distinct_component_states(monkeypatch):
    from openviking.models.embedder.volcengine_embedders import _record_failed_embedding_call

    legacy, facts = [], []
    first = make_subscriber(SimpleNamespace(report=legacy.append), {})
    second = make_subscriber(SimpleNamespace(report=facts.append), {}, execution=True)

    def emit(name, fields):
        event = ObservabilityEvent(event_name=name, payload=fields)
        first(event)
        second(event)

    monkeypatch.setattr(EventMetricDataSource, "_emit", emit)
    monkeypatch.setattr(
        "openviking.models.embedder.volcengine_embedders.extract_metric_error_code",
        lambda exc: "404",
    )
    _record_failed_embedding_call(
        SimpleNamespace(model_name="ep-example"), duration_seconds=0.01, error=RuntimeError()
    )
    assert legacy[0]["prompt_tokens"] == legacy[0]["completion_tokens"] == 0
    assert "input_status" not in legacy[0]
    assert facts[0]["error_code"] == "404" and facts[0]["prompt_tokens"] is None
    assert facts[0]["input_status"] == "missing"
    assert facts[0]["output_status"] == facts[0]["cache_status"] == "not_applicable"
    for value in (0, None, -1):
        emit(
            "vlm.call",
            {
                "prompt_tokens": 9,
                "cached_input_tokens": 0,
                "completion_tokens": value,
                "error_code": "400",
                "source_type": "session_commit",
            },
        )
    assert [e["output_status"] for e in facts[1:]] == ["complete", "missing", "invalid"]
    assert [e["completion_tokens"] for e in facts[1:]] == [0, None, None]
    for event in facts[1:]:
        assert event["input_status"] == event["cache_status"] == "complete"
        assert event["prompt_tokens"] == 9 and event["cached_input_tokens"] == 0
        assert event["execution_status"] == "failed"


@pytest.mark.parametrize("kind", ["Dense", "Sparse", "Hybrid"])
def test_ark_embedding_one_report_per_sdk_response(monkeypatch, kind):
    from unittest.mock import Mock

    from openviking.models.embedder import volcengine_embedders as ark
    from openviking.telemetry.backends.memory import MemoryOperationTelemetry
    from openviking.telemetry.context import bind_telemetry

    legacy, executions = [], []
    first = make_subscriber(SimpleNamespace(report=legacy.append), {})
    second = make_subscriber(SimpleNamespace(report=executions.append), {}, execution=True)

    def emit(name, fields):
        event = ObservabilityEvent(event_name=name, payload=fields)
        first(event)
        second(event)

    monkeypatch.setattr(EventMetricDataSource, "_emit", emit)
    data = SimpleNamespace(embedding=[1.0, 0.0], sparse_embedding=[{"index": 3, "value": 0.5}])
    model = "ark-embedding-260905"
    create = Mock(
        side_effect=[
            SimpleNamespace(model=model, data=data, usage=u)
            for u in (
                {"prompt_tokens": 5, "total_tokens": 5},
                SimpleNamespace(prompt_tokens=7),
                None,
            )
        ]
    )
    client = SimpleNamespace(multimodal_embeddings=SimpleNamespace(create=create))
    monkeypatch.setattr(ark, "_create_sync_ark", lambda kwargs: client)
    # Dense probes the model during construction unless its dimension is known.
    options = {"dimension": 2} if kind != "Sparse" else {}
    embedder = getattr(ark, f"Volcengine{kind}Embedder")(
        model_name="ep-test", api_key="unused", api_base="https://example.test/api/v3", **options
    )
    telemetry = MemoryOperationTelemetry(operation="search.find", enabled=True)
    with bind_telemetry(telemetry):
        for _ in range(3):
            result = embedder.embed("text")
            if kind != "Sparse":
                assert result.dense_vector == [1.0, 0.0]
            if kind != "Dense":
                assert result.sparse_vector == {"3": 0.5}

    assert create.call_count == 3
    assert telemetry.finish().summary["tokens"]["embedding"]["total"] == 12
    assert [(e["event_name"], e["prompt_tokens"]) for e in legacy] == [
        ("embedding_call", 5),
        ("embedding_call", 7),
    ]
    assert [(e["usage_status"], e["prompt_tokens"]) for e in executions] == [
        ("complete", 5),
        ("complete", 7),
        ("missing", None),
    ]
    assert len({e["execution_id"] for e in executions}) == 3
    assert all(e["model_id"] == model and e["channel"] == "endpoint" for e in executions)
