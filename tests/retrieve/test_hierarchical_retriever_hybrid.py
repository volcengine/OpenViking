# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Tests for hybrid (ANN + full-text) retrieval in HierarchicalRetriever."""

import pytest

from openviking.retrieve.hierarchical_retriever import HierarchicalRetriever, RetrieverMode
from openviking.retrieve.hybrid_fusion import RRF_K
from openviking.server.identity import RequestContext, Role
from openviking_cli.retrieve.types import ContextType, TypedQuery
from openviking_cli.session.user_id import UserIdentifier


def _doc(uri, score, abstract=None, **extra):
    return {
        "uri": uri,
        "context_type": "resource",
        "level": 2,
        "abstract": abstract if abstract is not None else uri.rsplit("/", 1)[-1],
        "_score": score,
        **extra,
    }


class HybridStorage:
    def __init__(self, semantic=(), keyword=()):
        self.semantic = list(semantic)
        self.keyword = list(keyword)
        self.semantic_calls = []
        self.keyword_calls = []

    async def get_account_backend(self, _account_id):
        return self

    async def collection_exists(self):
        return True

    async def search_in_tenant(self, ctx, **kwargs):
        self.semantic_calls.append({"ctx": ctx, **kwargs})
        return [dict(doc) for doc in self.semantic][: kwargs["limit"]]

    async def search_by_keywords_in_tenant(self, ctx, **kwargs):
        self.keyword_calls.append({"ctx": ctx, **kwargs})
        return [dict(doc) for doc in self.keyword][: kwargs["limit"]]


class FakeRerankClient:
    def __init__(self, scores):
        self.scores = scores
        self.calls = []

    def rerank_batch(self, query, documents):
        self.calls.append((query, list(documents)))
        if self.scores is None:
            return None
        return list(self.scores[: len(documents)])


def _ctx():
    return RequestContext(user=UserIdentifier("account", "user"), role=Role.USER)


def _query():
    return TypedQuery("hybrid query", ContextType.RESOURCE, "")


@pytest.mark.asyncio
async def test_hybrid_quick_recalls_both_modalities_and_fuses_scores():
    storage = HybridStorage(
        semantic=[
            _doc("viking://resources/shared.md", 0.9),
            _doc("viking://resources/semantic.md", 0.8),
        ],
        keyword=[
            _doc("viking://resources/shared.md", 2.5),
            _doc("viking://resources/keyword.md", 2.0),
        ],
    )
    retriever = HierarchicalRetriever(storage=storage)

    result = await retriever.retrieve(
        _query(),
        ctx=_ctx(),
        limit=5,
        mode=RetrieverMode.QUICK,
        search_type="hybrid",
        query_vector=[0.1, 0.2],
        keywords_args={"bm25_b": 0.5},
    )

    assert len(storage.semantic_calls) == 1
    assert len(storage.keyword_calls) == 1
    semantic_call = storage.semantic_calls[0]
    keyword_call = storage.keyword_calls[0]
    assert semantic_call["limit"] == 5
    assert semantic_call["query_vector"] == [0.1, 0.2]
    assert "keywords_args" not in semantic_call
    assert keyword_call["limit"] == 5
    assert keyword_call["query"] == "hybrid query"
    assert keyword_call["keywords_args"] == {"bm25_b": 0.5}
    assert "query_vector" not in keyword_call

    single_rank = (RRF_K + 1) / (RRF_K + 2) / 2
    assert [(hit.uri, hit.score) for hit in result.matched_contexts] == [
        ("viking://resources/shared.md", pytest.approx(1.0)),
        ("viking://resources/keyword.md", pytest.approx(single_rank)),
        ("viking://resources/semantic.md", pytest.approx(single_rank)),
    ]


@pytest.mark.asyncio
async def test_hybrid_thinking_recalls_two_x_limit_and_reranks_merged_candidates():
    storage = HybridStorage(
        semantic=[
            _doc("viking://resources/shared.md", 0.9, abstract="shared abstract"),
            _doc("viking://resources/semantic.md", 0.8, abstract="semantic abstract"),
        ],
        keyword=[
            _doc("viking://resources/shared.md", 2.5, abstract="shared abstract"),
            _doc("viking://resources/keyword.md", 2.0, abstract="keyword abstract"),
        ],
    )
    retriever = HierarchicalRetriever(storage=storage)
    rerank = FakeRerankClient([0.2, 0.9, 0.7])
    retriever._rerank_client = rerank

    result = await retriever.retrieve(
        _query(),
        ctx=_ctx(),
        limit=5,
        mode=RetrieverMode.THINKING,
        search_type="hybrid",
        query_vector=[0.1],
    )

    assert storage.semantic_calls[0]["limit"] == 10
    assert storage.keyword_calls[0]["limit"] == 10
    assert len(rerank.calls) == 1
    assert rerank.calls[0][1] == [
        "shared abstract",
        "keyword abstract",
        "semantic abstract",
    ]
    assert [(hit.uri, hit.score) for hit in result.matched_contexts] == [
        ("viking://resources/keyword.md", 0.9),
        ("viking://resources/semantic.md", 0.7),
        ("viking://resources/shared.md", 0.2),
    ]


@pytest.mark.asyncio
async def test_hybrid_rerank_failure_falls_back_to_fused_scores():
    storage = HybridStorage(
        semantic=[_doc("viking://resources/shared.md", 0.9)],
        keyword=[
            _doc("viking://resources/shared.md", 2.5),
            _doc("viking://resources/keyword.md", 2.0),
        ],
    )
    retriever = HierarchicalRetriever(storage=storage)
    retriever._rerank_client = FakeRerankClient(None)

    result = await retriever.retrieve(
        _query(),
        ctx=_ctx(),
        limit=5,
        mode=RetrieverMode.THINKING,
        search_type="hybrid",
        query_vector=[0.1],
    )

    assert [(hit.uri, hit.score) for hit in result.matched_contexts] == [
        ("viking://resources/shared.md", pytest.approx(1.0)),
        ("viking://resources/keyword.md", pytest.approx((RRF_K + 1) / (RRF_K + 2) / 2)),
    ]


@pytest.mark.asyncio
async def test_hybrid_explicit_threshold_filters_fused_scores():
    storage = HybridStorage(
        semantic=[
            _doc("viking://resources/shared.md", 0.9),
            _doc("viking://resources/semantic.md", 0.8),
        ],
        keyword=[_doc("viking://resources/shared.md", 2.5)],
    )
    retriever = HierarchicalRetriever(storage=storage)

    result = await retriever.retrieve(
        _query(),
        ctx=_ctx(),
        limit=5,
        mode=RetrieverMode.QUICK,
        score_threshold=0.6,
        search_type="hybrid",
        query_vector=[0.1],
    )

    assert [(hit.uri, hit.score) for hit in result.matched_contexts] == [
        ("viking://resources/shared.md", pytest.approx(1.0)),
    ]


@pytest.mark.asyncio
async def test_hybrid_passes_decay_only_to_semantic_recall():
    storage = HybridStorage(
        semantic=[_doc("viking://resources/semantic.md", 0.9)],
        keyword=[_doc("viking://resources/keyword.md", 2.5)],
    )
    retriever = HierarchicalRetriever(storage=storage)

    await retriever.retrieve(
        _query(),
        ctx=_ctx(),
        limit=5,
        mode=RetrieverMode.QUICK,
        search_type="hybrid",
        query_vector=[0.1],
        events_time_decay_protection="1h",
    )

    assert storage.semantic_calls[0]["events_time_decay_protection"] == "1h"
    assert "request_now" in storage.semantic_calls[0]
    assert "events_time_decay_protection" not in storage.keyword_calls[0]
    assert "request_now" not in storage.keyword_calls[0]


@pytest.mark.asyncio
async def test_hybrid_single_modality_empty_keeps_full_scale():
    storage = HybridStorage(
        semantic=[_doc("viking://resources/a.md", 0.9)],
        keyword=[],
    )
    retriever = HierarchicalRetriever(storage=storage)

    result = await retriever.retrieve(
        _query(),
        ctx=_ctx(),
        limit=5,
        mode=RetrieverMode.QUICK,
        search_type="hybrid",
        query_vector=[0.1],
    )

    assert [(hit.uri, hit.score) for hit in result.matched_contexts] == [
        ("viking://resources/a.md", pytest.approx(1.0)),
    ]
