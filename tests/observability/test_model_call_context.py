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
from openviking.parse.vlm import VLMProcessor
from openviking.session.session import _complete_session_summary
from openviking.storage.queuefs.semantic_processor import _complete_resource_summary


async def test_purposes_follow_concurrent_calls_and_restore_outer_scope():
    async def complete(prompt, **kwargs):
        await asyncio.sleep(0)
        assert execution_context("vlm.call")["execution_purpose"] == prompt
        return prompt

    vlm = SimpleNamespace(
        get_completion_async=AsyncMock(side_effect=complete),
        get_vision_completion_async=AsyncMock(side_effect=complete),
    )
    processor = VLMProcessor(vlm=vlm)
    with bind_vlm_purpose("search_query"):
        results = await asyncio.gather(
            processor._complete("resource_parse", images=[b"test"]),
            processor._complete("resource_parse"),
            _complete_session_summary(vlm, prompt="session_summary", max_tokens=12),
            _complete_resource_summary(vlm, "resource_summary"),
        )
        assert current_vlm_purpose() == "search_query"
    assert current_vlm_purpose() is None
    assert results == ["resource_parse", "resource_parse", "session_summary", "resource_summary"]
    vlm.get_vision_completion_async.assert_awaited_once_with(
        prompt="resource_parse", images=[b"test"]
    )
    vlm.get_completion_async.assert_any_await(prompt="session_summary", max_tokens=12)


async def test_cancelled_model_call_restores_purpose():
    vlm = SimpleNamespace(get_completion_async=AsyncMock(side_effect=asyncio.CancelledError))
    with bind_vlm_purpose("rule_compile"):
        with pytest.raises(asyncio.CancelledError):
            await VLMProcessor(vlm=vlm)._complete("resource_parse")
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
