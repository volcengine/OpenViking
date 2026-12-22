# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Collection schema to Elasticsearch mapping.

Elasticsearch fixes a field's type when an index is created, and a
``dense_vector`` field's similarity and ANN parameters are part of the mapping.
OpenViking therefore maps the whole schema up front instead of doing per-field
index management later.
"""

from __future__ import annotations

from typing import Any

# Published dense_vector limit: Elasticsearch rejects dimensions above 4096,
# and cosine/dot_product similarities require float vectors.
MAX_VECTOR_DIMENSION = 4096

# Every ``index_options.type`` this backend writes, with the server version that
# first accepts it. An older cluster rejects the mapping outright, so the adapter
# checks the connected version before creating the index.
INDEX_TYPE_MIN_VERSION: dict[str, tuple[int, int]] = {
    "hnsw": (8, 0),
    "int8_hnsw": (8, 12),
    "flat": (8, 13),
    "bbq_hnsw": (8, 18),
}

# Only the HNSW index types build a graph, so only they take ``m`` and
# ``ef_construction``; Elasticsearch rejects those keys on a flat index.
GRAPH_INDEX_TYPES = frozenset({"hnsw", "int8_hnsw", "bbq_hnsw"})
QUANTIZED_INDEX_TYPES = frozenset({"int8_hnsw", "bbq_hnsw"})

# bbq quantizes each dimension to one bit and rejects smaller vectors.
BBQ_MIN_DIMENSION = 64

# A path depth is derived so depth-bounded PathScope filters become a plain
# numeric range instead of a per-document script.
URI_DEPTH_FIELD = "_ov_uri_depth"

_SIMILARITY = {
    "cosine": "cosine",
    "l2": "l2_norm",
    "ip": "dot_product",
}


def es_similarity(distance: str) -> str:
    try:
        return _SIMILARITY[distance]
    except KeyError as error:
        raise ValueError(
            f"Elasticsearch dense_vector supports cosine, l2 and ip, got {distance!r}"
        ) from error


def _field_mapping(field: dict[str, Any]) -> dict[str, Any] | None:
    field_type = field.get("FieldType") or field.get("field_type") or field.get("type")
    if field_type == "string":
        return {"type": "keyword"}
    if field_type == "path":
        return {"type": "keyword", "ignore_above": 4096}
    if field_type == "text":
        return {"type": "text", "analyzer": "standard"}
    if field_type == "list<string>":
        return {"type": "keyword", "ignore_above": 4096}
    if field_type == "int64":
        return {"type": "long"}
    if field_type == "date_time":
        # OpenViking writes ISO-8601 UTC strings; epoch milliseconds are also
        # accepted so imports from another backend need no rewriting.
        return {
            "type": "date",
            "format": "strict_date_optional_time||epoch_millis",
        }
    return None


def validate_index_type(index_type: str, dim: int) -> str:
    """Reject an index type the collection mapping cannot carry.

    The bbq dimension limit is Elasticsearch's own, so failing here turns a
    rejected ``PUT <index>`` into a message that names the limit.
    """
    if index_type not in INDEX_TYPE_MIN_VERSION:
        supported = ", ".join(INDEX_TYPE_MIN_VERSION)
        raise ValueError(f"Unsupported Elasticsearch index_type {index_type!r}; use {supported}")
    if index_type.startswith("bbq_") and dim < BBQ_MIN_DIMENSION:
        raise ValueError(
            f"Elasticsearch index_type {index_type!r} needs at least {BBQ_MIN_DIMENSION} "
            f"vector dimensions, got {dim}; use 'hnsw' or 'flat' for smaller vectors"
        )
    return index_type


def vector_dimension(fields: list[dict[str, Any]]) -> int:
    for field in fields:
        field_type = field.get("FieldType") or field.get("field_type") or field.get("type")
        if field_type != "vector":
            continue
        dim = field.get("Dim") or field.get("Dimension") or field.get("dimension") or 0
        return int(dim)
    return 0


def field_properties(fields: list[dict[str, Any]]) -> dict[str, Any]:
    """Map schema fields that can be added to an existing index.

    ``dense_vector`` fields are excluded: Elasticsearch cannot change a vector
    field's dimensions, similarity or ANN options after creation.
    """
    properties: dict[str, Any] = {}
    for field in fields:
        name = field.get("FieldName") or field.get("field_name") or field.get("name")
        if not name:
            continue
        field_type = field.get("FieldType") or field.get("field_type") or field.get("type")
        if field_type in {"vector", "sparse_vector"}:
            continue
        mapping = _field_mapping(field)
        if mapping is None:
            raise ValueError(f"Unsupported field type for Elasticsearch: {field_type!r}")
        properties[str(name)] = mapping
    return properties


def build_mapping(
    *,
    fields: list[dict[str, Any]],
    distance: str,
    index_type: str,
    m: int,
    ef_construction: int,
    number_of_shards: int,
    number_of_replicas: int,
) -> dict[str, Any]:
    """Build the index body for a context collection."""
    dim = vector_dimension(fields)
    if not 1 <= dim <= MAX_VECTOR_DIMENSION:
        raise ValueError(
            f"Elasticsearch dense_vector dimension must be between 1 and "
            f"{MAX_VECTOR_DIMENSION}, got {dim}"
        )
    validate_index_type(index_type, dim)

    properties: dict[str, Any] = {}
    for field in fields:
        name = field.get("FieldName") or field.get("field_name") or field.get("name")
        if not name:
            continue
        field_type = field.get("FieldType") or field.get("field_type") or field.get("type")
        if field_type == "vector":
            vector: dict[str, Any] = {
                "type": "dense_vector",
                "dims": dim,
                "index": True,
                "similarity": es_similarity(distance),
            }
            index_options: dict[str, Any] = {"type": index_type}
            if index_type in GRAPH_INDEX_TYPES:
                index_options["m"] = int(m)
                index_options["ef_construction"] = int(ef_construction)
            vector["index_options"] = index_options
            properties[str(name)] = vector
            continue
        if field_type == "sparse_vector":
            # The 8.11+ ``sparse_vector`` type is not wired up; the field stays
            # out of the mapping and sparse_weight > 0 is rejected before we get here.
            continue
        properties[str(name)] = field_properties([field])[str(name)]

    properties.setdefault("id", {"type": "keyword"})
    properties.setdefault(URI_DEPTH_FIELD, {"type": "long"})

    return {
        "settings": {
            "number_of_shards": int(number_of_shards),
            "number_of_replicas": int(number_of_replicas),
        },
        "mappings": {"dynamic": "false", "properties": properties},
    }
