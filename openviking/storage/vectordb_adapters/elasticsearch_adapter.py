# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Elasticsearch 8.0+ vector backend.

Elasticsearch stores dense vectors in ``dense_vector`` fields. Indexed search
uses the top-level ``knn`` search, whose ``filter`` is applied during the graph
walk, so narrow ACL or path filters still return ``limit`` rows.
``index_type`` selects the Elasticsearch ``index_options.type``: ``hnsw``,
``int8_hnsw`` and ``bbq_hnsw`` build a graph over float, 8-bit or binary-quantized
vectors, and ``flat`` answers exactly by scanning without one.

What this backend does not do, on purpose:
  * sparse vectors (the 8.11+ ``sparse_vector`` type is not wired up;
    ``sparse_weight`` must be 0);
  * server-side regex grep (``grep`` keeps the filesystem engine);
  * item declarations / catalog operations (the VikingDB item collection owns them);
  * time-decayed ranking.
"""

from __future__ import annotations

from typing import Any, Dict, List, Optional

from openviking.observability.log_safety import short_hash
from openviking.storage.expr import FilterExpr, Or
from openviking.storage.vectordb.collection.collection import Collection
from openviking.storage.vectordb_adapters.base import CollectionAdapter
from openviking_cli.utils import get_logger
from openviking_cli.utils.config.vectordb_config import (
    ElasticsearchConfig,
    VectorDBBackendConfig,
)

from .elasticsearch.client import ElasticsearchClient
from .elasticsearch.collection import ElasticsearchCollection
from .elasticsearch.mapping import (
    GRAPH_INDEX_TYPES,
    INDEX_TYPE_MIN_VERSION,
    MAX_VECTOR_DIMENSION,
    QUANTIZED_INDEX_TYPES,
    build_mapping,
    validate_index_type,
    vector_dimension,
)
from .elasticsearch.query import path_depth

logger = get_logger(__name__)

# Characters Elasticsearch forbids in index names, plus the leading characters
# it reserves for system indices.
_INVALID_INDEX_CHARS = set('\\/*?"<>| ,#:')


def es_index_name(name: str) -> str:
    """Validate an OpenViking collection name as an Elasticsearch index name."""
    if not name:
        raise ValueError("Elasticsearch collection name must not be empty")
    if len(name.encode("utf-8")) > 255:
        raise ValueError("Elasticsearch collection name must fit in 255 bytes")
    if name in {".", ".."}:
        raise ValueError("Elasticsearch collection name must not be '.' or '..'")
    if name[0] in {"_", "-", "+"}:
        raise ValueError("Elasticsearch collection name must not start with '_', '-' or '+'")
    if name != name.lower():
        raise ValueError("Elasticsearch collection names must be lowercase")
    invalid = sorted(_INVALID_INDEX_CHARS & set(name))
    if invalid:
        raise ValueError(f"Elasticsearch collection name must not contain {''.join(invalid)!r}")
    return name


class ElasticsearchCollectionAdapter(CollectionAdapter):
    """CollectionAdapter backed by an Elasticsearch cluster."""

    mode = "elasticsearch"
    # ``content`` is stored for BM25 keyword search. Server-side grep stays on
    # the filesystem engine: Elasticsearch cannot run OpenViking's regex grep
    # over an analyzed text field.
    USE_CONTENT_FIELD = True
    _DATA_BATCH_SIZE = 500
    _STRING_FIELD_BYTE_LIMIT = None
    _TEXT_FIELD_BYTE_LIMIT = None

    def __init__(
        self,
        collection_name: str,
        config: ElasticsearchConfig,
        index_name: str = "default",
        distance_metric: str = "cosine",
        *,
        client: Optional[ElasticsearchClient] = None,
    ):
        super().__init__(es_index_name(collection_name), index_name)
        self._config = config.model_copy(deep=True)
        self._distance_metric = (distance_metric or "cosine").lower()
        self._sparse_weight = 0.0
        self._client = client or self._connect()
        self._initializing_collection: Optional[Collection] = None

    def _connect(self) -> ElasticsearchClient:
        client = ElasticsearchClient(
            self._config.hosts,
            username=self._config.username,
            password=self._config.password,
            api_key=self._config.api_key,
            verify_certs=self._config.verify_certs,
            ca_certs=self._config.ca_certs,
            request_timeout=self._config.request_timeout,
        )
        version = client.check_version()
        logger.info(
            "elasticsearch backend connected server_version=%s", ".".join(map(str, version))
        )
        return client

    @classmethod
    def from_config(cls, config: VectorDBBackendConfig) -> "ElasticsearchCollectionAdapter":
        if config.elasticsearch is None:
            raise ValueError("VectorDB elasticsearch backend requires 'elasticsearch' config")
        adapter = cls(
            collection_name=config.name or "context",
            config=config.elasticsearch,
            index_name=config.index_name or "default",
            distance_metric=config.distance_metric,
        )
        adapter._sparse_weight = config.sparse_weight
        return adapter

    @property
    def supports_event_time_decay(self) -> bool:
        # Elasticsearch decay functions exist, but OpenViking's fusion contract
        # is only implemented for the SQL and VikingDB backends today.
        return False

    def close(self) -> None:
        if self._collection is not None:
            self._collection.close()
            self._collection = None
        else:
            self._client.close()

    def probe_capabilities(self) -> Dict[str, Any]:
        version = self._client.server_version or self._client.check_version()
        index_type = self._config.index_type
        return {
            "backend": "elasticsearch",
            "server_version": ".".join(map(str, version)),
            "index_type": index_type,
            "distance_metric": self._distance_metric,
            "filtered_knn": True,
            "quantized": index_type in QUANTIZED_INDEX_TYPES,
            "sparse_vectors": False,
            "server_side_grep": False,
            "catalog_items": False,
            "time_decay": False,
        }

    # ------------------------------------------------------------------
    # Collection lifecycle
    # ------------------------------------------------------------------

    def _collection_object(self, meta: Dict[str, Any]) -> ElasticsearchCollection:
        return ElasticsearchCollection(
            self._client,
            self._collection_name,
            meta,
            meta.get("_dim") or meta.get("Dim") or 0,
            meta.get("_distance") or self._distance_metric,
            self._index_name,
            refresh=self._config.refresh,
            max_result_window=self._config.max_result_window,
            num_candidates=self._config.num_candidates,
        )

    def _new_collection(self, meta: Dict[str, Any]) -> Collection:
        return Collection(self._collection_object(meta))

    def _load_meta(self) -> Optional[Dict[str, Any]]:
        probe = ElasticsearchCollection(
            self._client,
            self._collection_name,
            {},
            0,
            self._distance_metric,
            self._index_name,
            refresh=self._config.refresh,
            max_result_window=self._config.max_result_window,
            num_candidates=self._config.num_candidates,
        )
        return probe._load_meta()

    def _load_existing_collection_if_needed(self) -> None:
        if self._collection is not None:
            return
        if not self._client.head(f"/{self._collection_name}"):
            return

        meta = self._load_meta()
        if meta is None:
            raise RuntimeError(
                f"Elasticsearch index {self._collection_name!r} exists without OpenViking "
                "collection metadata; refusing to adopt an unverified index"
            )
        self._validate_loaded_meta(meta)
        self._collection = self._new_collection(meta)

    def _validate_loaded_meta(self, meta: Dict[str, Any]) -> None:
        if meta.get("_backend") != "elasticsearch":
            raise ValueError("Collection metadata belongs to a different backend")
        if meta.get("_distance") != self._distance_metric:
            raise ValueError(
                "Elasticsearch collection distance differs from configured distance_metric"
            )
        if self._dimension and meta.get("_dim") != self._dimension:
            raise ValueError(
                "Elasticsearch collection dimension differs from the configured dimension"
            )
        if meta.get("_index_type") != self._config.index_type:
            raise ValueError(
                "Elasticsearch collection index_type differs from the configured index_type; "
                "the ANN mapping cannot be changed in place, create a new collection"
            )
        if self._config.index_type in GRAPH_INDEX_TYPES and (
            meta.get("_m") != self._config.m
            or meta.get("_ef_construction") != self._config.ef_construction
        ):
            raise ValueError(
                "Elasticsearch HNSW build parameters differ from the collection mapping; "
                "create a new collection to change them"
            )

    def _require_index_type_supported(self, index_type: str) -> None:
        """Fail before the PUT when the connected cluster predates the index type."""
        minimum = INDEX_TYPE_MIN_VERSION.get(index_type)
        if minimum is None:
            return
        version = self._client.server_version or self._client.check_version()
        if version < minimum:
            raise ValueError(
                f"Elasticsearch index_type {index_type!r} requires server "
                f"{minimum[0]}.{minimum[1]} or newer; the connected cluster reports "
                f"{version[0]}.{version[1]}"
            )

    def _create_backend_collection(self, meta: Dict[str, Any]) -> Collection:
        fields = meta.get("Fields") or []
        dim = vector_dimension(fields)
        if not 1 <= dim <= MAX_VECTOR_DIMENSION:
            raise ValueError(
                f"Elasticsearch dense_vector dimension must be between 1 and "
                f"{MAX_VECTOR_DIMENSION}, got {dim}"
            )
        validate_index_type(self._config.index_type, dim)
        self._require_index_type_supported(self._config.index_type)
        if self._sparse_weight > 0:
            raise NotImplementedError(
                "this Elasticsearch backend is dense-only; set sparse_weight=0"
            )
        if self._distance_metric not in {"cosine", "l2", "ip"}:
            raise ValueError("Elasticsearch distance_metric must be cosine, l2 or ip")

        body = build_mapping(
            fields=fields,
            distance=self._distance_metric,
            index_type=self._config.index_type,
            m=self._config.m,
            ef_construction=self._config.ef_construction,
            number_of_shards=self._config.number_of_shards,
            number_of_replicas=self._config.number_of_replicas,
        )
        created_index = False
        created_meta = False
        collection_meta = dict(meta)
        collection_meta["CollectionName"] = self._collection_name
        collection_meta.update(
            _backend="elasticsearch",
            _dim=dim,
            _distance=self._distance_metric,
            _index_type=self._config.index_type,
            _m=self._config.m,
            _ef_construction=self._config.ef_construction,
            _indexes={},
        )
        try:
            self._client.request("PUT", f"/{self._collection_name}", json_body=body)
            created_index = True
            self._ensure_meta_index()
            created_meta = True
            raw = self._collection_object(collection_meta)
            raw.persist_meta(collection_meta)
            wrapped = Collection(raw)
            self._initializing_collection = wrapped
            return wrapped
        except Exception:
            if created_meta:
                self._client.request(
                    "DELETE",
                    f"/{self._collection_name}__ov_meta/_doc/{self._collection_name}",
                    allow_status=(404,),
                )
            if created_index:
                self._client.request("DELETE", f"/{self._collection_name}", allow_status=(404,))
            raise

    def _ensure_meta_index(self) -> None:
        if self._client.head(f"/{self._collection_name}__ov_meta"):
            return
        self._client.request(
            "PUT",
            f"/{self._collection_name}__ov_meta",
            json_body={
                "mappings": {
                    "dynamic": "false",
                    "properties": {
                        "collection": {"type": "keyword"},
                        "meta": {"type": "object", "enabled": False},
                    },
                }
            },
            allow_status=(400,),
        )

    def create_collection(
        self,
        name: str,
        schema: Dict[str, Any],
        *,
        distance: str,
        sparse_weight: float,
        index_name: str,
    ) -> bool:
        es_index_name(name)
        self._initializing_collection = None
        try:
            return super().create_collection(
                name,
                schema,
                distance=distance,
                sparse_weight=sparse_weight,
                index_name=index_name,
            )
        except Exception:
            partial = self._initializing_collection
            if self._collection is partial:
                self._collection = None
            if partial is not None:
                try:
                    partial.drop()
                except Exception as _log_error:
                    logger.info(
                        "elasticsearch_adapter: failed to clean up partially created "
                        "collection %s error_type=%s",
                        short_hash(str(name)),
                        type(_log_error).__name__,
                    )
            raise
        finally:
            self._initializing_collection = None

    def drop_collection(self) -> bool:
        if not self._client.head(f"/{self._collection_name}"):
            self._collection = None
            return False
        meta = self._load_meta()
        if meta is None:
            # An explicit drop of an index without metadata must not fail on the
            # same guard that refuses to adopt it.
            self._client.request("DELETE", f"/{self._collection_name}", allow_status=(404,))
            self._client.request(
                "DELETE", f"/{self._collection_name}__ov_meta", allow_status=(404,)
            )
            self._collection = None
            return True
        self._collection = self._new_collection(meta)
        return super().drop_collection()

    # ------------------------------------------------------------------
    # Index and record hooks
    # ------------------------------------------------------------------

    def _build_default_index_meta(
        self,
        *,
        index_name: str,
        distance: str,
        use_sparse: bool,
        sparse_weight: float,
        scalar_index_fields: list[str],
    ) -> Dict[str, Any]:
        if use_sparse:
            raise NotImplementedError(
                "this Elasticsearch backend is dense-only; sparse hybrid search is not supported"
            )
        metric = (distance or self._distance_metric).lower()
        return {
            "IndexName": index_name,
            "VectorIndex": {
                "IndexType": self._config.index_type,
                "Distance": metric,
            },
            "ScalarIndex": list(scalar_index_fields),
            "build_params": (
                {"m": self._config.m, "ef_construction": self._config.ef_construction}
                if self._config.index_type in GRAPH_INDEX_TYPES
                else {}
            ),
        }

    def _normalize_record_for_write(self, record: Dict[str, Any]) -> Dict[str, Any]:
        normalized = super()._normalize_record_for_write(record)
        uri = normalized.get("uri")
        if isinstance(uri, str) and uri:
            normalized["_ov_uri_depth"] = path_depth(uri)
        return normalized

    def _compile_filter(self, expr: FilterExpr | Dict[str, Any] | None) -> Dict[str, Any]:
        compiled = super()._compile_filter(expr)
        # Base compile collapses a vacuous Or to ``{}``, which this backend
        # reads as match_all. Keep the empty OR so it narrows to match_none,
        # matching the SQL backends' contradiction semantics.
        if isinstance(expr, Or) and not compiled:
            return {"op": "or", "conds": []}
        return compiled

    def update_data(self, data_list: List[Dict[str, Any]]) -> list[str]:
        normalized = [self._normalize_record_for_write(record) for record in data_list]
        result = self.get_collection().update_data(normalized)
        return list(result or [])
