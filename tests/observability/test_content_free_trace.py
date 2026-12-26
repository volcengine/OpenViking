"""Tests for content-free trace mode across OTLP tracer and Langfuse (Issue #7618)."""

from __future__ import annotations

from contextlib import contextmanager
from types import SimpleNamespace
from typing import Any

from vikingbot.integrations.langfuse import LangfuseClient

from openviking.telemetry.tracer import (
    ContentFreeSpanExporter,
    filter_span_attributes_content_free,
)


class _RecordingExporter:
    def __init__(self) -> None:
        self.exported: list[Any] = []

    def export(self, spans: Any) -> str:
        self.exported.extend(spans)
        return "SUCCESS"

    def shutdown(self) -> None:
        pass

    def force_flush(self, timeout_millis: int = 30000) -> bool:
        return True


def test_filter_span_attributes_keeps_only_allowlisted_ids_and_numbers() -> None:
    raw = {
        "http.method": "POST",
        "http.route": "/api/v1/search?q=secret-corpus-query",
        "http.status_code": 200,
        "duration_ms": 42.5,
        "retry": True,
        "request_id": "req-123",
        "account_id": "acct-9",
        "user_id": "u-7",
        "prompt": "sensitive system prompt",
        "error.message": "stack trace containing secret",
        "db.statement": "SELECT * FROM private_table",
    }
    filtered = filter_span_attributes_content_free(raw)
    assert filtered == {
        "http.method": "POST",
        "http.route": "/api/v1/search",
        "http.status_code": 200,
        "duration_ms": 42.5,
        "retry": True,
        "request_id": "req-123",
        "account_id": "acct-9",
        "user_id": "u-7",
    }


def test_content_free_exporter_strips_events_and_status_description() -> None:
    inner = _RecordingExporter()
    wrapper = ContentFreeSpanExporter(inner)
    fake_span = SimpleNamespace(
        name="search.find",
        context="ctx",
        parent=None,
        kind="SERVER",
        start_time=100,
        end_time=250,
        resource="res",
        instrumentation_scope="scope",
        attributes={
            "operation": "find",
            "latency_ms": 15,
            "query": "top secret user query",
        },
        events=[{"name": "exception", "attributes": {"message": "secret detail"}}],
        links=[{"id": "link-1"}],
        status=SimpleNamespace(status_code="ERROR", description="leaked exception message"),
    )
    wrapper.export([fake_span])

    assert len(inner.exported) == 1
    out = inner.exported[0]
    assert out.name == "search.find"
    assert out.start_time == 100
    assert out.end_time == 250
    assert out.events == ()
    assert out.links == ()
    assert out.status.status_code == "ERROR"
    assert out.status.description == ""
    assert out.attributes == {"operation": "find", "latency_ms": 15}


class _FakeObservation:
    def __init__(self) -> None:
        self.trace_id = "trace-1"
        self.id = "obs-1"
        self.metadata: dict[str, Any] = {}
        self.updates: list[dict[str, Any]] = []

    def update(self, **kwargs: Any) -> None:
        self.updates.append(kwargs)


class _FakeLangfuseSDK:
    def __init__(self) -> None:
        self.obs_calls: list[dict[str, Any]] = []
        self.span_calls: list[dict[str, Any]] = []
        self.events: list[dict[str, Any]] = []
        self.scores: list[dict[str, Any]] = []

    @contextmanager
    def start_as_current_observation(self, **kwargs: Any):
        self.obs_calls.append(kwargs)
        yield _FakeObservation()

    @contextmanager
    def start_as_current_span(self, **kwargs: Any):
        self.span_calls.append(kwargs)
        yield _FakeObservation()

    def create_event(self, **kwargs: Any) -> None:
        self.events.append(kwargs)

    def create_score(self, **kwargs: Any) -> None:
        self.scores.append(kwargs)

    def flush(self) -> None:
        pass


def test_langfuse_content_free_omits_input_output_and_payload_metadata() -> None:
    client = LangfuseClient(enabled=False, capture_content=False)
    sdk = _FakeLangfuseSDK()
    client.enabled = True
    client._client = sdk

    with client.generation(
        name="chat",
        model="deepseek-reasoner",
        prompt=[{"role": "user", "content": "secret prompt"}],
        metadata={"stage": "turn"},
    ) as gen:
        client.update_generation(
            gen,
            output="secret assistant response",
            usage={"prompt_tokens": 12, "completion_tokens": 8, "total_tokens": 20},
        )
        client.register_generation("resp-1", gen, metadata={"stage": "turn"})

    assert "input" not in sdk.obs_calls[0]
    assert sdk.obs_calls[0]["model"] == "deepseek-reasoner"
    assert "output" not in gen.updates[0]
    assert gen.updates[0]["usage_details"] == {"input": 12, "output": 8, "total": 20}

    with client.tool_call(name="search", input={"q": "secret query"}) as sp:
        client.end_tool_call(sp, output="secret corpus hit", success=True)

    assert "input" not in sdk.span_calls[0]
    assert "output" not in sp.updates[0]
    assert sp.updates[0]["metadata"]["success"] is True

    client.update_response_outcome("resp-1", "positive", outcome_payload={"raw": "secret"})
    assert "response_outcome_evaluated" not in sdk.events[0]["metadata"]
    assert "metadata" not in sdk.scores[0]
    assert sdk.scores[0]["value"] == "positive"
