# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

import pytest

from openviking.storage.expr import And, Eq, PathScope
from openviking.storage.vectordb_adapters.elasticsearch.client import ElasticsearchClient
from openviking.storage.vectordb_adapters.elasticsearch_adapter import (
    ElasticsearchCollectionAdapter,
    es_index_name,
)
from openviking_cli.exceptions import ResourceExhaustedError, UnimplementedError
from openviking_cli.utils.config.vectordb_config import (
    ElasticsearchConfig,
    VectorDBBackendConfig,
)
from tests.vectordb.fake_elasticsearch import FakeElasticsearch

DIM = 4
SCHEMA = {
    "CollectionName": "context",
    "Description": "test",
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
        {"FieldName": "sparse_vector", "FieldType": "sparse_vector"},
    ],
    "ScalarIndex": ["uri", "context_type", "level", "updated_at", "search_tags"],
    "FullText": [{"Field": "content", "Analyzer": {"Tokenizer": "standard"}}],
}


def make_adapter(
    fake: FakeElasticsearch,
    *,
    name: str = "ctx_test",
    dim: int = DIM,
    index_type: str = "hnsw",
    elasticsearch: ElasticsearchConfig | None = None,
    **config_kwargs,
) -> ElasticsearchCollectionAdapter:
    # ``index_type`` defaults to hnsw here so the small-dimension schema below
    # works; the library default (bbq_hnsw) has its own tests.
    config = VectorDBBackendConfig(
        backend="elasticsearch",
        name=name,
        dimension=dim,
        elasticsearch=elasticsearch
        or ElasticsearchConfig(hosts=["http://es:9200"], index_type=index_type),
        **config_kwargs,
    )
    client = ElasticsearchClient(config.elasticsearch.hosts, transport=fake.transport())
    client.check_version()
    return ElasticsearchCollectionAdapter(
        collection_name=name,
        config=config.elasticsearch,
        index_name=config.index_name or "default",
        distance_metric=config.distance_metric,
        client=client,
    )


def schema_with_dim(dim: int = DIM) -> dict:
    return {
        **SCHEMA,
        "Fields": [
            {**field, "Dim": dim} if field["FieldName"] == "vector" else field
            for field in SCHEMA["Fields"]
        ],
    }


def created_adapter(
    fake: FakeElasticsearch, *, dim: int = DIM, schema: dict | None = None, **kwargs
) -> ElasticsearchCollectionAdapter:
    adapter = make_adapter(fake, dim=dim, **kwargs)
    assert adapter.create_collection(
        adapter.collection_name,
        schema if schema is not None else schema_with_dim(dim),
        distance=adapter._distance_metric,
        sparse_weight=0.0,
        index_name="default",
    )
    return adapter


def records(dim: int = DIM):
    def vector(*head: float) -> list[float]:
        return [*head, *([0.0] * (dim - len(head)))]

    return [
        {
            "id": "r1",
            "uri": "viking://resources/a/one.md",
            "context_type": "resource",
            "level": 2,
            "updated_at": "2026-01-01T00:00:00Z",
            "abstract": "alpha document",
            "search_tags": ["docs", "alpha"],
            "content": "the quick brown fox jumps",
            "vector": vector(1.0),
        },
        {
            "id": "r2",
            "uri": "viking://resources/a/deep/two.md",
            "context_type": "resource",
            "level": 2,
            "updated_at": "2026-02-01T00:00:00Z",
            "abstract": "beta document",
            "search_tags": ["docs"],
            "content": "a lazy dog sleeps",
            "vector": vector(0.0, 1.0),
        },
        {
            "id": "r3",
            "uri": "viking://memories/three.md",
            "context_type": "memory",
            "level": 0,
            "abstract": "gamma note",
            "search_tags": [],
            "content": "brown bear",
            "vector": vector(0.7, 0.7),
        },
    ]


def test_index_name_validation():
    assert es_index_name("context_v2") == "context_v2"
    for bad in ["Context", "_context", "con/text", "con text", "context:x"]:
        with pytest.raises(ValueError):
            es_index_name(bad)


def test_create_round_trip_and_drop():
    fake = FakeElasticsearch()
    adapter = created_adapter(fake)
    assert adapter.collection_exists()
    assert "ctx_test" in fake.indices
    meta = adapter.get_collection_info()
    assert meta["CollectionName"] == "ctx_test"
    assert meta["Description"] == "test"
    index_meta = adapter.get_collection().get_index_meta_data("default")
    assert index_meta["VectorIndex"]["IndexType"] == "hnsw"
    assert index_meta["VectorIndex"]["Distance"] == "cosine"
    assert index_meta["build_params"] == {"m": 16, "ef_construction": 100}

    reopened = make_adapter(fake)
    assert reopened.collection_exists()

    assert adapter.drop_collection()
    assert not make_adapter(fake).collection_exists()
    assert "ctx_test" not in fake.indices


def test_create_rejects_sparse_vectors():
    fake = FakeElasticsearch()
    adapter = make_adapter(fake)
    with pytest.raises(NotImplementedError, match="sparse"):
        adapter.create_collection(
            adapter.collection_name,
            SCHEMA,
            distance="cosine",
            sparse_weight=0.5,
            index_name="default",
        )
    assert "ctx_test" not in fake.indices


def test_orphan_index_is_not_adopted():
    fake = FakeElasticsearch()
    fake.indices["ctx_test"] = {"mapping": {}, "docs": {}}
    with pytest.raises(RuntimeError, match="unverified"):
        make_adapter(fake).collection_exists()


def test_schema_update_merges_fields_and_extends_the_mapping():
    fake = FakeElasticsearch()
    adapter = created_adapter(fake)
    collection = adapter.get_collection()
    collection.update(fields=[{"FieldName": "md5", "FieldType": "string"}])
    meta = adapter.get_collection_info()
    names = [field["FieldName"] for field in meta["Fields"]]
    assert "md5" in names
    assert "uri" in names
    assert fake.indices["ctx_test"]["mapping"]["properties"]["md5"] == {"type": "keyword"}

    with pytest.raises(ValueError, match="changing existing field types"):
        collection.update(fields=[{"FieldName": "level", "FieldType": "string"}])
    with pytest.raises(ValueError, match="adding vector fields"):
        collection.update(fields=[{"FieldName": "other_vector", "FieldType": "vector", "Dim": 4}])


def test_dropping_an_orphan_index_is_explicit():
    fake = FakeElasticsearch()
    fake.indices["ctx_test"] = {"mapping": {}, "docs": {}}
    adapter = make_adapter(fake)
    assert adapter.drop_collection()
    assert "ctx_test" not in fake.indices


def test_upsert_fetch_count_and_delete():
    fake = FakeElasticsearch()
    adapter = created_adapter(fake)
    assert adapter.upsert(records()) == ["r1", "r2", "r3"]
    assert adapter.count() == 3
    assert adapter.count(Eq("context_type", "resource")) == 2

    fetched = adapter.get(["r1", "missing"])
    assert [record["id"] for record in fetched] == ["r1"]
    assert fetched[0]["uri"] == "viking://resources/a/one.md"
    assert "_ov_uri_depth" not in fetched[0]

    assert adapter.delete(ids=["r2"]) == 1
    assert adapter.count() == 2
    adapter.clear()
    assert adapter.count() == 0


def test_vector_search_scores_and_path_scope():
    fake = FakeElasticsearch()
    adapter = created_adapter(fake)
    adapter.upsert(records())

    hits = adapter.query(query_vector=[1.0, 0.0, 0.0, 0.0], limit=3)
    assert [hit["id"] for hit in hits] == ["r1", "r3", "r2"]
    assert hits[0]["_score"] == pytest.approx(1.0)
    # knn returns Elasticsearch's transformed score, (1 + cosine) / 2.
    assert hits[1]["_score"] == pytest.approx(0.8536, abs=1e-3)
    assert "knn" in fake.searches[-1]

    # Depth 0 matches the node itself; a record only exists per file here, so
    # an exact file URI is the meaningful case.
    scoped = adapter.query(
        query_vector=[1.0, 0.0, 0.0, 0.0],
        filter=PathScope("uri", "viking://resources/a/one.md", 0),
        limit=10,
    )
    assert [hit["id"] for hit in scoped] == ["r1"]
    assert (
        adapter.query(
            query_vector=[1.0, 0.0, 0.0, 0.0],
            filter=PathScope("uri", "viking://resources/a", 0),
            limit=10,
        )
        == []
    )

    bounded = adapter.query(
        query_vector=[1.0, 0.0, 0.0, 0.0],
        filter=PathScope("uri", "viking://resources", 2),
        limit=10,
    )
    assert [hit["id"] for hit in bounded] == ["r1"]

    unbounded = adapter.query(
        query_vector=[1.0, 0.0, 0.0, 0.0],
        filter=PathScope("uri", "viking://resources", -1),
        limit=10,
    )
    assert sorted(hit["id"] for hit in unbounded) == ["r1", "r2"]


def test_relational_filter_with_or_and_range():
    fake = FakeElasticsearch()
    adapter = created_adapter(fake)
    adapter.upsert(records())

    hits = adapter.query(
        query_vector=[1.0, 0.0, 0.0, 0.0],
        filter=And([Eq("level", 2), Eq("context_type", "resource")]),
        limit=10,
    )
    assert sorted(hit["id"] for hit in hits) == ["r1", "r2"]

    hits = adapter.query(
        query_vector=[1.0, 0.0, 0.0, 0.0],
        filter={"op": "range", "field": "updated_at", "gte": "2026-01-15T00:00:00Z"},
        limit=10,
    )
    assert [hit["id"] for hit in hits] == ["r2"]


def test_scalar_search_keeps_missing_values_last():
    fake = FakeElasticsearch()
    adapter = created_adapter(fake)
    adapter.upsert(records())
    hits = adapter.query(order_by="updated_at", order_desc=False, limit=10)
    assert [hit["id"] for hit in hits] == ["r1", "r2", "r3"]


def test_keyword_search_uses_content_bm25():
    fake = FakeElasticsearch()
    adapter = created_adapter(fake)
    adapter.upsert(records())
    hits = adapter.search_by_keywords(query="brown fox", limit=10)
    assert [hit["id"] for hit in hits][0] == "r1"
    assert [hit["id"] for hit in adapter.search_by_keywords(query="fox", limit=10)] == ["r1"]
    with pytest.raises(ValueError, match="content field"):
        adapter.search_by_keywords(query="brown", fields=["abstract"])
    with pytest.raises(ValueError, match="bm25_k1"):
        adapter.search_by_keywords(query="brown", bm25_k1=1.2)
    with pytest.raises(ValueError, match="mode"):
        adapter.search_by_keywords(query="brown", mode="phrase")


def test_grouped_aggregate_applies_count_conditions():
    fake = FakeElasticsearch()
    adapter = created_adapter(fake)
    adapter.upsert(records())
    grouped = adapter.get_collection().aggregate_data("default", op="count", field="context_type")
    assert grouped.agg == {"resource": 2, "memory": 1}
    filtered = adapter.get_collection().aggregate_data(
        "default", op="count", field="context_type", cond={"gte": 2}
    )
    assert filtered.agg == {"resource": 2}


def test_update_data_preserves_untouched_fields():
    fake = FakeElasticsearch()
    adapter = created_adapter(fake)
    adapter.upsert(records())
    adapter.update_data([{"id": "r1", "abstract": "renamed"}])
    record = adapter.get(["r1"])[0]
    assert record["abstract"] == "renamed"
    assert record["uri"] == "viking://resources/a/one.md"
    # Updating a missing document is a no-op, as in the SQL backends.
    assert adapter.update_data([{"id": "nope", "abstract": "x"}]) == ["nope"]


def test_missing_vector_is_allowed_but_unrankable():
    fake = FakeElasticsearch()
    adapter = created_adapter(fake)
    adapter.upsert([{"id": "zero", "uri": "viking://zero.md", "vector": [0.0, 0.0, 0.0, 0.0]}])
    assert adapter.get(["zero"])[0]["uri"] == "viking://zero.md"
    assert "vector" not in adapter.get(["zero"])[0]
    assert adapter.query(query_vector=[1.0, 0.0, 0.0, 0.0], limit=10) == []


def test_vector_dimension_and_value_validation():
    fake = FakeElasticsearch()
    adapter = created_adapter(fake)
    with pytest.raises(ValueError, match="dimension mismatch"):
        adapter.upsert([{"id": "x", "vector": [1.0, 0.0]}])
    with pytest.raises(ValueError, match="dimension mismatch"):
        adapter.query(query_vector=[1.0, 0.0], limit=1)


def test_advanced_ranking_and_sparse_queries_are_refused():
    fake = FakeElasticsearch()
    adapter = created_adapter(fake)
    assert adapter.supports_event_time_decay is False
    collection = adapter.get_collection()
    with pytest.raises(UnimplementedError, match="sparse"):
        collection.search_by_vector("default", dense_vector=[1.0, 0, 0, 0], sparse_vector={"a": 1})
    with pytest.raises(UnimplementedError, match="advanced ranking"):
        collection.search_by_vector(
            "default", dense_vector=[1.0, 0, 0, 0], advance={"time_decay": {}}
        )


def test_pagination_beyond_max_result_window_fails():
    fake = FakeElasticsearch()
    adapter = created_adapter(
        fake,
        elasticsearch=ElasticsearchConfig(
            hosts=["http://es:9200"], index_type="hnsw", max_result_window=100
        ),
    )
    adapter.upsert(records())
    with pytest.raises(ResourceExhaustedError, match="max_result_window"):
        adapter.query(query_vector=[1.0, 0, 0, 0], limit=100, offset=50)


def test_reloaded_adapter_rejects_changed_index_type():
    fake = FakeElasticsearch()
    created_adapter(fake)
    with pytest.raises(ValueError, match="index_type differs"):
        make_adapter(
            fake,
            elasticsearch=ElasticsearchConfig(hosts=["http://es:9200"], index_type="flat"),
        ).collection_exists()


@pytest.mark.parametrize("version", ["7.16.3", "7.17.12", "8.0.0", "8.19.0", "9.0.0", "10.0.0"])
def test_supported_server_versions(version):
    fake = FakeElasticsearch(version=version)
    client = ElasticsearchClient(["http://es:9200"], transport=fake.transport())
    supported = version not in {"7.16.3", "7.17.12", "10.0.0"}
    if not supported:
        with pytest.raises(RuntimeError, match="8.0 through 9"):
            client.check_version()
        return
    assert client.check_version() == tuple(int(part) for part in version.split(".")[:2])


@pytest.mark.parametrize("version", ["8.19.0", "9.0.0"])
def test_native_knn_filters_inside_the_graph_walk(version):
    fake = FakeElasticsearch(version=version)
    adapter = created_adapter(fake)
    adapter.upsert(records())

    # r3 is the least similar record but the only memory, so the page is only
    # full when the filter runs before the candidate list is cut.
    hits = adapter.query(
        query_vector=[0.0, 1.0, 0.0, 0.0],
        filter=Eq("context_type", "memory"),
        limit=1,
    )
    assert [hit["id"] for hit in hits] == ["r3"]
    body = fake.searches[-1]
    assert body["knn"]["filter"] == {"terms": {"context_type": ["memory"]}}
    assert body["knn"]["k"] == 1
    assert body["knn"]["num_candidates"] >= body["knn"]["k"]
    assert "query" not in body
    # 8.0+ returns Elasticsearch's transformed score, not the raw similarity:
    # (1 + cosine) / 2 for a cosine mapping.
    assert hits[0]["_score"] == pytest.approx(0.8536, abs=1e-3)


def test_knn_pagination_requests_a_page_sized_k_and_slices_locally():
    fake = FakeElasticsearch(version="9.0.0")
    adapter = created_adapter(fake)
    adapter.upsert(records())
    page = adapter.query(query_vector=[1.0, 0.0, 0.0, 0.0], limit=1, offset=1)
    assert [hit["id"] for hit in page] == ["r3"]
    body = fake.searches[-1]
    assert body["knn"]["k"] == 2
    assert body["size"] == 2


def test_num_candidates_is_configurable():
    fake = FakeElasticsearch(version="9.0.0")
    adapter = created_adapter(
        fake,
        elasticsearch=ElasticsearchConfig(
            hosts=["http://es:9200"], index_type="hnsw", num_candidates=64
        ),
    )
    adapter.upsert(records())
    adapter.query(query_vector=[1.0, 0.0, 0.0, 0.0], limit=2)
    assert fake.searches[-1]["knn"]["num_candidates"] == 64


def test_flat_index_type_creates_a_searchable_flat_field():
    fake = FakeElasticsearch(version="9.0.0")
    adapter = created_adapter(
        fake, elasticsearch=ElasticsearchConfig(hosts=["http://es:9200"], index_type="flat")
    )
    adapter.upsert(records())
    vector = fake.indices["ctx_test"]["mapping"]["properties"]["vector"]
    assert vector["index"] is True
    assert vector["similarity"] == "cosine"
    assert vector["index_options"] == {"type": "flat"}
    index_meta = adapter.get_collection().get_index_meta_data("default")
    assert index_meta["VectorIndex"]["IndexType"] == "flat"
    assert index_meta["build_params"] == {}

    hits = adapter.query(query_vector=[1.0, 0.0, 0.0, 0.0], limit=3)
    assert [hit["id"] for hit in hits] == ["r1", "r3", "r2"]
    # A flat index still answers the knn search; it just does so exactly.
    assert "knn" in fake.searches[-1]
    assert "query" not in fake.searches[-1]
    assert hits[0]["_score"] == pytest.approx(1.0)
    assert hits[1]["_score"] == pytest.approx(0.8536, abs=1e-3)


@pytest.mark.parametrize(
    ("index_type", "server", "dim"),
    [
        ("hnsw", "8.0.0", DIM),
        ("int8_hnsw", "8.12.0", DIM),
        ("int8_hnsw", "9.0.0", DIM),
        ("flat", "8.13.0", DIM),
        ("bbq_hnsw", "8.18.0", 64),
        ("bbq_hnsw", "9.0.0", 64),
    ],
)
def test_every_index_type_round_trips_on_a_supporting_server(index_type, server, dim):
    fake = FakeElasticsearch(version=server)
    adapter = created_adapter(
        fake,
        dim=dim,
        elasticsearch=ElasticsearchConfig(hosts=["http://es:9200"], index_type=index_type),
    )
    mapping = fake.indices["ctx_test"]["mapping"]["properties"]["vector"]
    assert mapping["index_options"]["type"] == index_type
    index_meta = adapter.get_collection().get_index_meta_data("default")
    assert index_meta["VectorIndex"]["IndexType"] == index_type
    expected_build = (
        {"m": 16, "ef_construction": 100} if index_type in {"hnsw", "int8_hnsw", "bbq_hnsw"} else {}
    )
    assert index_meta["build_params"] == expected_build

    adapter.upsert(records(dim))
    hits = adapter.query(query_vector=[1.0, *([0.0] * (dim - 1))], limit=2)
    assert [hit["id"] for hit in hits] == ["r1", "r3"]


@pytest.mark.parametrize(
    ("index_type", "server", "needed", "dim"),
    [
        ("int8_hnsw", "8.11.4", "8.12", DIM),
        ("flat", "8.12.2", "8.13", DIM),
        ("bbq_hnsw", "8.17.1", "8.18", 64),
    ],
)
def test_index_type_of_a_newer_server_is_refused_before_create(index_type, server, needed, dim):
    fake = FakeElasticsearch(version=server)
    adapter = make_adapter(
        fake,
        dim=dim,
        elasticsearch=ElasticsearchConfig(hosts=["http://es:9200"], index_type=index_type),
    )
    with pytest.raises(ValueError, match=rf"{index_type!r} requires server {needed}"):
        adapter.create_collection(
            adapter.collection_name,
            schema_with_dim(dim),
            distance="cosine",
            sparse_weight=0.0,
            index_name="default",
        )
    assert "ctx_test" not in fake.indices


def test_index_type_defaults_to_bbq_hnsw():
    fake = FakeElasticsearch(version="9.0.0")
    # No index_type in the config: the library default applies.
    adapter = created_adapter(
        fake, dim=64, elasticsearch=ElasticsearchConfig(hosts=["http://es:9200"])
    )
    vector = fake.indices["ctx_test"]["mapping"]["properties"]["vector"]
    assert vector["index_options"] == {"type": "bbq_hnsw", "m": 16, "ef_construction": 100}
    adapter.upsert(records(64))
    hits = adapter.query(query_vector=[1.0, *([0.0] * 63)], limit=1)
    assert [hit["id"] for hit in hits] == ["r1"]


def test_bbq_dimension_is_checked_before_the_index_is_created():
    fake = FakeElasticsearch(version="9.0.0")
    adapter = make_adapter(
        fake,
        dim=64,
        elasticsearch=ElasticsearchConfig(hosts=["http://es:9200"], index_type="bbq_hnsw"),
    )
    with pytest.raises(ValueError, match="at least 64"):
        adapter.create_collection(
            adapter.collection_name,
            schema_with_dim(32),
            distance="cosine",
            sparse_weight=0.0,
            index_name="default",
        )
    assert "ctx_test" not in fake.indices


def test_small_dimensions_are_refused_with_a_hint_to_change_the_type():
    fake = FakeElasticsearch(version="9.0.0")
    adapter = make_adapter(
        fake,
        dim=0,
        elasticsearch=ElasticsearchConfig(hosts=["http://es:9200"]),
    )
    with pytest.raises(ValueError, match="use 'hnsw' or 'flat'"):
        adapter.create_collection(
            adapter.collection_name,
            schema_with_dim(32),
            distance="cosine",
            sparse_weight=0.0,
            index_name="default",
        )


def test_probe_capabilities_describe_the_index_type():
    fake = FakeElasticsearch(version="9.0.0")
    quantized = make_adapter(
        fake,
        dim=64,
        elasticsearch=ElasticsearchConfig(hosts=["http://es:9200"], index_type="bbq_hnsw"),
    ).probe_capabilities()
    assert quantized["index_type"] == "bbq_hnsw"
    assert quantized["filtered_knn"] is True
    assert quantized["quantized"] is True

    plain = make_adapter(
        fake, elasticsearch=ElasticsearchConfig(hosts=["http://es:9200"], index_type="hnsw")
    ).probe_capabilities()
    assert plain["filtered_knn"] is True
    assert plain["quantized"] is False
