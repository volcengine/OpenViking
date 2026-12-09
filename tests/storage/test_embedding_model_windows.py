# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

import asyncio
import json
import threading
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from openviking.config.embedding import AccountEmbeddingProvider
from openviking.config.vector import VectorRuntimeSettings
from openviking.models.embedder.base import EmbedResult, embed_compat
from openviking.models.model_error import ModelError, ModelErrorKind
from openviking.storage.collection_schemas import TextEmbeddingHandler
from openviking.storage.queuefs.embedding_msg import EmbeddingMsg
from openviking.storage.queuefs.process_result import ProcessResult
from openviking.storage.queuefs.queue_manager import QueueManager
from openviking.utils.model_aimd import ModelRateLimited
from openviking_cli.utils.config.embedding_config import EmbeddingConfig
from openviking_cli.utils.config.vectordb_config import VectorDBBackendConfig


@pytest.fixture
async def provider(monkeypatch):
    class Embedder:
        def prepare_embedding_input(self, content):
            return content

        async def embed_async(self, content, is_query=False):
            if content == "fail":
                raise ModelError(ModelErrorKind.RATE_LIMIT_ERROR, "429")
            return EmbedResult(dense_vector=[1.0, 0.0])

        def close(self):
            pass

    monkeypatch.setattr(EmbeddingConfig, "get_embedder", lambda _: Embedder())
    settings = {}
    for account, model in [("a", "model-a"), ("b", "model-b"), ("c", "model-a")]:
        config = EmbeddingConfig(
            dense={"provider": "openai", "model": model, "api_key": "test", "dimension": 2},
            max_concurrent=1,
        )
        settings[account] = VectorRuntimeSettings(
            config, VectorDBBackendConfig(dimension=2), "test", False
        )
    for account in ("d", "e"):
        config = EmbeddingConfig(
            dense={
                "provider": "openai",
                "model": "model-a",
                "dimension": 2,
                "extra_headers": {"X-Unused": account},
                "credentials": [
                    {"provider": "openai", "api_key": "test", "extra_headers": {"X-Route": "same"}}
                ],
            },
            max_concurrent=1,
        )
        settings[account] = VectorRuntimeSettings(
            config, VectorDBBackendConfig(dimension=2), "test", False
        )
    result = AccountEmbeddingProvider(
        SimpleNamespace(resolve=AsyncMock(side_effect=lambda account: settings[account])),
        SimpleNamespace(add_update_consumer=lambda **kwargs: None),
    )
    yield result
    await result.close()


async def test_same_model_shares_window_and_other_models_do_not_cool_down(provider):
    assert hasattr(provider, "try_admit"), "Embedding needs model-specific AIMD admission"
    first = await provider.try_admit("a", 0)
    assert await provider.try_admit("c", 0) is False
    second = await provider.try_admit("b", 0)
    try:
        assert first.window is not second.window
        with pytest.raises(ModelRateLimited):
            await first.attempt.call(embed_compat, first, "fail")
        assert first.window.cooling_down
        assert await provider.try_admit("c", 0) is False
        result = await second.attempt.call(embed_compat, second, "ok")
        assert result.dense_vector == [1.0, 0.0]
        assert not second.window.cooling_down
    finally:
        first.close()
        second.close()


async def test_credential_header_override_shares_effective_model_window(provider):
    first = await provider.try_admit("d", 0)
    second = None
    try:
        second = await provider.try_admit("e", 0)
        assert second is False, "unused parent headers must not split an effective model route"
    finally:
        first.close()
        if second not in (None, False):
            second.close()


async def test_model_window_rate_limit_requeues_same_work_in_existing_queue(provider, monkeypatch):
    import ragfs_python

    from openviking.storage.queuefs.process_result import ProcessOutcome

    monkeypatch.setattr("openviking.utils.model_aimd.MODEL_RATE_LIMIT_COOLDOWN_SECONDS", 0)
    floor_attempts = []
    monkeypatch.setattr(
        "openviking.utils.model_retry.rate_limit_retry_delay",
        lambda attempt: floor_attempts.append(attempt) or 0,
    )
    client = ragfs_python.RAGFSBindingClient()
    client.mount("queuefs", "/queue", {"backend": "memory"})
    manager = QueueManager(client)
    backend = SimpleNamespace(is_closing=False, has_queue_manager=True)
    handler = TextEmbeddingHandler(backend, provider)
    queue = manager.get_queue(manager.EMBEDDING, dequeue_handler=handler, allow_create=True)
    backend.embedding_queue = queue
    msg = EmbeddingMsg("fail", {"account_id": "a", "uri": "viking://resources/a", "level": 2})
    try:
        await queue.enqueue(msg)
        for generation in (1, 2, 3):
            delivery = await queue.dequeue_raw()
            result = await queue.process_dequeued(delivery)
            assert result.outcome is ProcessOutcome.REQUEUED
            await queue.settle_dequeued(delivery, result)
            snapshot = await queue.snapshot()
            replacement = EmbeddingMsg.from_json(snapshot[0]["data"])
            assert replacement.id == msg.id
            assert replacement.failure_requeue_count == generation
            assert replacement._model_floor_failures == generation
            assert provider._cache["a"].model_window._epoch == generation
            assert provider._cache["a"].model_window._active == 0
        delivery = await queue.dequeue_raw()
        result = await queue.process_dequeued(delivery)
        assert result.outcome is ProcessOutcome.FAILED
        await queue.settle_dequeued(delivery, result)
        assert await queue.size() == 0
        assert floor_attempts == [1, 2, 3, 4]
        fresh = EmbeddingMsg("fail", {"account_id": "a", "uri": "viking://resources/fresh"})
        await queue.enqueue(fresh)
        delivery = await queue.dequeue_raw()
        result = await queue.process_dequeued(delivery)
        assert result.outcome is ProcessOutcome.REQUEUED
        await queue.settle_dequeued(delivery, result)
        replacement = EmbeddingMsg.from_json((await queue.snapshot())[0]["data"])
        assert replacement._model_floor_failures == 1
        assert floor_attempts == [1, 2, 3, 4, 1]
        other = await provider.try_admit("b", 0)
        assert not other.window.cooling_down
        other.close()
    finally:
        client.close()


@pytest.mark.parametrize("reason,concurrency", [("busy", 1), ("busy", 4), ("io", 1)])
async def test_blocked_model_does_not_occupy_worker_or_reorder_vector_slot(
    provider, reason, concurrency
):
    assert hasattr(provider, "try_admit"), "Embedding needs model-specific AIMD admission"
    import ragfs_python

    from openviking.utils.embedding_admission import current_embedding_admission

    client = ragfs_python.RAGFSBindingClient()
    client.mount("queuefs", "/queue", {"backend": "memory"})
    manager = QueueManager(client, max_concurrent_embedding=concurrency)
    backend = SimpleNamespace(is_closing=False, has_queue_manager=True)
    handler = TextEmbeddingHandler(backend, provider)
    queue = manager.get_queue(manager.EMBEDDING, dequeue_handler=handler, allow_create=True)
    backend.embedding_queue = queue
    stopped = threading.Event()
    calls = []

    async def process(data):
        msg = EmbeddingMsg.from_dict(json.loads(data["data"]))
        admitted = current_embedding_admission.get()
        await admitted.attempt.call(embed_compat, admitted, msg.message)
        calls.append(msg.context_data["account_id"])
        stopped.set()
        return ProcessResult.success()

    handler.on_dequeue = process
    original_admit = provider.try_admit
    held = await provider.try_admit("a", 0) if reason == "busy" else None
    if reason == "io":

        async def unavailable(account, requeues):
            if account == "a":
                raise OSError("model-a configuration temporarily unavailable")
            return await original_admit(account, requeues)

        provider.try_admit = unavailable
    messages = []
    try:
        for _ in range(2):
            msg = EmbeddingMsg("ok", {"account_id": "a", "uri": "viking://resources/a", "level": 2})
            msg._model_retry_serial_key = "same-vector-slot"
            messages.append(await queue.enqueue(msg))
        await queue.enqueue(
            EmbeddingMsg("ok", {"account_id": "b", "uri": "viking://resources/b", "level": 2})
        )
        await asyncio.wait_for(manager._worker_async_concurrent(queue, stopped, concurrency), 2)
        assert calls == ["b"]
        assert await queue.size() == 2
        if held is not None:
            held.close()
        provider.try_admit = original_admit
        first = await queue.dequeue_raw()
        assert first["id"] == messages[0]
        assert json.loads(first["data"])["failure_requeue_count"] == 0
        result = await queue.process_dequeued(first)
        await queue.settle_dequeued(first, result)
        second = await queue.dequeue_raw()
        assert second["id"] == messages[1]
        result = await queue.process_dequeued(second)
        await queue.settle_dequeued(second, result)
    finally:
        if held is not None:
            held.close()
        provider.try_admit = original_admit
        client.close()


async def test_all_blocked_work_does_not_spin_or_call_models(provider, monkeypatch):
    assert hasattr(provider, "try_admit"), "Embedding needs model-specific AIMD admission"
    import ragfs_python

    client = ragfs_python.RAGFSBindingClient()
    client.mount("queuefs", "/queue", {"backend": "memory"})
    manager = QueueManager(client, max_concurrent_embedding=4)
    handler = TextEmbeddingHandler(
        SimpleNamespace(is_closing=False, has_queue_manager=True), provider
    )
    queue = manager.get_queue(manager.EMBEDDING, dequeue_handler=handler, allow_create=True)
    handler.on_dequeue = AsyncMock(return_value=ProcessResult.success())
    retry = AsyncMock(wraps=queue.retry)
    monkeypatch.setattr(queue, "retry", retry)
    held = await provider.try_admit("a", 0)
    stop = threading.Event()
    for index in range(8):
        await queue.enqueue(
            EmbeddingMsg("ok", {"account_id": "a", "uri": f"viking://resources/{index}"})
        )
    work = asyncio.create_task(manager._worker_async_concurrent(queue, stop, 4))
    try:
        await asyncio.sleep(0.1)
        stop.set()
        await asyncio.wait_for(work, 2)
        handler.on_dequeue.assert_not_awaited()
        assert retry.await_count <= 9
        assert await queue.size() == 8
    finally:
        stop.set()
        held.close()
        await asyncio.gather(work, return_exceptions=True)
        client.close()


@pytest.mark.parametrize("terminal", ["cancelled", "done"])
@pytest.mark.parametrize("reason", ["busy", "io"])
async def test_terminal_work_is_settled_even_when_its_model_is_busy(
    provider, monkeypatch, terminal, reason
):
    import ragfs_python

    from openviking.service.task_store import PersistentTaskStore
    from openviking.service.task_tracker import TaskTracker
    from openviking.service.task_work_index import bind_task_context
    from tests.test_task_tracker import _FakeAgfs

    tracker = TaskTracker(PersistentTaskStore(_FakeAgfs()))
    monkeypatch.setattr("openviking.service.task_tracker._instance", tracker)
    owner = {"account_id": "a", "user_id": "alice"}
    task = await tracker.create("add_resource", **owner)
    await tracker.start(task.task_id, **owner)
    client = ragfs_python.RAGFSBindingClient()
    client.mount("queuefs", "/queue", {"backend": "memory"})
    manager = QueueManager(client, max_concurrent_embedding=4)
    handler = TextEmbeddingHandler(
        SimpleNamespace(is_closing=False, has_queue_manager=True), provider
    )
    handler.on_dequeue = AsyncMock(return_value=ProcessResult.success())
    queue = manager.get_queue(manager.EMBEDDING, dequeue_handler=handler, allow_create=True)
    held = await provider.try_admit("a", 0)
    if reason == "io":
        monkeypatch.setattr(
            provider, "try_admit", AsyncMock(side_effect=OSError("configuration unavailable"))
        )
    stop = threading.Event()
    work = None
    try:
        with bind_task_context(task.task_id, **owner):
            receipt = await queue.enqueue(
                EmbeddingMsg("ok", {"account_id": "a", "uri": "viking://resources/a"})
            )
        if terminal == "cancelled":
            await tracker.cancel(task.task_id, **owner)
        else:
            await tracker.mark_work_done(task.task_id, receipt.work_id, **owner)
        work = asyncio.create_task(manager._worker_async_concurrent(queue, stop, 4))

        async def wait_ack():
            while await queue.size() or (await queue.get_status()).in_progress:
                await asyncio.sleep(0.01)
            stop.set()

        await asyncio.wait_for(wait_ack(), 2)
        await asyncio.wait_for(work, 2)
        handler.on_dequeue.assert_not_awaited()
    finally:
        stop.set()
        held.close()
        if work is not None:
            await asyncio.gather(work, return_exceptions=True)
        client.close()
