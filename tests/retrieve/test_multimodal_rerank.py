# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Regression coverage for reranking visual candidates rather than their captions."""

from io import BytesIO
from unittest.mock import AsyncMock, Mock, patch

import pytest
from PIL import Image

from openviking.retrieve.hierarchical_retriever import HierarchicalRetriever, RetrieverMode
from openviking.utils.image_search import image_bytes_to_data_uri
from openviking_cli.retrieve.types import TypedQuery
from openviking_cli.utils.config import RerankConfig
from tests.retrieve.test_hierarchical_retriever_rerank import DummyStorage, _ctx, _result


@pytest.fixture
def mock_viking_fs():
    # VikingFS proxies module attributes; restore the forwarded function after each test.
    with patch("openviking.storage.viking_fs.get_viking_fs") as get_fs:
        yield get_fs


@pytest.mark.asyncio
@pytest.mark.parametrize("image_query", [False, True])
async def test_rerank_receives_image_content_even_with_misleading_abstract(
    mock_viking_fs, image_query
):
    image_uri = "viking://resources/photos/red.png"
    storage = DummyStorage(
        [
            _result("viking://resources/blue.md", 0.9, abstract="blue square"),
            _result(image_uri, 0.8, abstract="incorrect caption: blue square"),
        ]
    )
    png = BytesIO()
    Image.new("RGB", (8, 8), "red").save(png, "PNG")
    read = AsyncMock(return_value=png.getvalue())
    mock_viking_fs.return_value = type("FS", (), {"read_file_bytes": read})()
    calls = []

    class VisualReranker:
        supports_multimodal = True

        def rerank_batch(self, query, documents):
            calls.append((query, documents))
            return [0.1, 0.99]

    image_input = [{"type": "image_url", "image_url": {"url": "data:image/png;base64,cXVlcnk="}}]
    query = TypedQuery(
        query="red square",
        context_type=None,
        intent="",
        image_query=image_query,
        embedding_input=image_input if image_query else None,
    )
    retriever = HierarchicalRetriever(storage)
    retriever._rerank_client = VisualReranker()
    ctx = _ctx()
    result = await retriever.retrieve(query, ctx=ctx, limit=1, query_vector=[1.0])

    assert len(calls) == 1
    assert calls[0][0] == (image_input if image_query else "red square")
    assert calls[0][1] == [
        "blue square",
        [
            {
                "type": "image_url",
                "image_url": {"url": image_bytes_to_data_uri(png.getvalue(), image_uri)},
            }
        ],
    ]
    assert read.await_args.args == (image_uri,)
    assert read.await_args.kwargs["ctx"] is ctx
    assert read.await_args.kwargs["max_bytes"] == 20 * 1024 * 1024
    assert storage.search_calls[0]["query_vector"] == [1.0]
    if image_query:
        assert storage.search_calls[0]["level"] == [2]
    assert storage.search_calls[0]["limit"] == 2
    assert result.matched_contexts[0].uri == image_uri
    assert result.matched_contexts[0].score == 0.99


@pytest.mark.asyncio
@pytest.mark.parametrize("failure", [PermissionError("denied"), FileNotFoundError("missing")])
async def test_unreadable_image_keeps_vector_score_and_is_not_sent(mock_viking_fs, failure):
    image_uri = "viking://resources/photos/red.png"
    storage = DummyStorage(
        [
            _result(image_uri, 0.05, abstract="misleading caption"),
            _result("viking://resources/text.md", 0.9, abstract="text"),
        ]
    )
    read = AsyncMock(side_effect=failure)
    mock_viking_fs.return_value = type("FS", (), {"read_file_bytes": read})()
    reranker = Mock(supports_multimodal=True)
    reranker.rerank_batch.return_value = [0.8]
    retriever = HierarchicalRetriever(storage)
    retriever.rerank_threshold = 0.5
    retriever._rerank_client = reranker
    query = TypedQuery(query="red", context_type=None, intent="")
    result = await retriever.retrieve(query, _ctx(), limit=2, query_vector=[1.0])
    assert reranker.rerank_batch.call_args.args == ("red", ["text"])
    assert [(item.uri, item.score) for item in result.matched_contexts] == [
        ("viking://resources/text.md", 0.8),
        (image_uri, 0.05),
    ]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "mode, multimodal, with_image",
    [(RetrieverMode.QUICK, True, True), (None, False, True), (None, True, False)],
)
async def test_image_query_does_not_read_or_rerank_when_unsupported(
    mock_viking_fs, mode, multimodal, with_image
):
    mock_viking_fs.side_effect = AssertionError("must not read images")
    storage = DummyStorage([_result("viking://resources/red.png", 0.9)])
    retriever = HierarchicalRetriever(storage)
    retriever._rerank_client = Mock(supports_multimodal=multimodal)
    query = TypedQuery(
        query="",
        context_type=None,
        intent="",
        image_query=True,
        embedding_input=[{"type": "image_url", "image_url": {"url": "data:image/png;base64,AA=="}}]
        if with_image
        else None,
    )
    await retriever.retrieve(query, _ctx(), limit=1, mode=mode, level=[0, 1, 2], query_vector=[1.0])
    assert storage.search_calls[0]["level"] == [0, 1, 2]
    assert storage.search_calls[0]["limit"] == 1
    retriever._rerank_client.rerank_batch.assert_not_called()
    mock_viking_fs.assert_not_called()


@pytest.mark.asyncio
async def test_directory_with_image_suffix_uses_text_without_reading_bytes(mock_viking_fs):
    mock_viking_fs.side_effect = AssertionError("directory is not an image")
    storage = DummyStorage(
        [_result("viking://resources/red.png", 0.9, level=0, abstract="summary")]
    )
    retriever = HierarchicalRetriever(storage)
    retriever._rerank_client = Mock(supports_multimodal=True)
    retriever._rerank_client.rerank_batch.return_value = [0.7]
    await retriever.retrieve(
        TypedQuery(query="red", context_type=None, intent=""), _ctx(), query_vector=[1.0]
    )
    assert retriever._rerank_client.rerank_batch.call_args.args == ("red", ["summary"])
    mock_viking_fs.assert_not_called()


@pytest.mark.asyncio
async def test_default_openai_reranker_uses_image_abstract_without_reading_bytes(mock_viking_fs):
    image_uri = "viking://resources/photos/red.png"
    storage = DummyStorage([_result(image_uri, 0.8, abstract="red square")])
    config = RerankConfig(provider="openai", api_key="test", api_base="https://example.com/rerank")
    retriever = HierarchicalRetriever(storage, rerank_config=config)
    query = TypedQuery(query="red", context_type=None, intent="")
    with patch("openviking.models.rerank.openai_rerank.requests.post") as post:
        post.return_value.json.return_value = {"results": [{"index": 0, "relevance_score": 0.7}]}
        result = await retriever.retrieve(query, _ctx(), query_vector=[1.0])

    assert post.call_args.kwargs["json"]["documents"] == ["red square"]
    assert result.matched_contexts[0].score == 0.7
    mock_viking_fs.assert_not_called()
