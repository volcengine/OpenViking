# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
import json
from types import SimpleNamespace
from unittest.mock import AsyncMock

from openviking.models.model_error import ModelError, ModelErrorKind
from openviking.storage.queuefs.embedding_msg import EmbeddingMsg
from openviking.storage.queuefs.process_result import ProcessOutcome
from openviking.utils.model_aimd import ModelAimd


async def test_embedding_rate_limit_requeues_whole_work_until_budget_is_exhausted(monkeypatch):
    from openviking.storage.collection_schemas import TextEmbeddingHandler

    window = ModelAimd(4)
    queued = []
    provider = SimpleNamespace(bind=lambda _: object(), max_retries=AsyncMock(return_value=1))
    embed = AsyncMock(side_effect=ModelError(ModelErrorKind.RATE_LIMIT_ERROR, "429"))
    monkeypatch.setattr("openviking.storage.collection_schemas.embed_compat", embed)
    monkeypatch.setattr("openviking.utils.model_aimd.MODEL_RATE_LIMIT_COOLDOWN_SECONDS", 0)

    def payload(msg):
        return json.dumps({**msg.to_dict(), "_model_retry_serial": msg.id})

    async def enqueue(msg, *, delivery_id, retry_of=None):
        queued.append((payload(msg), delivery_id))
        return str(delivery_id)

    async def has_delivery(delivery_id):
        return any(str(receipt) == delivery_id for _, receipt in queued)

    handler = TextEmbeddingHandler(
        SimpleNamespace(
            is_closing=False,
            has_queue_manager=True,
            embedding_queue=SimpleNamespace(
                name="Embedding", enqueue=enqueue, has_delivery=has_delivery
            ),
        ),
        provider,
        model_window=window,
    )
    msg = EmbeddingMsg(
        "text", {"account_id": "acc", "uri": "viking://resources/x.md"}, _task_work_id="same-work"
    )
    first = await handler.on_dequeue({"data": payload(msg)})
    assert first.outcome is ProcessOutcome.REQUEUED
    assert window.limit == 2
    assert len(queued) == 1
    retry = EmbeddingMsg.from_json(queued[0][0])
    assert (retry.id, retry._task_work_id, retry.failure_requeue_count) == (msg.id, "same-work", 1)

    recovered = await handler.on_dequeue({"data": payload(msg)})
    assert recovered.outcome is ProcessOutcome.REQUEUED
    assert recovered.replacement_exists
    assert embed.await_count == 1

    final = await handler.on_dequeue({"data": queued[0][0]})
    assert final.outcome is ProcessOutcome.FAILED
    assert window.limit == 1
    assert len(queued) == 1
    assert embed.await_count == 2
