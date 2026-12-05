# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Elasticsearch 7.17+ vector backend internals."""

from .client import ElasticsearchClient, ElasticsearchError, ElasticsearchUnavailableError
from .collection import ElasticsearchCollection
from .mapping import MAX_VECTOR_DIMENSION, URI_DEPTH_FIELD, build_mapping, es_similarity
from .query import build_query, path_depth

__all__ = [
    "ElasticsearchClient",
    "ElasticsearchCollection",
    "ElasticsearchError",
    "ElasticsearchUnavailableError",
    "MAX_VECTOR_DIMENSION",
    "URI_DEPTH_FIELD",
    "build_mapping",
    "build_query",
    "es_similarity",
    "path_depth",
]
