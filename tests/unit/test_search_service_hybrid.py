# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""SearchService hybrid search validation, gating, and forwarding."""

from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from openviking.models.embedder.base import EmbedResult
from openviking.server.identity import RequestContext, Role
from openviking.service.search.service import SearchService
from openviking_cli.exceptions import InvalidArgumentError
from openviking_cli.retrieve.types import FindResult
from openviking_cli.session.user_id import UserIdentifier


def _ctx():
    return RequestContext(user=UserIdentifier("account", "user"), role=Role.USER)


class _Embedder:
    def __init__(self):
        self.embed_async = AsyncMock(return_value=EmbedResult(dense_vector=[1.0]))

    def prepare_embedding_input(self, content):
        return content


def _fake_fs(*, embedder=None):
    embedder = embedder if embedder is not None else _Embedder()
    fulltext = AsyncMock(return_value=True)
    store = object()

    async def ensure_scope(target, ctx):
        return None

    fs = SimpleNamespace(
        _ensure_retrieval_scope=ensure_scope,
        _get_vector_store=lambda: store,
        _get_embedder=lambda _ctx: embedder,
        _collection_has_fulltext=fulltext,
        _require_request_context=lambda ctx: ctx,
        authorize_read=lambda ctx, targets: ctx,
        rerank_config=None,
        retrieval_config=SimpleNamespace(enable_intent=False),
    )
    return fs, embedder, fulltext, store


@pytest.mark.asyncio
async def test_hybrid_capability_gate_uses_hybrid_message():
    check = AsyncMock(return_value=False)
    fs = SimpleNamespace(
        _get_vector_store=lambda: object(),
        _collection_has_fulltext=check,
    )

    with pytest.raises(InvalidArgumentError, match="Hybrid search is not supported"):
        await SearchService(fs).ensure_keywords_search_supported(_ctx(), search_type="hybrid")


def test_hybrid_validate_options_rejects_invalid_combinations():
    base = {
        "query": "q",
        "search_type": "hybrid",
        "image_url": None,
        "limit": 5,
        "args": None,
        "search_as_item": False,
        "events_time_decay_protection": None,
    }
    with pytest.raises(InvalidArgumentError, match="query must not be empty"):
        SearchService._validate_options(**{**base, "query": ""})
    with pytest.raises(InvalidArgumentError, match="image_url is not supported"):
        SearchService._validate_options(**{**base, "image_url": "https://example.com/a.png"})
    with pytest.raises(InvalidArgumentError, match="search_as_item is not supported"):
        SearchService._validate_options(**{**base, "search_as_item": True})
    with pytest.raises(InvalidArgumentError, match="args are only supported"):
        SearchService._validate_options(**{**base, "args": {"bm25_b": 0.5}} | {"search_type": "semantic"})

    assert SearchService._validate_options(
        **{**base, "args": {"bm25_k1": 1.2, "bm25_b": 0.5, "post_process_input_limit": 5}}
    ) == {"bm25_k1": 1.2, "bm25_b": 0.5, "post_process_input_limit": 5}


@pytest.mark.asyncio
async def test_search_hybrid_gates_embeds_and_forwards(monkeypatch):
    calls = []

    class _FakeRetriever:
        def __init__(self, **kwargs):
            pass

        async def retrieve(self, query, ctx, **kwargs):
            calls.append({"query": query, **kwargs})
            return SimpleNamespace(matched_contexts=[])

    monkeypatch.setattr(
        "openviking.retrieve.hierarchical_retriever.HierarchicalRetriever",
        _FakeRetriever,
    )
    fs, embedder, fulltext, store = _fake_fs()

    result = await SearchService(fs).search(
        query="q",
        ctx=_ctx(),
        search_type="hybrid",
        limit=5,
        args={"bm25_b": 0.5},
    )

    fulltext.assert_awaited_once_with(
        store,
        _ctx(),
        supported_modes=("volcengine", "vikingdb", "opengauss"),
        raise_on_error=True,
    )
    assert embedder.embed_async.await_count == 1
    assert calls[0]["search_type"] == "hybrid"
    assert calls[0]["keywords_args"] == {"bm25_b": 0.5}
    assert calls[0]["query_vector"] == [1.0]
    assert calls[0]["sparse_query_vector"] is None
    assert result.total == 0


@pytest.mark.asyncio
async def test_search_hybrid_requires_embedder():
    fs, _, _, _ = _fake_fs()
    fs._get_embedder = lambda _ctx: None

    with pytest.raises(RuntimeError, match="Embedder not configured"):
        await SearchService(fs).search(query="q", ctx=_ctx(), search_type="hybrid")


@pytest.mark.asyncio
async def test_find_hybrid_gates_embeds_and_forwards_args(monkeypatch):
    captured = {}

    async def fake_find_with_vector(self, query, **kwargs):
        captured.update({"query": query, **kwargs})
        return FindResult(memories=[], resources=[], skills=[])

    monkeypatch.setattr(SearchService, "_find_with_vector", fake_find_with_vector)
    fs, embedder, fulltext, store = _fake_fs()

    await SearchService(fs).find(
        query="q",
        ctx=_ctx(),
        search_type="hybrid",
        limit=5,
        args={"bm25_b": 0.5},
    )

    fulltext.assert_awaited_once_with(
        store,
        _ctx(),
        supported_modes=("volcengine", "vikingdb", "opengauss"),
        raise_on_error=True,
    )
    assert embedder.embed_async.await_count == 1
    assert captured["search_type"] == "hybrid"
    assert captured["keywords_args"] == {"bm25_b": 0.5}
    assert captured["query_vector"] == [1.0]


@pytest.mark.asyncio
async def test_find_scopes_hybrid_embeds_and_forwards(monkeypatch):
    captured = []

    async def fake_find_with_vector(self, query, **kwargs):
        captured.append(kwargs)
        return FindResult(memories=[], resources=[], skills=[])

    monkeypatch.setattr(SearchService, "_find_with_vector", fake_find_with_vector)
    fs, embedder, _, _ = _fake_fs()

    await SearchService(fs).find_scopes(
        query="q",
        ctx=_ctx(),
        scopes=[{"target_uri": "viking://resources"}],
        search_type="hybrid",
    )

    assert embedder.embed_async.await_count == 1
    assert captured[0]["search_type"] == "hybrid"
    assert captured[0]["query_vector"] == [1.0]


@pytest.mark.asyncio
async def test_find_scopes_hybrid_rejects_empty_query_and_image():
    fs, _, _, _ = _fake_fs()
    service = SearchService(fs)

    with pytest.raises(InvalidArgumentError, match="query must not be empty"):
        await service.find_scopes(
            query="",
            ctx=_ctx(),
            scopes=[{"target_uri": "viking://resources"}],
            search_type="hybrid",
        )
    with pytest.raises(InvalidArgumentError, match="image_url is not supported"):
        await service.find_scopes(
            query="q",
            ctx=_ctx(),
            scopes=[{"target_uri": "viking://resources"}],
            search_type="hybrid",
            image_url="https://example.com/a.png",
        )
