# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Service lifecycle coverage for model clients."""

import asyncio
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from openviking.config.embedding import AccountEmbeddingProvider
from openviking.config.vector import VectorRuntimeSettings
from openviking.models.embedder.base import QueryEmbeddingCache
from openviking.service.core import OpenVikingService
from openviking_cli.utils.config.embedding_config import EmbeddingConfig
from openviking_cli.utils.config.vectordb_config import VectorDBBackendConfig


@pytest.mark.asyncio
async def test_account_embedding_status_exposes_configured_models(monkeypatch) -> None:
    class _Embedder:
        def close(self) -> None:
            pass

    monkeypatch.setattr(EmbeddingConfig, "get_embedder", lambda _: _Embedder())
    settings = VectorRuntimeSettings(
        embedding=EmbeddingConfig(
            dense={
                "provider": "volcengine",
                "model": "dense-default",
                "dimension": 1024,
                "credentials": [
                    {"provider": "volcengine", "model": "dense-a", "api_key": "key-a"},
                    {"provider": "volcengine", "model": "dense-b", "api_key": "key-b"},
                    {"provider": "volcengine", "model": "dense-a", "api_key": "key-c"},
                ],
            },
            sparse={
                "provider": "volcengine",
                "model": "sparse-model",
                "api_key": "key",
            },
        ),
        vectordb=VectorDBBackendConfig(dimension=1024),
        embedding_profile="test",
        dedicated_vectordb=False,
    )
    provider = AccountEmbeddingProvider(
        SimpleNamespace(resolve=AsyncMock(return_value=settings)),
        SimpleNamespace(add_update_consumer=lambda **_: None),
    )

    try:
        status = await provider.get_status("account-a")
        assert status.models == (
            ("dense-a", "volcengine"),
            ("dense-b", "volcengine"),
            ("sparse-model", "volcengine"),
        )
    finally:
        await provider.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("cached", [False, True], ids=["direct", "shared-query"])
async def test_service_waits_for_account_embedder_before_closing_storage(
    monkeypatch, cached
) -> None:
    events = []
    started, storage_closing = asyncio.Event(), asyncio.Event()

    class _ResourceService:
        async def close_background_tasks(self) -> None:
            events.append("background")

    class _QueueManager:
        def stop_workers(self) -> None:
            events.append("queue")

        def stop(self) -> None:
            pass

    class _VikingDBManager:
        def mark_closing(self) -> None:
            events.append("storage-mark")
            storage_closing.set()

        async def close(self) -> None:
            events.append("storage-close")

    class _Embedder:
        def prepare_embedding_input(self, content):
            return content

        async def embed_async(self, content, *, is_query):
            started.set()
            try:
                await asyncio.Event().wait()
            finally:
                events.append("request-end")

        def close(self) -> None:
            events.append("embedder")

    monkeypatch.setattr(EmbeddingConfig, "get_embedder", lambda _: _Embedder())
    settings = VectorRuntimeSettings(
        embedding=EmbeddingConfig(
            dense={"provider": "openai", "model": "test", "api_key": "key", "dimension": 1}
        ),
        vectordb=VectorDBBackendConfig(dimension=1),
        embedding_profile="test",
        dedicated_vectordb=False,
    )
    provider = AccountEmbeddingProvider(
        SimpleNamespace(resolve=AsyncMock(return_value=settings)),
        SimpleNamespace(add_update_consumer=lambda **_: None),
    )
    service = OpenVikingService.__new__(OpenVikingService)
    service._config = SimpleNamespace(vlm=SimpleNamespace(close=lambda: events.append("vlm")))
    service._runtime_config_manager = None
    service._compile_scheduler = None
    service._expiry_runtime = None
    service._vlm_resolver = SimpleNamespace(close=lambda: events.append("resolver"))
    service._resource_service = _ResourceService()
    service._watch_runtime = None
    service._watch_manager = None
    service._session_auto_commit_scheduler = None
    service._queue_manager = _QueueManager()
    service._vikingdb_manager = _VikingDBManager()
    service._agfs_client = None
    service._embedding_provider = provider
    service._embedder = None
    service._initialized = True
    monkeypatch.setattr(service, "_release_data_dir_lock", lambda: None)
    monkeypatch.setattr(
        "openviking.service.core.get_task_tracker", lambda: SimpleNamespace(close=AsyncMock())
    )

    cache = QueryEmbeddingCache() if cached else None
    pending = asyncio.create_task(
        provider.embed("account-a", "query", is_query=True, query_cache=cache)
    )
    closing = None
    try:
        await asyncio.wait_for(started.wait(), 2)
        closing = asyncio.create_task(service.close())
        waiting_for_storage = asyncio.create_task(storage_closing.wait())
        try:
            await asyncio.wait_for(
                asyncio.wait((closing, waiting_for_storage), return_when=asyncio.FIRST_COMPLETED),
                2,
            )
            if closing.done():
                await asyncio.wait_for(closing, 2)
        finally:
            waiting_for_storage.cancel()
            await asyncio.gather(waiting_for_storage, return_exceptions=True)
        assert not closing.done()
        assert "embedder" not in events
        pending.cancel()
        with pytest.raises(asyncio.CancelledError):
            await asyncio.wait_for(pending, 2)
        await asyncio.wait_for(closing, 2)
    finally:
        pending.cancel()
        tasks = (pending,) if closing is None else (pending, closing)
        await asyncio.wait_for(asyncio.gather(*tasks, return_exceptions=True), 3)
        if cache is not None:
            await cache.close()

    assert events == [
        "background",
        "queue",
        "resolver",
        "vlm",
        "storage-mark",
        "request-end",
        "embedder",
        "storage-close",
    ]
    assert service._embedding_provider is None
