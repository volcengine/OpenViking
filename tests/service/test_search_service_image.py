import asyncio
import base64
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

import pytest

from openviking.models.embedder.base import EmbedResult
from openviking.retrieve.hierarchical_retriever import HierarchicalRetriever
from openviking.server.identity import RequestContext, Role
from openviking.service.search.service import SearchService
from openviking.utils.model_retry import effective_max_retries
from openviking_cli.exceptions import InvalidArgumentError
from openviking_cli.session.user_id import UserIdentifier


class FakeVikingFS:
    def __init__(self):
        self.embedded_content = None
        self.retry_values = {}
        self.access_batches = []
        self.find_started = asyncio.Event()
        self.release_find = asyncio.Event()
        self.rerank_config = None
        self.retrieval_config = None
        self._vlm_resolver = None
        self.embedder = SimpleNamespace(
            supports_multimodal=True,
            prepare_embedding_input=lambda content: content,
            embed_async=self._embed_async,
        )

    async def _embed_async(self, content, is_query=False):
        del is_query
        self.embedded_content = content
        if not self.find_started.is_set():
            self.find_started.set()
            await self.release_find.wait()
            self.retry_values["find"] = effective_max_retries(3)
        else:
            self.retry_values["search"] = effective_max_retries(3)
        return EmbedResult(dense_vector=[1.0])

    def _require_request_context(self, ctx):
        return ctx

    def authorize_read(self, ctx, _targets):
        return ctx

    async def _ensure_access_many(self, uris, _ctx, *, action):
        self.access_batches.append((list(uris), action))

    async def _ensure_retrieval_scope(self, _targets, _ctx):
        return None

    async def _read_bytes(self, _uri, _ctx):
        return b"\x89PNG\r\n\x1a\n"

    def _get_vector_store(self):
        return object()

    def _get_embedder(self, _ctx=None):
        return self.embedder


@pytest.mark.asyncio
async def test_image_search_resolves_uri_and_isolates_retry_scope(monkeypatch):
    fs = FakeVikingFS()
    service = SearchService(fs)
    ctx = RequestContext(user=UserIdentifier("acc", "user"), role=Role.USER)
    monkeypatch.setattr(
        HierarchicalRetriever,
        "retrieve",
        AsyncMock(return_value=SimpleNamespace(matched_contexts=[])),
    )

    search = asyncio.create_task(
        service.find(query="", image_url="viking://resources/cat.png", ctx=ctx),
    )
    try:
        await asyncio.wait_for(fs.find_started.wait(), 1)
        fs.retry_values["background"] = effective_max_retries(3)
        fs.release_find.set()
        result = await asyncio.wait_for(search, 1)
    finally:
        search.cancel()
        await asyncio.gather(search, return_exceptions=True)
    assert result.total == 0
    image_urls = [
        p["image_url"]["url"] for p in fs.embedded_content if p.get("type") == "image_url"
    ]
    assert len(image_urls) == 1
    prefix, data = image_urls[0].split(",", 1)
    assert prefix == "data:image/png;base64"
    assert base64.b64decode(data) == b"\x89PNG\r\n\x1a\n"
    assert fs.retry_values == {"find": 0, "background": 3}

    await service.search(query="search", ctx=ctx)

    assert fs.retry_values == {"find": 0, "background": 3, "search": 0}
    await SearchService(fs, max_retries=None).search(query="background", ctx=ctx)
    assert fs.retry_values["search"] == 3
    assert effective_max_retries(3) == 3

    image_uris = [
        "viking://resources/a.png",
        "viking://resources/b.png",
        "viking://resources/a.png",
    ]
    await service.find(query="arch", image_url=image_uris, ctx=ctx)
    assert [batch[0] for batch in fs.access_batches] == [
        ["viking://resources/cat.png"],
        ["viking://resources/a.png", "viking://resources/b.png"],
    ]
    resolved_urls = [
        p["image_url"]["url"] for p in fs.embedded_content if p.get("type") == "image_url"
    ]
    assert len(resolved_urls) == 3
    assert all(url.startswith("data:image/png;base64,") for url in resolved_urls)


@pytest.mark.asyncio
@pytest.mark.parametrize("operation", ["search", "find", "find_skills"])
async def test_search_operations_reject_system_target_before_vector_access(operation):
    fs = FakeVikingFS()
    fs._get_vector_store = MagicMock(
        side_effect=AssertionError("system target must not reach vector store")
    )
    fs._get_embedder = MagicMock(
        side_effect=AssertionError("system target must not reach embedder")
    )
    service = SearchService(fs)
    ctx = RequestContext(user=UserIdentifier("acc", "user"), role=Role.USER)
    target_uri = "viking://system/memory/memory_templates/custom"

    with pytest.raises(InvalidArgumentError, match="search is not supported"):
        await getattr(service, operation)(query="demo", target_uri=target_uri, ctx=ctx)

    fs._get_vector_store.assert_not_called()
    fs._get_embedder.assert_not_called()
