# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""OpenViking collection stored in Elasticsearch 8.0+.

Design notes
------------
* One Elasticsearch index per collection, one document per record. ``_id`` is
  the OpenViking record id, so fetches and deletes never scan.
* ``dense_vector`` is the only vector type this backend writes: Elasticsearch
  the 8.11+ ``sparse_vector`` type is not
  implemented, so the ANN structure is fixed when the collection mapping is
  created.
* Indexed dense search uses the top-level ``knn`` search, whose ``filter`` is
  applied inside the graph walk, so a narrow ACL or path scope still returns
  ``limit`` rows. ``index_type: flat`` keeps vectors out of the HNSW graph and
  scores every candidate exactly through ``script_score``.
* Collection and index metadata live in a companion ``<collection>__ov_meta``
  index, because Elasticsearch has no table catalog to hold them.
"""

from __future__ import annotations

import json
import math
import threading
import time
from typing import Any, Dict, List, Optional
from urllib.parse import quote

from openviking.observability.log_safety import short_hash
from openviking.storage.vectordb.collection.collection import ICollection
from openviking.storage.vectordb.collection.result import (
    AggregateResult,
    DataItem,
    FetchDataInCollectionResult,
    SearchItemResult,
    SearchResult,
)
from openviking.storage.vectordb.index.index import IIndex
from openviking_cli.exceptions import (
    FailedPreconditionError,
    ResourceExhaustedError,
    UnimplementedError,
)
from openviking_cli.utils import get_logger

from .client import ElasticsearchClient, ElasticsearchError
from .mapping import URI_DEPTH_FIELD, es_similarity, field_properties
from .query import MATCH_ALL, build_query, path_depth

logger = get_logger(__name__)

# Elasticsearch's terms aggregation is approximate above this bucket count.
_TERMS_AGG_SIZE = 10000
# Mirrors the SQL backends' BM25 candidate ceiling.
_KEYWORD_MAX_CANDIDATES = 100_000
# The ``knn`` search collects at most this many nearest neighbours per shard
# (``num_candidates``) and returns at most this many hits (``k``).
_KNN_MAX_CANDIDATES = 10_000

_SIMILARITY_SCRIPT = {
    "cosine": "cosineSimilarity(params.q, '{field}')",
    "ip": "dotProduct(params.q, '{field}')",
    "l2": "1 / (1 + l2norm(params.q, '{field}'))",
}


class _ElasticsearchIndex(IIndex):
    """Metadata-only index handle; Elasticsearch owns the physical structure."""

    def __init__(self, name: str, meta: Dict[str, Any]):
        self._name = name
        self._meta = meta

    def get_name(self) -> str:
        return self._name

    def get_meta_data(self) -> Dict[str, Any]:
        return dict(self._meta)

    def upsert_data(self, delta_list):
        pass

    def delete_data(self, delta_list):
        pass

    def search(
        self, query_vector=None, limit=10, filters=None, sparse_raw_terms=None, sparse_values=None
    ):
        return [], []

    def aggregate(self, filters=None):
        return {}

    def update(self, scalar_index=None, description=None):
        pass

    def rebuild_scalar_index(self, scalar_index, cands_fields):
        pass

    def close(self):
        pass

    def drop(self):
        pass


def _finite_score(value: Any) -> float:
    try:
        score = float(value)
    except (TypeError, ValueError):
        return 0.0
    return score if math.isfinite(score) else 0.0


def _vector_norm(vector: List[float]) -> float:
    return math.sqrt(sum(value * value for value in vector))


class ElasticsearchCollection(ICollection):
    """A single OpenViking collection living in one Elasticsearch index."""

    def __init__(
        self,
        client: ElasticsearchClient,
        name: str,
        meta: Dict[str, Any],
        dim: int,
        distance: str,
        index_name: str,
        *,
        refresh: str = "wait_for",
        max_result_window: int = 10000,
        num_candidates: Optional[int] = None,
    ):
        super().__init__()
        self._client = client
        self._name = name
        self._meta = meta
        self._dim = int(dim)
        self._distance = distance
        self._index_name = index_name
        self._refresh = refresh
        self._max_result_window = int(max_result_window)
        self._num_candidates = num_candidates
        self._index_type = str(meta.get("_index_type") or "hnsw")
        self._lock = threading.RLock()
        self._bulk_scope = 0
        self._field_types = {
            str(field.get("FieldName")): str(field.get("FieldType") or "")
            for field in meta.get("Fields") or []
            if field.get("FieldName")
        }
        self._vector_field = next(
            (
                str(field.get("FieldName"))
                for field in meta.get("Fields") or []
                if field.get("FieldType") == "vector" and field.get("FieldName")
            ),
            "vector",
        )
        self._closed = False

    # ------------------------------------------------------------------
    # Metadata
    # ------------------------------------------------------------------

    @property
    def name(self) -> str:
        return self._name

    @property
    def meta_index(self) -> str:
        return f"{self._name}__ov_meta"

    @property
    def distance(self) -> str:
        return self._distance

    @property
    def dimension(self) -> int:
        return self._dim

    @property
    def field_types(self) -> dict[str, str]:
        return self._field_types

    def _public_meta(self) -> Dict[str, Any]:
        meta = {
            "CollectionName": self._meta.get("CollectionName", self._name),
            "Description": self._meta.get("Description", ""),
            "Fields": self._meta.get("Fields") or [],
            "Dim": self._dim,
        }
        for key in ("ScalarIndex", "FullText"):
            if self._meta.get(key) is not None:
                meta[key] = self._meta[key]
        return meta

    def get_meta_data(self, raise_on_error: bool = False) -> Dict[str, Any]:
        return self._public_meta()

    def update(self, fields: Optional[Dict[str, Any]] = None, description: Optional[str] = None):
        definitions = fields.get("Fields") if isinstance(fields, dict) else fields
        if fields is not None and not isinstance(definitions, list):
            raise ValueError("Elasticsearch schema update requires a list of field definitions")
        with self._lock:
            meta = dict(self._meta)
            existing = {str(field.get("FieldName")): field for field in meta.get("Fields") or []}
            added: list[dict[str, Any]] = []
            for field in definitions or []:
                if not isinstance(field, dict) or not field.get("FieldName"):
                    raise ValueError("invalid field definition")
                name = str(field["FieldName"])
                if name in existing:
                    if existing[name].get("FieldType") != field.get("FieldType"):
                        raise ValueError(
                            "changing existing field types requires an explicit migration"
                        )
                    continue
                if field.get("FieldType") == "vector":
                    raise ValueError("adding vector fields requires an explicit migration")
                added.append(field)
                existing[name] = dict(field)
            if fields is not None:
                meta["Fields"] = list(existing.values())
            if description is not None:
                meta["Description"] = description
            # Mapping first: a rejected mapping must not leave metadata that
            # claims fields the index does not have.
            if added:
                self._put_field_mappings(added)
            self._save_meta(meta)
            self._field_types.update(
                {str(field["FieldName"]): str(field.get("FieldType") or "") for field in added}
            )

    def _put_field_mappings(self, fields: list[dict[str, Any]]) -> None:
        properties = field_properties(fields)
        if properties:
            self._client.request(
                "PUT", f"/{self._name}/_mapping", json_body={"properties": properties}
            )

    def persist_meta(self, meta: Dict[str, Any]) -> None:
        """Write the collection metadata document (creation path)."""
        self._save_meta(meta)

    def _save_meta(self, meta: Dict[str, Any]) -> None:
        meta["_updated_at"] = int(time.time() * 1000)
        self._client.request(
            "PUT",
            f"/{self.meta_index}/_doc/{self._name}",
            json_body={"collection": self._name, "meta": meta},
            params={"refresh": "true"},
        )
        self._meta = meta

    def _load_meta(self) -> Optional[Dict[str, Any]]:
        response = self._client.request(
            "GET",
            f"/{self.meta_index}/_doc/{self._name}",
            allow_status=(404,),
        )
        if not response.get("found"):
            return None
        return (response.get("_source") or {}).get("meta")

    # ------------------------------------------------------------------
    # Index lifecycle
    # ------------------------------------------------------------------

    def _indexes(self) -> Dict[str, Any]:
        return self._meta.setdefault("_indexes", {})

    def create_index(self, index_name: str, meta_data: Dict[str, Any]) -> IIndex:
        vector = dict(meta_data.get("VectorIndex") or {})
        index_type = vector.get("IndexType", "hnsw")
        mapped_type = self._meta.get("_index_type") or "hnsw"
        if index_type != mapped_type:
            raise ValueError(
                f"Elasticsearch logical index type {index_type!r} differs from the "
                f"mapping ({mapped_type!r}); the ANN structure cannot change in place"
            )
        distance = (vector.get("Distance") or self._distance).lower()
        if distance != self._distance:
            raise ValueError(
                f"Elasticsearch index distance {distance!r} differs from the collection "
                f"mapping ({self._distance!r}); recreate the collection"
            )
        if vector.get("EnableSparse") or meta_data.get("SparseIndex"):
            raise NotImplementedError(
                "this Elasticsearch backend is dense-only; sparse hybrid search is not supported"
            )
        index_meta = {
            "IndexName": index_name,
            "VectorIndex": {
                "IndexType": index_type,
                "Distance": distance,
                "Similarity": es_similarity(distance),
            },
            "ScalarIndex": list(meta_data.get("ScalarIndex") or []),
        }
        for key in ("build_params", "search_params", "Description"):
            if meta_data.get(key) is not None:
                index_meta[key] = meta_data[key]
        with self._lock:
            meta = dict(self._meta)
            meta.setdefault("_indexes", {})[index_name] = index_meta
            self._save_meta(meta)
        return _ElasticsearchIndex(index_name, index_meta)

    def has_index(self, index_name: str) -> bool:
        return index_name in self._indexes()

    def get_index(self, index_name: str) -> Optional[IIndex]:
        meta = self._indexes().get(index_name)
        return _ElasticsearchIndex(index_name, dict(meta)) if meta else None

    def list_indexes(self) -> List[str]:
        return list(self._indexes())

    def drop_index(self, index_name: str):
        with self._lock:
            meta = dict(self._meta)
            meta.setdefault("_indexes", {}).pop(index_name, None)
            self._save_meta(meta)

    def get_index_meta_data(self, index_name: str):
        meta = self._indexes().get(index_name)
        if not meta:
            raise FailedPreconditionError(f"Elasticsearch index {index_name!r} does not exist")
        return dict(meta)

    def update_index(
        self,
        index_name: str,
        scalar_index: Optional[List[str]] = None,
        description: Optional[str] = None,
    ):
        with self._lock:
            indexes = dict(self._meta.get("_indexes") or {})
            current = dict(indexes.get(index_name) or {"IndexName": index_name})
            if scalar_index is not None:
                current["ScalarIndex"] = list(scalar_index)
            if description is not None:
                current["Description"] = description
            indexes[index_name] = current
            meta = dict(self._meta)
            meta["_indexes"] = indexes
            self._save_meta(meta)

    def _require_index(self, index_name: str) -> dict[str, Any]:
        meta = self._indexes().get(index_name)
        if not meta:
            raise FailedPreconditionError(f"Elasticsearch index {index_name!r} does not exist")
        return meta

    # ------------------------------------------------------------------
    # Data lifecycle
    # ------------------------------------------------------------------

    def close(self):
        if not self._closed:
            self._closed = True
            self._client.close()

    def drop(self):
        # Deleting the data index first keeps a partial drop retryable: a
        # leftover meta index without data is detected as an orphan on reopen.
        self._client.request("DELETE", f"/{self._name}", allow_status=(404,))
        self._client.request("DELETE", f"/{self.meta_index}", allow_status=(404,))
        self._closed = True

    def begin_bulk_ingest(self) -> None:
        with self._lock:
            self._bulk_scope += 1

    def end_bulk_ingest(self) -> None:
        with self._lock:
            if self._bulk_scope == 0:
                raise RuntimeError("Elasticsearch end_bulk_ingest called without matching begin")
            self._bulk_scope -= 1
            refresh_now = self._bulk_scope == 0 and self._refresh == "false"
        if refresh_now:
            # The caller opted out of per-write refresh for throughput; publish
            # the accumulated writes when the bulk scope closes.
            self._client.request("POST", f"/{self._name}/_refresh")

    def _refresh_param(self) -> Optional[str]:
        return None if self._refresh == "false" else self._refresh

    def _normalize_document(self, record: Dict[str, Any]) -> Dict[str, Any]:
        document = {key: value for key, value in record.items() if key != URI_DEPTH_FIELD}
        vector = document.get(self._vector_field)
        if vector is not None:
            if not isinstance(vector, (list, tuple)):
                raise ValueError("Elasticsearch dense vector must be a list of numbers")
            values = [float(value) for value in vector]
            if self._dim and len(values) != self._dim:
                raise ValueError(
                    f"Elasticsearch vector dimension mismatch: expected {self._dim}, "
                    f"got {len(values)}"
                )
            if any(value != value or value in (float("inf"), float("-inf")) for value in values):
                raise ValueError("Elasticsearch dense vector contains a non-finite value")
            if self._distance == "cosine" and _vector_norm(values) == 0.0:
                # Elasticsearch rejects zero-magnitude cosine vectors with a
                # mapping error. Drop the vector so the record stays fetchable
                # but unrankable, which is what the SQL backends do.
                logger.info(
                    "elasticsearch zero cosine vector stored without vector field collection=%s",
                    short_hash(self._name),
                )
                document.pop(self._vector_field, None)
            else:
                document[self._vector_field] = values
        return document

    def upsert_data(self, data_list: List[Dict[str, Any]], ttl: int = 0):
        if ttl:
            raise NotImplementedError("Elasticsearch TTL writes are not supported")
        if not data_list:
            return
        lines: list[str] = []
        for record in data_list:
            record_id = record.get("id")
            if record_id is None or str(record_id) == "":
                raise ValueError("Elasticsearch records require a non-empty id")
            document = self._normalize_document(record)
            document["id"] = str(record_id)
            uri = document.get("uri")
            if isinstance(uri, str):
                document[URI_DEPTH_FIELD] = path_depth(uri)
            lines.append(_json_line({"index": {"_index": self._name, "_id": str(record_id)}}))
            lines.append(_json_line(document))
        self._submit_bulk(lines)

    def update_data(self, data_list: List[Dict[str, Any]]):
        if not data_list:
            return []
        lines: list[str] = []
        ids: list[str] = []
        for record in data_list:
            record_id = record.get("id")
            if record_id is None or str(record_id) == "":
                raise ValueError("primary key 'id' is required for update")
            document = self._normalize_document(record)
            document.pop("id", None)
            uri = document.get("uri")
            if isinstance(uri, str) and uri:
                document[URI_DEPTH_FIELD] = path_depth(uri)
            ids.append(str(record_id))
            lines.append(_json_line({"update": {"_index": self._name, "_id": str(record_id)}}))
            lines.append(_json_line({"doc": document}))
        self._submit_bulk(lines, ignore_not_found=True)
        return ids

    def _submit_bulk(self, lines: list[str], *, ignore_not_found: bool = False) -> dict[str, Any]:
        response = self._client.bulk(lines, refresh=self._refresh_param())
        errors = [
            item
            for item in (response.get("items") or [])
            if (item.get(next(iter(item))) or {}).get("error")
        ]
        real_errors = []
        for item in errors:
            action = item.get(next(iter(item))) or {}
            if ignore_not_found and action.get("status") == 404:
                continue
            real_errors.append(action)
        if real_errors:
            raise ElasticsearchError(
                400,
                "POST",
                "/_bulk",
                str(real_errors[0].get("error") or real_errors[0])[:1000],
            )
        return response

    def fetch_data(
        self, primary_keys: List[Any], partition_by: Any = None
    ) -> FetchDataInCollectionResult:
        if not primary_keys:
            return FetchDataInCollectionResult(items=[], ids_not_exist=[])
        ids = [str(key) for key in primary_keys]
        response = self._client.request(
            "POST",
            f"/{self._name}/_mget",
            json_body={"ids": ids},
        )
        items: list[DataItem] = []
        missing: list[Any] = []
        for key, document in zip(ids, response.get("docs") or [], strict=True):
            if not document.get("found"):
                missing.append(key)
                continue
            items.append(DataItem(id=document.get("_id"), fields=self._source_fields(document)))
        return FetchDataInCollectionResult(items=items, ids_not_exist=missing)

    def _source_fields(self, hit: Dict[str, Any], output_fields: Optional[List[str]] = None):
        source = dict(hit.get("_source") or {})
        source.pop(URI_DEPTH_FIELD, None)
        if output_fields:
            return {field: source[field] for field in output_fields if field in source}
        return source

    def delete_data(self, primary_keys: List[Any], partition_by: Any = None):
        del partition_by
        if not primary_keys:
            return
        # Delete actions carry no source line, unlike index/update actions.
        lines = [
            _json_line({"delete": {"_index": self._name, "_id": str(key)}}) for key in primary_keys
        ]
        self._submit_bulk(lines, ignore_not_found=True)

    def delete_all_data(self):
        self._client.request(
            "POST",
            f"/{self._name}/_delete_by_query",
            json_body={
                "query": {"match_all": {}},
                "conflicts": "proceed",
                "refresh": True,
            },
        )

    # ------------------------------------------------------------------
    # Search
    # ------------------------------------------------------------------

    def _require_index_for_search(self, index_name: str) -> dict[str, Any]:
        # Data lives in one physical index; logical indexes only record metadata
        # such as the configured distance and ANN parameters.
        self._require_index(index_name)
        return self.get_index_meta_data(index_name)

    def _validate_pagination(self, limit: int, offset: int) -> None:
        if limit < 0 or offset < 0:
            raise ValueError("limit and offset must be non-negative")
        if offset + limit > self._max_result_window:
            raise ResourceExhaustedError(
                f"Elasticsearch pagination requested={offset + limit} exceeds "
                f"max_result_window={self._max_result_window}",
                details={"requested": offset + limit, "max": self._max_result_window},
            )

    def _query_body(
        self,
        *,
        query: dict[str, Any],
        limit: int,
        offset: int,
        output_fields: Optional[List[str]],
        sort: Optional[list[dict[str, Any]]] = None,
    ) -> dict[str, Any]:
        self._validate_pagination(limit, offset)
        body: dict[str, Any] = {
            "from": offset,
            "size": limit,
            "query": query,
            "track_total_hits": False,
        }
        if output_fields:
            body["_source"] = {"includes": list(output_fields)}
        if sort is not None:
            body["sort"] = sort
        return body

    def _search(self, body: dict[str, Any]) -> list[SearchItemResult]:
        response = self._client.request("POST", f"/{self._name}/_search", json_body=body)
        items: list[SearchItemResult] = []
        for hit in (response.get("hits") or {}).get("hits") or []:
            fields = self._source_fields(hit, _includes(body))
            record_id = fields.pop("id", None) or hit.get("_id")
            items.append(
                SearchItemResult(
                    id=record_id,
                    fields=fields,
                    score=_finite_score(hit.get("_score")),
                )
            )
        return items

    def _validate_vector(self, vector: Any) -> List[float]:
        if not isinstance(vector, (list, tuple)):
            raise ValueError("Elasticsearch query vector must be a list of numbers")
        values = [float(value) for value in vector]
        if self._dim and len(values) != self._dim:
            raise ValueError(
                f"Elasticsearch query vector dimension mismatch: expected {self._dim}, "
                f"got {len(values)}"
            )
        if self._distance == "cosine" and _vector_norm(values) == 0.0:
            # cosineSimilarity rejects a zero-magnitude query vector with a
            # query failure rather than returning no hits.
            raise ValueError("Elasticsearch cosine search requires a non-zero query vector")
        return values

    def _filter_query(self, filters: Optional[dict[str, Any]]) -> dict[str, Any]:
        return build_query(filters, field_types=self._field_types)

    def search_by_vector(
        self,
        index_name: str,
        dense_vector: Optional[List[float]] = None,
        limit: int = 10,
        offset: int = 0,
        filters: Optional[Dict[str, Any]] = None,
        sparse_vector: Optional[Dict[str, float]] = None,
        output_fields: Optional[List[str]] = None,
        advance: Optional[Dict[str, Any]] = None,
        return_detail_info: bool = False,
    ) -> SearchResult:
        if sparse_vector:
            raise UnimplementedError(
                "this Elasticsearch backend is dense-only; sparse hybrid search is unavailable"
            )
        if advance is not None:
            raise UnimplementedError(
                "Elasticsearch backend does not support advanced ranking (time decay)"
            )
        self._require_index_for_search(index_name)
        if not dense_vector or limit == 0:
            return SearchResult(data=[])
        vector = self._validate_vector(dense_vector)
        del return_detail_info
        if self._index_type == "hnsw":
            return SearchResult(
                data=self._search_knn(
                    vector,
                    limit=limit,
                    offset=offset,
                    filters=filters,
                    output_fields=output_fields,
                )
            )
        query = {
            "script_score": {
                "query": {
                    "bool": {
                        "filter": [
                            self._filter_query(filters),
                            {"exists": {"field": self._vector_field}},
                        ]
                    }
                },
                "script": {
                    "source": _SIMILARITY_SCRIPT[self._distance].format(field=self._vector_field),
                    "params": {"q": vector},
                },
            }
        }
        body = self._query_body(
            query=query, limit=limit, offset=offset, output_fields=output_fields
        )
        return SearchResult(data=self._search(body))

    def _knn_candidates(self, k: int) -> int:
        """Per-shard candidate list for the ``knn`` search.

        Elasticsearch defaults to ``1.5 * k``; a larger list trades latency for
        recall, which narrow pre-filters appreciate. ``num_candidates`` must be
        at least ``k`` and at most 10,000.
        """
        wanted = self._num_candidates if self._num_candidates else math.ceil(k * 1.5)
        return min(_KNN_MAX_CANDIDATES, max(k, int(wanted)))

    def _search_knn(
        self,
        vector: List[float],
        *,
        limit: int,
        offset: int,
        filters: Optional[dict[str, Any]],
        output_fields: Optional[List[str]],
    ) -> List[SearchItemResult]:
        """Top-level ``knn`` search: the filter is applied during the graph walk.

        ``k`` has to cover the page, so it is ``offset + limit``; the rows before
        ``offset`` are dropped from the returned page. Elasticsearch caps ``k``
        and ``num_candidates`` at 10,000, which is the default result window too.
        """
        self._validate_pagination(limit, offset)
        page = offset + limit
        if page > _KNN_MAX_CANDIDATES:
            raise ResourceExhaustedError(
                f"Elasticsearch knn pagination requested={page} exceeds {_KNN_MAX_CANDIDATES}",
                details={"requested": page, "max": _KNN_MAX_CANDIDATES},
            )
        knn: dict[str, Any] = {
            "field": self._vector_field,
            "query_vector": vector,
            "k": page,
            "num_candidates": self._knn_candidates(page),
        }
        filter_query = self._filter_query(filters)
        if filter_query != MATCH_ALL:
            knn["filter"] = filter_query
        body: dict[str, Any] = {
            "size": page,
            "knn": knn,
            "track_total_hits": False,
        }
        if output_fields:
            body["_source"] = {"includes": list(output_fields)}
        return self._search(body)[offset : offset + limit]

    def search_by_keywords(
        self,
        index_name: str,
        keywords: Optional[List[str]] = None,
        query: Optional[str] = None,
        limit: int = 10,
        offset: int = 0,
        filters: Optional[Dict[str, Any]] = None,
        output_fields: Optional[List[str]] = None,
        mode: Optional[str] = None,
        fields: Optional[List[str]] = None,
        bm25_k1: Optional[float] = None,
        bm25_b: Optional[float] = None,
        advance: Optional[Dict[str, Any]] = None,
    ) -> SearchResult:
        if mode not in (None, "bm25"):
            raise ValueError("Elasticsearch keyword search mode must be bm25")
        if fields is not None and fields != ["content"]:
            raise ValueError("Elasticsearch keyword search supports the content field only")
        if bm25_k1 is not None or bm25_b is not None or advance is not None:
            raise ValueError(
                "Elasticsearch keyword search uses the index BM25 settings; per-query "
                "bm25_k1/bm25_b are not configurable"
            )
        self._require_index_for_search(index_name)
        if query is not None and not isinstance(query, str):
            raise TypeError("query must be text")
        if keywords is not None and (
            not isinstance(keywords, list) or not all(isinstance(term, str) for term in keywords)
        ):
            raise TypeError("keywords must be a list of strings")
        text = query if query is not None else " ".join(keywords or [])
        if not text.strip() or limit == 0:
            return SearchResult(data=[])
        self._validate_pagination(limit, offset)
        if offset + limit > _KEYWORD_MAX_CANDIDATES:
            raise ResourceExhaustedError(
                f"Elasticsearch keyword pagination requested={offset + limit} exceeds "
                f"the {_KEYWORD_MAX_CANDIDATES} candidate safety limit",
                details={"requested": offset + limit, "max": _KEYWORD_MAX_CANDIDATES},
            )
        body = self._query_body(
            query={
                "bool": {
                    "must": [{"match": {"content": {"query": text, "operator": "or"}}}],
                    "filter": [self._filter_query(filters)],
                }
            },
            limit=limit,
            offset=offset,
            output_fields=output_fields,
        )
        return SearchResult(data=self._search(body))

    def search_by_scalar(
        self,
        index_name: str,
        field: str,
        order: Optional[str] = "desc",
        limit: int = 10,
        offset: int = 0,
        filters: Optional[Dict[str, Any]] = None,
        output_fields: Optional[List[str]] = None,
    ) -> SearchResult:
        self._require_index_for_search(index_name)
        if limit == 0:
            return SearchResult(data=[])
        if order not in {"asc", "desc"}:
            raise ValueError("Elasticsearch scalar order must be asc or desc")
        body = self._query_body(
            query=self._filter_query(filters),
            limit=limit,
            offset=offset,
            output_fields=output_fields,
            # SQL backends sort NULL last in ascending order; keep the same
            # contract so pagination through missing values stays stable.
            sort=[{field: {"order": order, "missing": "_last"}}],
        )
        return SearchResult(data=self._search(body))

    def search_by_random(
        self,
        index_name: str,
        limit: int = 10,
        offset: int = 0,
        filters: Optional[Dict[str, Any]] = None,
        output_fields: Optional[List[str]] = None,
        advance: Optional[Dict[str, Any]] = None,
    ) -> SearchResult:
        self._require_index_for_search(index_name)
        if limit == 0:
            return SearchResult(data=[])
        if advance is not None:
            raise UnimplementedError("Elasticsearch random search does not support advance options")
        query = {
            "function_score": {
                "query": self._filter_query(filters),
                "random_score": {"seed": int(time.time() * 1000) % 2**31},
                "boost_mode": "replace",
            }
        }
        body = self._query_body(
            query=query, limit=limit, offset=offset, output_fields=output_fields
        )
        return SearchResult(data=self._search(body))

    def search_by_id(
        self,
        index_name: str,
        id: Any,
        limit: int = 10,
        offset: int = 0,
        filters: Optional[Dict[str, Any]] = None,
        output_fields: Optional[List[str]] = None,
    ) -> SearchResult:
        self._require_index_for_search(index_name)
        response = self._client.request(
            "GET",
            f"/{self._name}/_doc/{quote(str(id), safe='')}",
            allow_status=(404,),
        )
        if not response.get("found"):
            return SearchResult(data=[])
        vector = (response.get("_source") or {}).get(self._vector_field)
        if not vector:
            return SearchResult(data=[])
        result = self.search_by_vector(
            index_name,
            dense_vector=vector,
            limit=limit + offset + 1,
            offset=0,
            filters=filters,
            output_fields=output_fields,
        )
        candidates = [item for item in result.data if str(item.id) != str(id)]
        result.data = candidates[offset : offset + limit]
        return result

    def search_by_multimodal(
        self,
        index_name: str,
        text: Optional[str],
        image: Optional[Any],
        video: Optional[Any],
        limit: int = 10,
        offset: int = 0,
        filters: Optional[Dict[str, Any]] = None,
        output_fields: Optional[List[str]] = None,
    ) -> SearchResult:
        raise UnimplementedError(
            "Elasticsearch backend requires upstream multimodal embedding before vector search"
        )

    # ------------------------------------------------------------------
    # Aggregation
    # ------------------------------------------------------------------

    def aggregate_data(
        self,
        index_name: str,
        op: str = "count",
        field: Optional[str] = None,
        filters: Optional[Dict[str, Any]] = None,
        cond: Optional[Dict[str, Any]] = None,
    ) -> AggregateResult:
        self._require_index_for_search(index_name)
        query = self._filter_query(filters)
        if op != "count":
            logger.info("elasticsearch: unsupported aggregate op=%s", short_hash(str(op)))
            return AggregateResult(agg={"_total": 0}, op=op, field=field)

        if not field:
            response = self._client.request(
                "POST", f"/{self._name}/_count", json_body={"query": query}
            )
            return AggregateResult(agg={"_total": int(response.get("count") or 0)}, op=op)

        response = self._client.request(
            "POST",
            f"/{self._name}/_search",
            json_body={
                "size": 0,
                "query": query,
                "aggs": {"group": {"terms": {"field": field, "size": _TERMS_AGG_SIZE}}},
            },
        )
        buckets = ((response.get("aggregations") or {}).get("group") or {}).get("buckets") or []
        agg: Dict[str, int] = {}
        for bucket in buckets:
            count = int(bucket.get("doc_count") or 0)
            if not _passes_cond(count, cond):
                continue
            agg[str(bucket.get("key"))] = count
        return AggregateResult(agg=agg, op=op, field=field)


def _passes_cond(count: int, cond: Optional[Dict[str, Any]]) -> bool:
    if not cond:
        return True
    gt, gte = cond.get("gt"), cond.get("gte")
    lt, lte = cond.get("lt"), cond.get("lte")
    if gt is not None and count <= gt:
        return False
    if gte is not None and count < gte:
        return False
    if lt is not None and count >= lt:
        return False
    if lte is not None and count > lte:
        return False
    return True


def _includes(body: dict[str, Any]) -> Optional[List[str]]:
    source = body.get("_source")
    if isinstance(source, dict):
        includes = source.get("includes")
        return list(includes) if isinstance(includes, list) else None
    return None


def _json_line(payload: dict[str, Any]) -> str:
    return json.dumps(payload, ensure_ascii=False, allow_nan=False)


__all__ = [
    "ElasticsearchCollection",
]
