# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

import asyncio
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from openviking.core.model_context import bind_vlm_purpose, current_vlm_purpose
from openviking.metrics.datasources import model_usage
from openviking.models.vlm.backends.volcengine_vlm import VolcEngineVLM
from openviking.observability import events
from openviking.observability.reporting.fact_context import execution_context
from openviking.observability.reporting.token_sources import bind_dashboard_token_source_type
from openviking.parse.vlm import VLMProcessor
from openviking.session.session import Session
from openviking.telemetry import bind_telemetry_stage


async def test_purposes_follow_concurrent_calls_and_restore_outer_scope(monkeypatch):
    seen = []

    async def complete(**kwargs):
        await asyncio.sleep(0)
        seen.append(execution_context("vlm.call")["execution_purpose"])
        return '{"abstract":"image","document":{"abstract":"text"}}'

    vlm = SimpleNamespace(
        get_completion_async=AsyncMock(side_effect=complete),
        get_vision_completion_async=AsyncMock(side_effect=complete),
        max_tokens=12,
    )
    processor = VLMProcessor(vlm=vlm)
    session = SimpleNamespace(_get_vlm_config=AsyncMock(return_value=vlm))
    monkeypatch.setattr("openviking.parse.vlm.render_prompt", lambda *args: "vision")
    monkeypatch.setattr("openviking.prompts.render_prompt", lambda *args: "session")
    with bind_vlm_purpose("search_query"):
        image, text, summary = await asyncio.gather(
            processor.understand_image(b"test"),
            processor._batch_analyze_text_only("title", "", "", "", [], [], {}),
            Session._fallback_generate_wm_creation(session, "", []),
        )
        assert current_vlm_purpose() == "search_query"
    assert current_vlm_purpose() is None
    assert sorted(seen) == ["resource_parse", "resource_parse", "session_summary"]
    assert image.abstract == "image" and text.document["abstract"] == "text"
    assert "image" in summary
    vlm.get_vision_completion_async.assert_awaited_once_with(prompt="vision", images=[b"test"])
    vlm.get_completion_async.assert_any_await(prompt="session", max_tokens=12)


def test_existing_narrow_bindings_identify_model_use_but_not_the_triggering_task(monkeypatch):
    from openviking.observability.reporting import token_sources

    def unexpected_lookup(*args):
        raise AssertionError("model purpose must not trigger a second task context lookup")

    monkeypatch.setattr(token_sources, "event_context", unexpected_lookup)
    assert "execution_purpose" not in execution_context("vlm.call")
    with bind_dashboard_token_source_type("compile"):
        with bind_telemetry_stage("semantic_execute"):
            assert execution_context("vlm.call")["execution_purpose"] == "resource_summary"
        with bind_telemetry_stage("memory_extract"):
            assert execution_context("vlm.usage_missing")["execution_purpose"] == "memory_extract"
        assert "execution_purpose" not in execution_context("vlm.call")
    with bind_dashboard_token_source_type("semantic_search"):
        assert execution_context("vlm.call")["execution_purpose"] == "search_query"


async def test_cancelled_model_call_restores_purpose(monkeypatch):
    monkeypatch.setattr("openviking.parse.vlm.render_prompt", lambda *args: "vision")
    vlm = SimpleNamespace(get_vision_completion_async=AsyncMock(side_effect=asyncio.CancelledError))
    with bind_vlm_purpose("rule_compile"):
        with pytest.raises(asyncio.CancelledError):
            await VLMProcessor(vlm=vlm).understand_image(b"test")
        assert current_vlm_purpose() == "rule_compile"


@pytest.mark.parametrize("use_async", [True, False])
async def test_raw_vlm_subscriber_preserves_attempt_on_success_and_failure(monkeypatch, use_async):
    bus = events.ObservabilityEventBus()
    monkeypatch.setattr(events, "_GLOBAL_EVENT_BUS", bus)
    calls = []
    rows = []
    vlm = VolcEngineVLM({"api_key": "unused", "model": "ep-test"})
    failure = RuntimeError("mock failure")

    def invoke(client, **kwargs):
        calls.append(model_usage._attempt.get())
        if len(calls) == 2:
            raise failure
        return SimpleNamespace(
            usage=SimpleNamespace(prompt_tokens=4, completion_tokens=2),
            choices=[],
            model="test-model",
        )

    monkeypatch.setattr(
        vlm, "_create_chat_completion", AsyncMock(side_effect=invoke) if use_async else invoke
    )

    async def run():
        if use_async:
            return await vlm._run_chat_attempt_async(None)
        return vlm._run_chat_attempt(None)

    bus.register("raw", rows.append)
    assert (await run()).usage.prompt_tokens == 4
    with pytest.raises(RuntimeError) as caught:
        await run()
    assert caught.value is failure
    assert len(set(calls)) == 2 and all(calls)
    assert [row.payload["attempt_id"] for row in rows if row.event_name == "vlm.call"] == calls
    assert model_usage._attempt.get() is None
    bus.unregister("raw")
    assert (await run()).usage.prompt_tokens == 4
    assert calls[-1] is None


@pytest.mark.parametrize("kind", ["audio", "video"])
async def test_media_attempt_belongs_to_responses_request_only(monkeypatch, tmp_path, kind):
    from openviking.models.vlm.backends.volcengine_media import _attempt

    bus = events.ObservabilityEventBus()
    monkeypatch.setattr(events, "_GLOBAL_EVENT_BUS", bus)
    rows, calls = [], []
    bus.register("raw", rows.append)

    async def create(**kwargs):
        calls.append(model_usage._attempt.get())
        if len(calls) == 2:
            raise RuntimeError("provider error")
        content = SimpleNamespace(type="output_text", text="summary")
        return SimpleNamespace(
            status="completed",
            model="seed-260915",
            usage=SimpleNamespace(input_tokens=3, output_tokens=1),
            output=[SimpleNamespace(type="message", content=[content])],
        )

    async def ancillary(*args, **kwargs):
        assert model_usage._attempt.get() is None
        return SimpleNamespace(id="file", status="active")

    client = SimpleNamespace(
        files=SimpleNamespace(create=ancillary, wait_for_processing=ancillary, delete=ancillary),
        responses=SimpleNamespace(create=create),
    )
    vlm = VolcEngineVLM({"api_key": "unused", "model": "ep-test"})
    monkeypatch.setattr(vlm, "get_async_client", lambda: client)
    path = tmp_path / "media"
    path.write_bytes(b"test")
    assert await _attempt(vlm, prompt="x", media_path=path, media_type=kind) == "summary"
    with pytest.raises(RuntimeError, match="provider error"):
        await _attempt(vlm, prompt="x", media_path=path, media_type=kind)
    assert len(set(calls)) == 2 and all(calls)
    assert [e.payload["attempt_id"] for e in rows if e.event_name == "vlm.call"] == calls
    assert model_usage._attempt.get() is None
