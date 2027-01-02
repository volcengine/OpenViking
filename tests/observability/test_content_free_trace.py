"""Tests for content-free trace mode across OTLP tracer and Langfuse (Issue #7618)."""

from __future__ import annotations

import importlib
import json
from contextlib import contextmanager
from pathlib import Path
from types import SimpleNamespace
from typing import Any
from unittest.mock import AsyncMock

import pytest
from opentelemetry.exporter.otlp.proto.common.trace_encoder import encode_spans
from opentelemetry.sdk.resources import Resource
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import SimpleSpanProcessor, SpanExportResult
from opentelemetry.trace import Link, SpanContext, Status, StatusCode, TraceFlags
from vikingbot.config.schema import LangfuseConfig
from vikingbot.integrations.langfuse import LangfuseClient
from vikingbot.providers.vlm_adapter import VLMProviderAdapter
from vikingbot.utils import tracing as bot_tracing

from openviking.server.config import load_server_config
from openviking.telemetry.span_models import OperationSpanAttributes, RootSpanAttributes
from openviking.telemetry.tracer import (
    ContentFreeSpanExporter,
    LocalJsonlSpanExporter,
    filter_span_attributes_content_free,
    init_tracer_from_server_config,
)
from openviking_cli.utils.config.telemetry_config import TracerConfig


class _RecordingExporter:
    def __init__(self) -> None:
        self.exported: list[Any] = []

    def export(self, spans: Any) -> Any:
        self.exported.extend(spans)
        return SpanExportResult.SUCCESS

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
        "telemetry_id": "tm_abc123",
        "status": "error",
        "errors.stage": "retrieval",
        "errors.error_code": "VECTOR_TIMEOUT",
        "errors.message": "stack trace containing secret corpus",
        "url.path": "/api/v1/resources/private-doc.pdf",
        "url.query": "token=secret-token",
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
        "telemetry_id": "tm_abc123",
        "status": "error",
        "errors.stage": "retrieval",
        "errors.error_code": "VECTOR_TIMEOUT",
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
    assert out.dropped_attributes == 0
    assert out.dropped_events == 0
    assert out.dropped_links == 0
    assert out.status.status_code == "ERROR"
    assert out.status.description == ""
    assert out.attributes == {"operation": "find", "latency_ms": 15}


def test_content_free_real_span_encodes_and_writes_local_jsonl(tmp_path: Path) -> None:
    jsonl_path = tmp_path / "traces.jsonl"
    local_exporter = LocalJsonlSpanExporter(str(jsonl_path))
    recording = _RecordingExporter()
    provider = TracerProvider(resource=Resource.create({"service.name": "openviking-test"}))
    provider.add_span_processor(SimpleSpanProcessor(ContentFreeSpanExporter(local_exporter)))
    provider.add_span_processor(SimpleSpanProcessor(ContentFreeSpanExporter(recording)))

    tracer = provider.get_tracer("openviking.test")
    linked_ctx = SpanContext(
        trace_id=0x1234567890ABCDEF1234567890ABCDEF,
        span_id=0x1234567890ABCDEF,
        is_remote=True,
        trace_flags=TraceFlags(TraceFlags.SAMPLED),
    )
    root_attrs = RootSpanAttributes(
        http_method="POST",
        http_route="/api/v1/search/find",
        request_id="req-99",
        http_status_code=500,
        url_path="/api/v1/search/private-corpus-name",
        url_query="q=secret-query-text",
        account_id="acct-1",
        user_id="user-1",
    )
    op_attrs = OperationSpanAttributes(
        operation="search.find",
        telemetry_id="tm_real_001",
        status="error",
        tokens_total=128,
        vector_scanned=42,
        errors_stage="vector_search",
        errors_error_code="INTERNAL_ERR",
        errors_message="secret database traceback",
    )

    with tracer.start_as_current_span(
        "search.find",
        links=[Link(linked_ctx, {"secret.link": "must-be-dropped"})],
    ) as span:
        span.set_attributes(root_attrs.to_otel_attributes())
        span.set_attributes(op_attrs.to_otel_attributes())
        span.set_attribute("http.request.body", '{"query":"secret body"}')
        span.add_event("exception", {"exception.message": "secret event payload"})
        span.set_status(Status(StatusCode.ERROR, "secret status description"))

    provider.force_flush()
    provider.shutdown()

    # Verify direct OTLP protobuf encoding succeeds on the wrapped real ReadableSpan.
    assert len(recording.exported) == 1
    encoded = encode_spans(recording.exported)
    assert len(encoded.resource_spans) == 1

    # Verify LocalJsonlSpanExporter actually wrote the sanitized OTLP JSON batch.
    lines = [line for line in jsonl_path.read_text(encoding="utf-8").splitlines() if line.strip()]
    assert len(lines) == 1
    raw_line = lines[0]
    assert "secret" not in raw_line
    assert "private-corpus-name" not in raw_line
    assert "must-be-dropped" not in raw_line

    payload = json.loads(raw_line)
    exported_span = payload["resourceSpans"][0]["scopeSpans"][0]["spans"][0]
    assert exported_span["name"] == "search.find"
    assert exported_span.get("events", []) == []
    assert exported_span.get("links", []) == []
    assert exported_span["status"]["code"] == "STATUS_CODE_ERROR"
    assert exported_span["status"].get("message", "") == ""

    attr_map: dict[str, Any] = {}
    for item in exported_span.get("attributes", []):
        val = item["value"]
        if "stringValue" in val:
            attr_map[item["key"]] = val["stringValue"]
        elif "intValue" in val:
            attr_map[item["key"]] = int(val["intValue"])
        elif "doubleValue" in val:
            attr_map[item["key"]] = float(val["doubleValue"])
        elif "boolValue" in val:
            attr_map[item["key"]] = bool(val["boolValue"])

    assert attr_map["http.method"] == "POST"
    assert attr_map["http.route"] == "/api/v1/search/find"
    assert attr_map["http.status_code"] == 500
    assert attr_map["request_id"] == "req-99"
    assert attr_map["account_id"] == "acct-1"
    assert attr_map["user_id"] == "user-1"
    assert attr_map["operation"] == "search.find"
    assert attr_map["telemetry_id"] == "tm_real_001"
    assert attr_map["status"] == "error"
    assert attr_map["tokens.total"] == 128
    assert attr_map["vector.scanned"] == 42
    assert attr_map["errors.stage"] == "vector_search"
    assert attr_map["errors.error_code"] == "INTERNAL_ERR"
    assert "errors.message" not in attr_map
    assert "url.path" not in attr_map
    assert "url.query" not in attr_map
    assert "http.request.body" not in attr_map


def test_config_models_and_server_loader_expose_capture_content(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    assert TracerConfig().capture_content is True
    assert TracerConfig(capture_content=False).capture_content is False
    assert LangfuseConfig().capture_content is True
    assert LangfuseConfig(capture_content=False).capture_content is False

    config_path = tmp_path / "ov.conf"
    config_path.write_text(
        json.dumps(
            {
                "server": {
                    "observability": {
                        "traces": {
                            "enabled": True,
                            "protocol": "local",
                            "local_path": str(tmp_path / "traces.jsonl"),
                            "capture_content": False,
                        }
                    }
                }
            }
        ),
        encoding="utf-8",
    )
    server_cfg = load_server_config(str(config_path))
    assert server_cfg.observability.traces.capture_content is False

    captured_kwargs: dict[str, Any] = {}

    def _fake_init_tracer(**kwargs: Any) -> str:
        captured_kwargs.update(kwargs)
        return "tracer"

    tracer_module = importlib.import_module("openviking.telemetry.tracer")
    monkeypatch.setattr(tracer_module, "init_tracer", _fake_init_tracer)
    assert init_tracer_from_server_config(server_cfg) == "tracer"
    assert captured_kwargs["capture_content"] is False


class _FakeObservation:
    def __init__(self) -> None:
        self.trace_id = "trace-1"
        self.id = "obs-1"
        self.metadata: dict[str, Any] = {}
        self.updates: list[dict[str, Any]] = []
        self.ended = False

    def update(self, **kwargs: Any) -> None:
        self.updates.append(kwargs)

    def end(self) -> None:
        self.ended = True


class _FakeLangfuseSDK:
    def __init__(self) -> None:
        self.obs_calls: list[dict[str, Any]] = []
        self.obs_instances: list[_FakeObservation] = []
        self.span_calls: list[dict[str, Any]] = []
        self.events: list[dict[str, Any]] = []
        self.scores: list[dict[str, Any]] = []

    def start_observation(self, **kwargs: Any) -> _FakeObservation:
        self.obs_calls.append(kwargs)
        obs = _FakeObservation()
        self.obs_instances.append(obs)
        return obs

    @contextmanager
    def start_as_current_observation(self, **kwargs: Any):
        self.obs_calls.append(kwargs)
        obs = _FakeObservation()
        self.obs_instances.append(obs)
        yield obs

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


@pytest.mark.asyncio
async def test_vlm_provider_adapter_content_free_omits_messages_output_and_error_text() -> None:
    client = LangfuseClient(enabled=False, capture_content=False)
    sdk = _FakeLangfuseSDK()
    client.enabled = True
    client._client = sdk

    fake_result = SimpleNamespace(
        content="secret model reply",
        tool_calls=[],
        finish_reason="stop",
        usage={"prompt_tokens": 15, "completion_tokens": 9, "total_tokens": 24},
        reasoning_content=None,
    )
    vlm = SimpleNamespace(
        provider="openai",
        thinking=None,
        get_completion_async=AsyncMock(return_value=fake_result),
    )
    adapter = VLMProviderAdapter(vlm, "gpt-test", langfuse_client=client)

    resp = await adapter.chat(messages=[{"role": "user", "content": "secret user prompt"}])
    assert resp.content == "secret model reply"
    assert len(sdk.obs_calls) == 1
    assert "input" not in sdk.obs_calls[0]
    obs = sdk.obs_instances[0]
    assert obs.ended is True
    assert "output" not in obs.updates[0]
    assert obs.updates[0]["usage_details"] == {"input": 15, "output": 9}
    assert obs.updates[0]["metadata"]["finish_reason"] == "stop"

    # Error path must also omit output and raw exception text while preserving error_type.
    vlm.get_completion_async = AsyncMock(side_effect=RuntimeError("secret backend failure"))
    err_resp = await adapter.chat(messages=[{"role": "user", "content": "secret user prompt 2"}])
    assert err_resp.finish_reason == "error"
    assert len(sdk.obs_calls) == 2
    assert "input" not in sdk.obs_calls[1]
    err_obs = sdk.obs_instances[1]
    assert err_obs.ended is True
    assert "output" not in err_obs.updates[0]
    assert "error" not in err_obs.updates[0]["metadata"]
    assert err_obs.updates[0]["metadata"]["error_type"] == "RuntimeError"


@pytest.mark.asyncio
async def test_trace_decorator_dispatches_content_free_observe_mode(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    calls: list[dict[str, Any]] = []

    def _fake_observe(**observe_kwargs: Any):
        def _wrap(fn):
            async def _inner(*args: Any, **kwargs: Any):
                calls.append(observe_kwargs)
                return await fn(*args, **kwargs)

            return _inner

        return _wrap

    monkeypatch.setattr(bot_tracing, "langfuse_observe", _fake_observe)

    @bot_tracing.trace(name="handle_turn")
    async def _sample_handler(secret_text: str) -> str:
        return f"reply:{secret_text}"

    previous = LangfuseClient._instance
    try:
        LangfuseClient.set_instance(LangfuseClient(enabled=False, capture_content=True))
        assert await _sample_handler("hello") == "reply:hello"
        assert calls[-1] == {"name": "handle_turn"}

        LangfuseClient.set_instance(LangfuseClient(enabled=False, capture_content=False))
        assert await _sample_handler("secret") == "reply:secret"
        assert calls[-1] == {
            "name": "handle_turn",
            "capture_input": False,
            "capture_output": False,
        }
    finally:
        LangfuseClient._instance = previous
