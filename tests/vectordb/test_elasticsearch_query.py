# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

import pytest
from pydantic import ValidationError

from openviking.storage.vectordb_adapters.elasticsearch.mapping import (
    build_mapping,
    es_similarity,
    vector_dimension,
)
from openviking.storage.vectordb_adapters.elasticsearch.query import (
    build_query,
    parse_path_scope_depth,
    path_depth,
)
from openviking_cli.utils.config.vectordb_config import (
    ElasticsearchConfig,
    VectorDBBackendConfig,
)

FIELD_TYPES = {
    "uri": "path",
    "context_type": "string",
    "level": "int64",
    "search_tags": "list<string>",
    "updated_at": "date_time",
    "abstract": "string",
    "content": "text",
}


def test_backend_is_accepted_with_defaults():
    config = VectorDBBackendConfig(
        backend="elasticsearch", dimension=1024, elasticsearch=ElasticsearchConfig()
    )
    assert config.backend == "elasticsearch"
    assert config.elasticsearch.hosts == ["http://127.0.0.1:9200"]
    assert config.elasticsearch.index_type == "bbq_hnsw"
    assert config.elasticsearch.refresh == "wait_for"


def test_default_index_type_does_not_need_a_resolved_dimension():
    # ``dimension`` is normally filled in from the embedding config later, so an
    # unresolved (0) dimension must not trip the bbq floor at load time.
    config = VectorDBBackendConfig(backend="elasticsearch", elasticsearch=ElasticsearchConfig())
    assert config.dimension == 0
    assert config.elasticsearch.index_type == "bbq_hnsw"
    with pytest.raises(ValidationError, match="use 'hnsw' or 'flat'"):
        VectorDBBackendConfig(
            backend="elasticsearch",
            dimension=32,
            elasticsearch=ElasticsearchConfig(),
        )


def test_backend_requires_a_host_with_scheme():
    with pytest.raises(ValidationError, match="scheme"):
        VectorDBBackendConfig(
            backend="elasticsearch", elasticsearch=ElasticsearchConfig(hosts=["localhost:9200"])
        )
    with pytest.raises(ValidationError, match="at least one host"):
        VectorDBBackendConfig(
            backend="elasticsearch", elasticsearch=ElasticsearchConfig(hosts=["  "])
        )


def test_auth_must_be_unambiguous():
    with pytest.raises(ValidationError, match="not both"):
        ElasticsearchConfig(username="u", password="p", api_key="k")
    with pytest.raises(ValidationError, match="both username and password"):
        ElasticsearchConfig(username="u")


def test_distance_sparse_and_dimension_are_validated():
    with pytest.raises(ValidationError, match="requires 'elasticsearch' config"):
        VectorDBBackendConfig(backend="elasticsearch")
    with pytest.raises(ValidationError, match="distance_metric"):
        VectorDBBackendConfig(
            backend="elasticsearch",
            distance_metric="l1",
            elasticsearch=ElasticsearchConfig(),
        )
    with pytest.raises(ValidationError, match="sparse_weight"):
        VectorDBBackendConfig(
            backend="elasticsearch",
            sparse_weight=0.3,
            elasticsearch=ElasticsearchConfig(),
        )
    with pytest.raises(ValidationError, match="4096"):
        VectorDBBackendConfig(
            backend="elasticsearch",
            dimension=8192,
            elasticsearch=ElasticsearchConfig(),
        )


def test_hnsw_parameters_must_be_coherent():
    with pytest.raises(ValidationError, match="ef_construction"):
        ElasticsearchConfig(m=32, ef_construction=16)


def test_num_candidates_bounds_are_validated():
    for bad in (0, 10001):
        with pytest.raises(ValidationError, match="num_candidates"):
            ElasticsearchConfig(num_candidates=bad)
    assert ElasticsearchConfig(num_candidates=256).num_candidates == 256
    assert ElasticsearchConfig().num_candidates is None


def test_flat_index_accepts_dimensions_beyond_hnsw_defaults():
    config = VectorDBBackendConfig(
        backend="elasticsearch",
        dimension=4096,
        elasticsearch=ElasticsearchConfig(index_type="flat"),
    )
    assert config.elasticsearch.index_type == "flat"


def test_similarity_names_follow_elasticsearch():
    assert es_similarity("cosine") == "cosine"
    assert es_similarity("ip") == "dot_product"
    assert es_similarity("l2") == "l2_norm"
    with pytest.raises(ValueError):
        es_similarity("l1")


def test_mapping_maps_every_schema_field_and_skips_sparse():
    fields = [
        {"FieldName": "id", "FieldType": "string", "IsPrimaryKey": True},
        {"FieldName": "uri", "FieldType": "path"},
        {"FieldName": "level", "FieldType": "int64"},
        {"FieldName": "search_tags", "FieldType": "list<string>"},
        {"FieldName": "updated_at", "FieldType": "date_time"},
        {"FieldName": "content", "FieldType": "text"},
        {"FieldName": "vector", "FieldType": "vector", "Dim": 8},
        {"FieldName": "sparse_vector", "FieldType": "sparse_vector"},
    ]
    body = build_mapping(
        fields=fields,
        distance="cosine",
        index_type="hnsw",
        m=16,
        ef_construction=100,
        number_of_shards=2,
        number_of_replicas=1,
    )
    properties = body["mappings"]["properties"]
    assert body["settings"] == {"number_of_shards": 2, "number_of_replicas": 1}
    assert body["mappings"]["dynamic"] == "false"
    assert properties["vector"]["type"] == "dense_vector"
    assert properties["vector"]["dims"] == 8
    assert properties["vector"]["index"] is True
    assert properties["vector"]["similarity"] == "cosine"
    assert properties["vector"]["index_options"] == {
        "type": "hnsw",
        "m": 16,
        "ef_construction": 100,
    }
    assert properties["content"] == {"type": "text", "analyzer": "standard"}
    assert properties["search_tags"]["type"] == "keyword"
    assert properties["updated_at"]["format"] == "strict_date_optional_time||epoch_millis"
    assert properties["_ov_uri_depth"] == {"type": "long"}
    assert "sparse_vector" not in properties


def test_flat_mapping_writes_the_flat_index_type_and_skips_graph_options():
    body = build_mapping(
        fields=[{"FieldName": "vector", "FieldType": "vector", "Dim": 4}],
        distance="ip",
        index_type="flat",
        m=16,
        ef_construction=100,
        number_of_shards=1,
        number_of_replicas=0,
    )
    vector = body["mappings"]["properties"]["vector"]
    assert vector["index"] is True
    assert vector["similarity"] == "dot_product"
    # Elasticsearch rejects m/ef_construction on a flat index.
    assert vector["index_options"] == {"type": "flat"}


@pytest.mark.parametrize("index_type", ["hnsw", "int8_hnsw", "bbq_hnsw"])
def test_graph_index_types_carry_the_build_parameters(index_type):
    body = build_mapping(
        fields=[{"FieldName": "vector", "FieldType": "vector", "Dim": 128}],
        distance="cosine",
        index_type=index_type,
        m=24,
        ef_construction=200,
        number_of_shards=1,
        number_of_replicas=0,
    )
    vector = body["mappings"]["properties"]["vector"]
    assert vector["index"] is True
    assert vector["similarity"] == "cosine"
    assert vector["index_options"] == {
        "type": index_type,
        "m": 24,
        "ef_construction": 200,
    }


def _mapping(*, index_type: str, dim: int) -> dict:
    return build_mapping(
        fields=[{"FieldName": "vector", "FieldType": "vector", "Dim": dim}],
        distance="cosine",
        index_type=index_type,
        m=16,
        ef_construction=100,
        number_of_shards=1,
        number_of_replicas=0,
    )


@pytest.mark.parametrize("index_type", ["bbq_hnsw"])
def test_bbq_quantization_needs_sixty_four_dimensions(index_type):
    for dim, ok in ((63, False), (64, True)):
        if ok:
            vector = _mapping(index_type=index_type, dim=dim)["mappings"]["properties"]["vector"]
            assert vector["index_options"]["type"] == index_type
        else:
            with pytest.raises(ValueError, match="at least 64"):
                _mapping(index_type=index_type, dim=dim)


def test_unknown_index_type_is_rejected():
    with pytest.raises(ValueError, match="Unsupported Elasticsearch index_type"):
        build_mapping(
            fields=[{"FieldName": "vector", "FieldType": "vector", "Dim": 4}],
            distance="cosine",
            index_type="int4_hnsw",
            m=16,
            ef_construction=100,
            number_of_shards=1,
            number_of_replicas=0,
        )


def test_index_type_values_are_the_supported_ones():
    for value in ["bbq_hnsw", "int8_hnsw", "hnsw", "flat"]:
        assert ElasticsearchConfig(index_type=value).index_type == value
    for unsupported in ["int4_hnsw", "bbq_flat", "none", "ivf_flat"]:
        with pytest.raises(ValidationError, match="index_type"):
            ElasticsearchConfig(index_type=unsupported)


def test_bbq_dimension_rule_applies_to_the_backend_config():
    with pytest.raises(ValidationError, match="at least 64 dimensions"):
        VectorDBBackendConfig(
            backend="elasticsearch",
            dimension=32,
            elasticsearch=ElasticsearchConfig(index_type="bbq_hnsw"),
        )
    config = VectorDBBackendConfig(
        backend="elasticsearch",
        dimension=64,
        elasticsearch=ElasticsearchConfig(index_type="bbq_hnsw"),
    )
    assert config.elasticsearch.index_type == "bbq_hnsw"
    # hnsw/flat have no dimension floor.
    assert (
        VectorDBBackendConfig(
            backend="elasticsearch",
            dimension=8,
            elasticsearch=ElasticsearchConfig(index_type="hnsw"),
        ).elasticsearch.index_type
        == "hnsw"
    )


def test_mapping_rejects_impossible_dimensions():
    assert vector_dimension([{"FieldName": "vector", "FieldType": "vector"}]) == 0
    with pytest.raises(ValueError, match="4096"):
        build_mapping(
            fields=[{"FieldName": "vector", "FieldType": "vector", "Dim": 4097}],
            distance="cosine",
            index_type="hnsw",
            m=16,
            ef_construction=100,
            number_of_shards=1,
            number_of_replicas=0,
        )


def test_path_depth_helpers():
    assert path_depth("viking://resources/a/b.md") == 3
    assert path_depth("/") == 0
    assert parse_path_scope_depth("-d=2") == 2
    assert parse_path_scope_depth("-d=-1") == -1
    assert parse_path_scope_depth("") is None


def test_exact_path_scope_becomes_term():
    query = build_query(
        {"op": "must", "field": "uri", "conds": ["/resources/a"], "para": "-d=0"},
        field_types=FIELD_TYPES,
    )
    assert query == {"term": {"uri": "/resources/a"}}


def test_depth_limited_path_scope_uses_derived_depth():
    query = build_query(
        {"op": "must", "field": "uri", "conds": ["/resources/a"], "para": "-d=2"},
        field_types=FIELD_TYPES,
    )
    should = query["bool"]["should"]
    assert should[0] == {"term": {"uri": "/resources/a"}}
    inner = should[1]["bool"]["must"]
    assert inner[0] == {"prefix": {"uri": "/resources/a/"}}
    assert inner[1] == {"range": {"_ov_uri_depth": {"lte": 4}}}


def test_unbounded_path_scope_has_no_depth_range():
    query = build_query(
        {"op": "must", "field": "uri", "conds": ["/"], "para": "-d=-1"},
        field_types=FIELD_TYPES,
    )
    assert query["bool"]["should"] == [
        {"term": {"uri": "/"}},
        {"prefix": {"uri": "/"}},
    ]


def test_must_not_requires_the_field_like_sql_null_semantics():
    query = build_query(
        {"op": "must_not", "field": "acl_mode", "conds": ["inherit", "restricted"]},
        field_types=FIELD_TYPES,
    )
    assert query["bool"]["must"] == [{"exists": {"field": "acl_mode"}}]
    assert query["bool"]["must_not"] == [{"terms": {"acl_mode": ["inherit", "restricted"]}}]


def test_empty_or_matches_nothing_and_empty_and_matches_all():
    assert build_query({"op": "or", "conds": []}, field_types=FIELD_TYPES) == {"match_none": {}}
    assert build_query({"op": "and", "conds": []}, field_types=FIELD_TYPES) == {"match_all": {}}
    assert build_query({"op": "must", "field": "uri", "conds": []}, field_types=FIELD_TYPES) == {
        "match_none": {}
    }
    assert build_query(
        {"op": "must_not", "field": "uri", "conds": []}, field_types=FIELD_TYPES
    ) == {"match_all": {}}


def test_nested_boolean_filters_keep_structure():
    query = build_query(
        {
            "op": "or",
            "conds": [
                {"op": "must", "field": "context_type", "conds": ["resource"]},
                {
                    "op": "and",
                    "conds": [
                        {"op": "must", "field": "level", "conds": [2]},
                        {"op": "range", "field": "updated_at", "gte": "2026-01-01T00:00:00Z"},
                    ],
                },
            ],
        },
        field_types=FIELD_TYPES,
    )
    should = query["bool"]["should"]
    assert should[0] == {"terms": {"context_type": ["resource"]}}
    assert should[1]["bool"]["must"][0] == {"terms": {"level": [2]}}
    assert should[1]["bool"]["must"][1]["range"]["updated_at"]["gte"].startswith("2026-01-01")


def test_array_fields_match_any_element():
    query = build_query(
        {"op": "must", "field": "search_tags", "conds": ["a", "b"]},
        field_types=FIELD_TYPES,
    )
    assert query == {"terms": {"search_tags": ["a", "b"]}}


def test_contains_is_a_wildcard_on_keyword_fields():
    query = build_query(
        {"op": "contains", "field": "abstract", "substring": "100%_o*f"},
        field_types=FIELD_TYPES,
    )
    assert query == {"wildcard": {"abstract": {"value": "*100%_o\\*f*"}}}


def test_contains_on_analyzed_text_is_rejected():
    with pytest.raises(NotImplementedError, match="analyzed text"):
        build_query(
            {"op": "contains", "field": "content", "substring": "abc"},
            field_types=FIELD_TYPES,
        )


def test_unknown_operator_is_rejected():
    with pytest.raises(NotImplementedError, match="regex"):
        build_query({"op": "regex", "field": "abstract"}, field_types=FIELD_TYPES)
