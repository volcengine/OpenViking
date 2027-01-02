# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

from __future__ import annotations

import asyncio
from types import SimpleNamespace

import pytest

from openviking.models.embedder.openai_embedders import OpenAIDenseEmbedder
from openviking.models.embedder.volcengine_embedders import VolcengineDenseEmbedder
from openviking.observability.events import (
    ObservabilityEvent,
    register_event_subscriber,
    unregister_event_subscriber,
)
from openviking.telemetry.backends.memory import MemoryOperationTelemetry
from openviking.telemetry.context import bind_telemetry

pytestmark = pytest.mark.usefixtures("telemetry_model_usage_subscriber")


def _usage(prompt_tokens: int, total_tokens: int):
    return SimpleNamespace(prompt_tokens=prompt_tokens, total_tokens=total_tokens)


def test_openai_dense_embedder_reports_embedding_telemetry_usage(monkeypatch):
    response = SimpleNamespace(
        data=[SimpleNamespace(embedding=[0.1, 0.2, 0.3])],
        usage=_usage(prompt_tokens=9, total_tokens=9),
    )

    fake_client = SimpleNamespace(embeddings=SimpleNamespace(create=lambda **kwargs: response))
    monkeypatch.setattr("openai.OpenAI", lambda **kwargs: fake_client)

    telemetry = MemoryOperationTelemetry(operation="search.find", enabled=True)
    with bind_telemetry(telemetry):
        embedder = OpenAIDenseEmbedder(
            model_name="text-embedding-3-small",
            api_key="test",
            dimension=3,
        )
        result = embedder.embed("hello")

    assert result.dense_vector == [0.1, 0.2, 0.3]
    summary = telemetry.finish().summary
    assert summary["tokens"]["embedding"] == {"total": 9}
    assert summary["tokens"]["total"] == 9


@pytest.mark.asyncio
async def test_overlapping_embedding_calls_report_their_own_duration(monkeypatch):
    replies: asyncio.Queue[asyncio.Future[SimpleNamespace]] = asyncio.Queue()

    async def create(**kwargs):
        reply = asyncio.get_running_loop().create_future()
        replies.put_nowait(reply)
        return await reply

    client = SimpleNamespace(embeddings=SimpleNamespace(create=create))
    monkeypatch.setattr("openai.OpenAI", lambda **kwargs: client)
    monkeypatch.setattr("openai.AsyncOpenAI", lambda **kwargs: client)
    embedder = OpenAIDenseEmbedder(api_key="test", dimension=1)
    response = SimpleNamespace(data=[SimpleNamespace(embedding=[0.1])], usage=_usage(1, 1))
    now = 10.0
    monkeypatch.setattr(
        "openviking.models.embedder.base.time", SimpleNamespace(monotonic=lambda: now)
    )

    durations: list[float] = []

    def record_duration(event: ObservabilityEvent) -> None:
        if event.event_name == "embedding.call":
            durations.append(event.payload["duration_seconds"])

    tasks = []
    register_event_subscriber("embedding-timing", record_duration)
    try:
        tasks.append(asyncio.create_task(embedder.embed_async("first")))
        first_reply = await asyncio.wait_for(replies.get(), timeout=5)
        now = 11.0
        tasks.append(asyncio.create_task(embedder.embed_async("second")))
        second_reply = await asyncio.wait_for(replies.get(), timeout=5)

        now = 12.0
        first_reply.set_result(response)
        await tasks[0]
        now = 14.0
        second_reply.set_result(response)
        await tasks[1]
    finally:
        unregister_event_subscriber("embedding-timing")
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)

    assert durations == [2.0, 3.0]


def test_volcengine_dense_embedder_reports_embedding_telemetry_usage(monkeypatch):
    response = SimpleNamespace(
        data=SimpleNamespace(embedding=[0.4, 0.5, 0.6]),
        usage=_usage(prompt_tokens=16, total_tokens=16),
    )

    fake_client = SimpleNamespace(
        multimodal_embeddings=SimpleNamespace(create=lambda **kwargs: response),
    )
    monkeypatch.setattr(
        "volcenginesdkarkruntime.Ark",
        lambda **kwargs: fake_client,
    )

    telemetry = MemoryOperationTelemetry(operation="resources.add_resource", enabled=True)
    with bind_telemetry(telemetry):
        embedder = VolcengineDenseEmbedder(
            model_name="doubao-embedding-vision-251215",
            api_key="test",
            input_type="multimodal",
            dimension=3,
        )
        result = embedder.embed("hello")

    assert result.dense_vector == [0.4, 0.5, 0.6]
    summary = telemetry.finish().summary
    assert summary["tokens"]["embedding"] == {"total": 16}
    assert summary["tokens"]["total"] == 16


def test_volcengine_dense_embedder_reports_embedding_telemetry_usage_from_dict_usage(
    monkeypatch,
):
    response = SimpleNamespace(
        data=SimpleNamespace(embedding=[0.4, 0.5, 0.6]),
        usage={
            "prompt_tokens": 16,
            "prompt_tokens_details": {"image_tokens": 0, "text_tokens": 16},
            "total_tokens": 16,
        },
    )

    fake_client = SimpleNamespace(
        multimodal_embeddings=SimpleNamespace(create=lambda **kwargs: response),
    )
    monkeypatch.setattr(
        "volcenginesdkarkruntime.Ark",
        lambda **kwargs: fake_client,
    )

    telemetry = MemoryOperationTelemetry(operation="search.find", enabled=True)
    with bind_telemetry(telemetry):
        embedder = VolcengineDenseEmbedder(
            model_name="doubao-embedding-vision-251215",
            api_key="test",
            input_type="multimodal",
            dimension=3,
        )
        result = embedder.embed("hello")

    assert result.dense_vector == [0.4, 0.5, 0.6]
    summary = telemetry.finish().summary
    assert summary["tokens"]["embedding"] == {"total": 16}
