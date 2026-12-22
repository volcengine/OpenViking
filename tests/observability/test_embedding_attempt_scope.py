# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""One attempt per SDK request, including partial hybrid failures and retries."""

import json
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from openviking.metrics.datasources import model_usage
from openviking.models.embedder import volcengine_embedders as ark
from openviking.observability.reporting import runtime


@pytest.mark.parametrize("use_async", [False, True])
async def test_hybrid_attempts_follow_sdk_calls(monkeypatch, tmp_path, use_async):
    attempts = []

    def create(**kwargs):
        attempts.append(model_usage._attempt.get())
        if len(attempts) == 2:
            assert "sparse_embedding" in kwargs
            raise RuntimeError("mock sparse failure")
        return SimpleNamespace(
            data=SimpleNamespace(
                embedding=[1.0, 0.0], sparse_embedding=[{"index": 3, "value": 0.5}]
            ),
            usage={"prompt_tokens": 7},
        )

    client = SimpleNamespace(
        multimodal_embeddings=SimpleNamespace(
            create=AsyncMock(side_effect=create) if use_async else create
        )
    )
    monkeypatch.setattr(ark, "_create_sync_ark", lambda kwargs: client)
    embedder = ark.VolcengineHybridEmbedder("ep-test", api_key="unused", dimension=2)
    monkeypatch.setattr(embedder, "_get_async_client", lambda: client)
    content = [
        {"type": "image_url", "image_url": {"url": "https://example.test/image.png"}},
        {"type": "text", "text": "caption"},
    ]

    async def embed():
        return await embedder.embed_async(content) if use_async else embedder.embed(content)

    path = tmp_path / "exec.jsonl"
    settings = SimpleNamespace(enabled=True, file_log={"path": str(path)}, telemetry={})
    try:
        await runtime.start_reporting(settings)
        with pytest.raises(RuntimeError, match="mock sparse failure"):
            await embed()
        assert model_usage._attempt.get() is None
        result = await embed()
        assert model_usage._attempt.get() is None
    finally:
        await runtime.stop_reporting()

    assert result.dense_vector == [1.0, 0.0] and result.sparse_vector == {"3": 0.5}
    rows = [json.loads(line) for line in path.read_text().splitlines()]
    rows = [row for row in rows if row["event_name"] == "model_execution_usage"]
    assert len(attempts) == len(set(attempts)) == 4
    assert [row["execution_id"] for row in rows] == attempts
    assert [row["prompt_tokens"] for row in rows] == [7, None, 7, 7]
