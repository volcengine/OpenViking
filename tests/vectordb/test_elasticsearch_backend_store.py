# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Exercise the vector store on top of the Elasticsearch adapter.

The in-memory fake replaces the HTTP transport, so the store's create / upsert /
query / fetch / delete path runs without a cluster.
"""

from types import SimpleNamespace

import pytest

from openviking.server.identity import RequestContext, Role
from openviking.storage.collection_schemas import CollectionSchemas
from openviking.storage.vectordb_adapters.elasticsearch.client import ElasticsearchClient
from openviking.storage.vectordb_adapters.elasticsearch_adapter import (
    ElasticsearchCollectionAdapter,
)
from openviking.storage.viking_vector_index_backend import VikingVectorIndexBackend
from openviking_cli.session.user_id import UserIdentifier
from openviking_cli.utils.config.vectordb_config import (
    ElasticsearchConfig,
    VectorDBBackendConfig,
)
from tests.vectordb.fake_elasticsearch import FakeElasticsearch

DIM = 4


class _Resolver:
    def __init__(self, config: VectorDBBackendConfig):
        self._config = config

    async def resolve(self, account_id: str):
        return SimpleNamespace(dedicated_vectordb=False, vectordb=self._config)


@pytest.fixture()
def fake_factory(monkeypatch):
    def _factory(version: str = "9.0.0") -> FakeElasticsearch:
        fake = FakeElasticsearch(version=version)

        def _connect(self):
            client = ElasticsearchClient(self._config.hosts, transport=fake.transport())
            client.check_version()
            return client

        monkeypatch.setattr(ElasticsearchCollectionAdapter, "_connect", _connect)
        return fake

    return _factory


@pytest.mark.asyncio
@pytest.mark.parametrize("version", ["8.19.0", "9.0.0"])
async def test_store_round_trip(fake_factory, version):
    fake_factory(version)
    config = VectorDBBackendConfig(
        backend="elasticsearch",
        name="context",
        dimension=DIM,
        elasticsearch=ElasticsearchConfig(hosts=["http://es:9200"], index_type="hnsw"),
    )
    backend = VikingVectorIndexBackend(config=config)
    backend.set_vector_config_resolver(_Resolver(config))
    ctx = RequestContext(user=UserIdentifier.the_default_user(), role=Role.ROOT)
    try:
        schema = CollectionSchemas.context_collection("context", DIM)
        assert await backend.create_collection("context", schema)
        assert await backend.collection_exists()
        assert (await backend.get_collection_info())["backend"] == "elasticsearch"

        record = {
            "id": "r1",
            "uri": "viking://resources/a/one.md",
            "context_type": "resource",
            "level": 2,
            "updated_at": "2026-01-01T00:00:00Z",
            "abstract": "a",
            "content": "hello world",
            "vector": [1.0, 0.0, 0.0, 0.0],
            "account_id": ctx.account_id,
            "owner_user_id": ctx.user.user_id,
        }
        assert await backend.upsert(record, ctx=ctx) == "r1"
        assert await backend.count(ctx=ctx) == 1

        hits = await backend.query(query_vector=[1.0, 0.0, 0.0, 0.0], limit=5, ctx=ctx)
        assert [hit["id"] for hit in hits] == ["r1"]
        assert hits[0]["_score"] == pytest.approx(1.0)

        fetched = await backend.fetch_by_uri("viking://resources/a/one.md", ctx=ctx)
        # fetch_by_uri returns the store's fixed projection, which has no content.
        assert fetched["abstract"] == "a"
        assert fetched["level"] == 2

        assert await backend.delete(["r1"], ctx=ctx) == 1
        assert await backend.count(ctx=ctx) == 0
    finally:
        await backend.close()
