# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Exercise provider boundaries via the real event bus, without network access."""

import asyncio
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest

from openviking.metrics.datasources import model_usage
from openviking.models.embedder import volcengine_embedders as ark
from openviking.models.model_error import ModelError
from openviking.models.vlm.backends.volcengine_vlm import VolcEngineVLM
from openviking.observability import events
from openviking.observability.context import (
    bind_root_observability_context,
    reset_root_observability_context,
)
from openviking.observability.reporting import fact_context, runtime
from openviking.observability.reporting.facts import bind_embedding_purpose
from openviking.telemetry.span_models import RootSpanAttributes


@pytest.fixture
def reports(monkeypatch):
    bus = events.ObservabilityEventBus()
    monkeypatch.setattr(events, "_GLOBAL_EVENT_BUS", bus)
    config = {"telemetry": {"deployment": {"account_id": "tenant", "resource_id": "lib"}}}
    old, new = [], []

    def report(row):
        (new if row["event_name"] == "model_execution_usage" else old).append(row)

    writer = SimpleNamespace(report=report)
    monkeypatch.setattr(runtime, "_reporter", writer)
    bus.register("reporting", runtime.make_subscriber(writer, config))
    return old, new


def _embedder(monkeypatch, create, kind="Dense", api_base=None):
    client = SimpleNamespace(multimodal_embeddings=SimpleNamespace(create=create))
    monkeypatch.setattr(ark, "_create_sync_ark", lambda kwargs: client)
    options = {} if kind == "Sparse" else {"dimension": 2}
    embedder = getattr(ark, f"Volcengine{kind}Embedder")(
        model_name="ep-test", api_key="unused", api_base=api_base, **options
    )
    monkeypatch.setattr(embedder, "_get_async_client", lambda: client)
    embedder._account_id = "bound"
    embedder.cost_bearer = "customer"
    return embedder


def _response(usage):
    return SimpleNamespace(
        model="embed-260915",
        data=SimpleNamespace(embedding=[1.0, 0.0], sparse_embedding=[{"index": 3, "value": 0.5}]),
        usage=usage,
    )


@pytest.mark.parametrize("kind", ["Dense", "Sparse", "Hybrid"])
@pytest.mark.parametrize("space", ["bound", "other", None])
def test_embedding_attribution_survives_missing_usage_and_provider_failure(
    monkeypatch, reports, kind, space
):
    old, new = reports
    token = bind_root_observability_context(
        RootSpanAttributes("POST", "/", "request", account_id=space, user_id="member")
    )
    try:
        create = Mock(
            side_effect=[_response({"prompt_tokens": 5}), _response(None), RuntimeError()]
        )
        embedder = _embedder(monkeypatch, create, kind)
        with bind_embedding_purpose("resource"):
            embedder.embed("text")
            embedder.embed("text")
            with pytest.raises(RuntimeError):
                embedder.embed("text")
    finally:
        reset_root_observability_context(token)

    assert create.call_count == 3
    assert [(r["ov_account_id"], r["prompt_tokens"]) for r in old] == [("bound", 5), (space, 0)]
    assert [r["execution_status"] for r in new] == ["success", "success", "failed"]
    assert [r["prompt_tokens"] for r in new] == [5, None, None]
    for row in new:
        assert row["ov_account_id"] == "bound" and row["scope_type"] == "space"
        assert row["ov_user_id"] == ("member" if space == "bound" else None)
        assert row["channel"] == "endpoint" and row["cost_bearer"] == "customer"
        assert row["usage_purpose"] == "resource"
    assert "execution_purpose" not in fact_context.execution_context("embedding.call")


@pytest.mark.parametrize("async_call", [False, True])
async def test_embedding_measurement_failures_never_retry_valid_vectors(
    monkeypatch, reports, async_call
):
    old, new = reports
    create = (AsyncMock if async_call else Mock)(
        side_effect=[_response({"prompt_tokens": n}) for n in [5, "bad", 7]]
    )
    embedder = _embedder(monkeypatch, create, api_base="https://example.test/api/plan/v3")
    broken = Mock(side_effect=RuntimeError("metering unavailable"))
    monkeypatch.setattr(
        ark, "get_current_telemetry", lambda: SimpleNamespace(add_token_usage_by_source=broken)
    )
    for index in range(3):
        if index == 2:
            monkeypatch.setattr(embedder, "_update_telemetry_token_usage", broken)
        result = await embedder.embed_async("text") if async_call else embedder.embed("text")
        assert result.dense_vector == [1.0, 0.0]
    assert create.call_count == 3
    assert [r["prompt_tokens"] for r in old] == [5]
    assert [r["prompt_tokens"] for r in new] == [5, None]
    assert all(r["channel"] == "agent_plan" for r in new)


def test_chat_filter_retains_model_and_metering_cannot_mask_model_error(monkeypatch, reports):
    old, new = reports
    vlm = VolcEngineVLM({"api_key": "unused", "model": "ep-test"})
    response = SimpleNamespace(
        model="model-260915", usage=None, choices=[SimpleNamespace(finish_reason="content_filter")]
    )
    with pytest.raises(ModelError, match="content_filter"):
        vlm._handle_chat_completion(response, 0.01)
    assert len(old) == len(new) == 1
    assert "model_id" not in old[0]
    assert new[0]["model_id"] == "model-260915" and new[0]["execution_status"] == "failed"
    assert new[0]["prompt_tokens"] is None
    monkeypatch.setattr(vlm, "_record_chat_usage", Mock(side_effect=RuntimeError("meter failed")))
    with pytest.raises(ModelError, match="content_filter"):
        vlm._handle_chat_completion(response, 0.01)
    response.choices[0].finish_reason = "stop"
    monkeypatch.setattr(vlm, "_create_chat_completion", Mock(return_value=response))
    assert vlm._run_chat_attempt(None) is response


@pytest.mark.parametrize("kind", ["embedding", "vlm"])
async def test_started_sdk_cancel_reports_unknown_without_legacy_call(monkeypatch, reports, kind):
    old, new = reports
    entered = asyncio.Event()

    async def create(*args, **kwargs):
        entered.set()
        await asyncio.Future()

    if kind == "embedding":
        embedder = _embedder(monkeypatch, create)

        def run():
            return embedder.embed_async("test")
    else:
        vlm = VolcEngineVLM({"api_key": "unused", "model": "ep-test"})
        monkeypatch.setattr(vlm, "_create_chat_completion", create)

        def run():
            return vlm._run_chat_attempt_async(None)

    task = asyncio.create_task(run())
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task
    assert not new
    task = asyncio.create_task(run())
    await asyncio.wait_for(entered.wait(), timeout=2)
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task
    assert not old
    assert len(new) == 1
    assert new[0]["execution_status"] == "unknown" and new[0]["usage_status"] == "missing"
    assert new[0]["execution_id_source"] == "attempt"
    assert new[0]["prompt_tokens"] is None


def test_legacy_embedding_context_alias_and_memory_fallback():
    assert fact_context.bind_embedding_purpose is bind_embedding_purpose
    with fact_context.bind_memory_type("event", task_id="task"):
        assert fact_context.execution_context("embedding.call")["execution_purpose"] == "memory"
        with bind_embedding_purpose("search_query"):
            assert (
                fact_context.execution_context("embedding.call")["execution_purpose"]
                == "search_query"
            )
    assert "execution_purpose" not in fact_context.execution_context("embedding.call")


def test_observer_setup_failure_does_not_block_or_retry_model(monkeypatch, reports):
    old, new = reports
    vlm = VolcEngineVLM({"api_key": "unused", "model": "ep-test"})
    monkeypatch.setattr(model_usage, "uuid4", Mock(side_effect=RuntimeError("no random id")))
    error = RuntimeError("actual model error")
    invoke = Mock(side_effect=error)
    monkeypatch.setattr(vlm, "_create_chat_completion", invoke)
    with pytest.raises(RuntimeError) as caught:
        vlm._run_chat_attempt(None)
    assert caught.value is error and invoke.call_count == 1
    assert len(old) == len(new) == 1
    assert old[0]["error_code"] == new[0]["error_code"] == "unknown"
    assert new[0]["execution_status"] == "failed" and new[0]["execution_id_source"] == "event"


@pytest.mark.parametrize("field", ["embedding.async.wait_ms", "embedding.async.duration_ms"])
async def test_observer_cannot_leak_embedding_permit_or_replace_provider_error(monkeypatch, field):
    from openviking.models.embedder import base

    def broken_set(name, value):
        if name == field:
            raise RuntimeError("telemetry write failed")

    monkeypatch.setattr(base, "get_current_telemetry", lambda: SimpleNamespace(set=broken_set))
    sdk = AsyncMock(side_effect=[_response({"prompt_tokens": 4}), RuntimeError("provider error")])
    embedder = _embedder(monkeypatch, sdk)
    permit = embedder._account_semaphore = asyncio.Semaphore(1)
    assert (await embedder.embed_async("hello")).dense_vector == [1.0, 0.0]
    assert not permit.locked()
    with pytest.raises(RuntimeError, match="provider error"):
        await embedder.embed_async("hello")
    assert not permit.locked()
    assert sdk.await_count == 2 and embedder._active_call_started_at is None


@pytest.mark.parametrize("broken", ["dimensions", "context", "writer"])
def test_execution_failures_never_hide_legacy_usage(monkeypatch, reports, broken):
    old, new = reports
    failure = Mock(side_effect=RuntimeError("v2 failure"))
    if broken == "dimensions":
        monkeypatch.setattr(model_usage, "_execution_fields", failure)
    elif broken == "context":
        monkeypatch.setattr(fact_context, "execution_context", failure)
    else:
        report = runtime._reporter.report

        def reject_execution(row):
            if row["event_name"] == "model_execution_usage":
                failure()
            return report(row)

        monkeypatch.setattr(runtime._reporter, "report", reject_execution)
    create = Mock(return_value=_response({"prompt_tokens": 7}))
    embedder = _embedder(monkeypatch, create)
    assert embedder.embed("text").dense_vector == [1.0, 0.0]
    assert create.call_count == failure.call_count == 1
    assert [(e["event_name"], e["prompt_tokens"]) for e in old] == [("embedding_call", 7)]
    assert not new
    assert "execution_context_failed" not in old[0]


def test_unreadable_model_metadata_preserves_legacy_usage_and_actual_result(monkeypatch, reports):
    class Response(SimpleNamespace):
        @property
        def model(self):
            raise ValueError("model unavailable")

    old, new = reports
    vlm = VolcEngineVLM({"api_key": "unused", "model": "ep-test"})
    chat = Response(usage=SimpleNamespace(prompt_tokens=5, completion_tokens=3), choices=[])
    create = Mock(return_value=chat)
    monkeypatch.setattr(vlm, "_create_chat_completion", create)
    assert vlm._run_chat_attempt(None) is chat
    embed = Mock(return_value=Response(data=_response(None).data, usage={"prompt_tokens": 7}))
    assert _embedder(monkeypatch, embed).embed("text").dense_vector == [1.0, 0.0]
    assert create.call_count == embed.call_count == 1
    assert [(e["prompt_tokens"], e["completion_tokens"]) for e in old] == [(5, 3), (7, 0)]
    assert [row["prompt_tokens"] for row in new] == [5, 7]
    assert all(row["model_id_status"] == "missing" for row in new)


@pytest.mark.parametrize("provider", ["volcengine", "openai"])
def test_embedding_input_validated_independently_without_legacy_drift(
    monkeypatch, reports, provider
):
    from openviking.models.embedder import openai_embedders

    old, new = reports
    samples = [{"prompt_tokens": 5, "total_tokens": "bad"}, {"total_tokens": 5}]
    samples.extend({"prompt_tokens": n} for n in ("bad", True, 3.9, 0))
    if provider == "volcengine":
        create = Mock(side_effect=list(map(_response, samples)))
        embedder = _embedder(monkeypatch, create)
    else:
        create = Mock(
            side_effect=[SimpleNamespace(data=[_response(None).data], usage=u) for u in samples]
        )
        client = SimpleNamespace(embeddings=SimpleNamespace(create=create))
        monkeypatch.setattr(openai_embedders.openai, "OpenAI", lambda **kwargs: client)
        embedder = openai_embedders.OpenAIDenseEmbedder(api_key="unused", dimension=2)
    for _ in samples:
        assert embedder.embed("text").dense_vector == [1.0, 0.0]
    assert create.call_count == len(samples)
    assert [row["prompt_tokens"] for row in old] == [0, 1, 3, 0]
    assert [row["prompt_tokens"] for row in new] == [5, None, None, None, None, 0]
    assert [row["input_status"] for row in new] == [
        "complete",
        "missing",
        "invalid",
        "invalid",
        "invalid",
        "complete",
    ]
