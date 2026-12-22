# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Integration checks against a real Elasticsearch 8.0+ cluster (9.0 target).

Set ``OPENVIKING_ELASTICSEARCH_HOSTS`` (comma separated) to run these; optional
``OPENVIKING_ELASTICSEARCH_USERNAME`` / ``OPENVIKING_ELASTICSEARCH_PASSWORD``
and ``OPENVIKING_ELASTICSEARCH_API_KEY`` supply credentials.

The index-type cases skip themselves on a cluster that predates the type, so the
same file works against 8.0 through 9.x.
"""

import os
import uuid

import pytest

from openviking.storage.expr import Eq, PathScope
from openviking.storage.vectordb_adapters.elasticsearch.mapping import INDEX_TYPE_MIN_VERSION
from openviking.storage.vectordb_adapters.elasticsearch_adapter import (
    ElasticsearchCollectionAdapter,
)
from openviking_cli.utils.config.vectordb_config import ElasticsearchConfig

pytestmark = pytest.mark.integration

DIM = 4
# bbq quantizes to single bits and needs at least 64 dimensions.
BBQ_DIM = 64
SCHEMA = {
    "CollectionName": "context",
    "Description": "integration",
    "Fields": [
        {"FieldName": "id", "FieldType": "string", "IsPrimaryKey": True},
        {"FieldName": "uri", "FieldType": "path"},
        {"FieldName": "context_type", "FieldType": "string"},
        {"FieldName": "level", "FieldType": "int64"},
        {"FieldName": "updated_at", "FieldType": "date_time"},
        {"FieldName": "abstract", "FieldType": "string"},
        {"FieldName": "search_tags", "FieldType": "list<string>"},
        {"FieldName": "content", "FieldType": "text"},
        {"FieldName": "vector", "FieldType": "vector", "Dim": DIM},
    ],
    "ScalarIndex": ["uri", "context_type", "level", "updated_at", "search_tags"],
    "FullText": [{"Field": "content", "Tokenizer": "standard"}],
}

INDEX_TYPES = list(INDEX_TYPE_MIN_VERSION)


def _config() -> ElasticsearchConfig:
    raw_hosts = os.getenv("OPENVIKING_ELASTICSEARCH_HOSTS")
    if not raw_hosts:
        pytest.skip("OPENVIKING_ELASTICSEARCH_HOSTS is not configured")
    return ElasticsearchConfig(
        hosts=[host.strip() for host in raw_hosts.split(",") if host.strip()],
        username=os.getenv("OPENVIKING_ELASTICSEARCH_USERNAME"),
        password=os.getenv("OPENVIKING_ELASTICSEARCH_PASSWORD"),
        api_key=os.getenv("OPENVIKING_ELASTICSEARCH_API_KEY"),
        refresh="wait_for",
    )


def _adapter(index_type: str = "hnsw") -> ElasticsearchCollectionAdapter:
    config = _config()
    config.index_type = index_type
    return ElasticsearchCollectionAdapter(
        collection_name=f"ov_it_{uuid.uuid4().hex[:8]}",
        config=config,
        index_name="default",
        distance_metric="cosine",
    )


def _schema(dim: int = DIM) -> dict:
    return {
        **SCHEMA,
        "Fields": [
            {**field, "Dim": dim} if field["FieldName"] == "vector" else field
            for field in SCHEMA["Fields"]
        ],
    }


def _records(dim: int = DIM) -> list[dict]:
    def vector(*head: float) -> list[float]:
        return [*head, *([0.0] * (dim - len(head)))]

    return [
        {
            "id": "r1",
            "uri": "viking://resources/a/one.md",
            "context_type": "resource",
            "level": 2,
            "updated_at": "2026-01-01T00:00:00Z",
            "abstract": "alpha",
            "search_tags": ["docs"],
            "content": "the quick brown fox",
            "vector": vector(1.0),
        },
        {
            "id": "r2",
            "uri": "viking://resources/a/deep/two.md",
            "context_type": "resource",
            "level": 2,
            "updated_at": "2026-02-01T00:00:00Z",
            "abstract": "beta",
            "search_tags": [],
            "content": "a lazy dog",
            "vector": vector(0.0, 1.0),
        },
    ]


@pytest.mark.parametrize("index_type", INDEX_TYPES)
def test_collection_round_trip(index_type):
    adapter = _adapter(index_type)
    version = adapter._client.server_version
    minimum = INDEX_TYPE_MIN_VERSION.get(index_type)
    if minimum and version and version < minimum:
        pytest.skip(f"cluster {version[0]}.{version[1]} predates index_type {index_type}")
    dim = BBQ_DIM if index_type.startswith("bbq_") else DIM
    name = adapter.collection_name
    try:
        assert adapter.create_collection(
            name,
            _schema(dim),
            distance="cosine",
            sparse_weight=0.0,
            index_name="default",
        )
        adapter.upsert(_records(dim))
        assert adapter.count() == 2

        hits = adapter.query(query_vector=[1.0, *([0.0] * (dim - 1))], limit=2)
        assert [hit["id"] for hit in hits] == ["r1", "r2"]

        scoped = adapter.query(
            query_vector=[1.0, *([0.0] * (dim - 1))],
            filter=PathScope("uri", "viking://resources", 2),
            limit=10,
        )
        assert [hit["id"] for hit in scoped] == ["r1"]

        assert adapter.count(Eq("context_type", "resource")) == 2
        assert [hit["id"] for hit in adapter.search_by_keywords(query="fox", limit=5)] == ["r1"]

        adapter.delete(ids=["r2"])
        assert adapter.count() == 1
    finally:
        adapter.drop_collection()


def test_reopen_uses_persisted_metadata():
    adapter = _adapter("hnsw")
    name = adapter.collection_name
    try:
        adapter.create_collection(
            name, SCHEMA, distance="cosine", sparse_weight=0.0, index_name="default"
        )
        adapter.upsert([{"id": "r1", "uri": "viking://one.md", "vector": [1.0, 0.0, 0.0, 0.0]}])
        reopened = _adapter("hnsw")
        reopened._collection_name = name
        assert reopened.collection_exists()
        assert reopened.count() == 1
    finally:
        adapter.drop_collection()
