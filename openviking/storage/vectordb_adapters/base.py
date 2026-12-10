# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Base adapter primitives for backend-specific vector collection operations."""

from __future__ import annotations

import json
import math
import random
import uuid
from abc import ABC, abstractmethod
from tempfile import TemporaryFile
from typing import Any, Dict, Iterable, Optional
from urllib.parse import urlparse

from openviking.observability.log_safety import short_hash
from openviking.storage.errors import CollectionNotFoundError
from openviking.storage.expr import (
    And,
    Contains,
    Eq,
    FilterExpr,
    In,
    Or,
    PathScope,
    Range,
    RawDSL,
    TimeRange,
)
from openviking.storage.vectordb.collection.collection import Collection
from openviking.storage.vectordb.collection.result import FetchDataInCollectionResult
from openviking_cli.utils import get_logger
from openviking_cli.utils.config.vectordb_config import DEFAULT_INDEX_NAME

logger = get_logger(__name__)

# ---------------------------------------------------------------------------
# VikingDB field byte limits
# ---------------------------------------------------------------------------
# VikingDB string fields use a uint16 byte length, while text fields allow 1 MiB.
# Truncation is applied at a valid UTF-8 character boundary so that
# multi-byte sequences are never split in the middle.
VIKINGDB_STRING_FIELD_BYTE_LIMIT: int = 64 * 1024
VIKINGDB_TEXT_FIELD_BYTE_LIMIT: int = 1024 * 1024


def _truncate_text_field(text: str, byte_limit: int = VIKINGDB_TEXT_FIELD_BYTE_LIMIT) -> str:
    """Truncate *text* so its UTF-8 encoding does not exceed *byte_limit*.

    Walks backwards from *byte_limit* to find the nearest valid UTF-8 lead
    byte, ensuring no multi-byte character is split.
    """
    encoded = text.encode("utf-8")
    if len(encoded) <= byte_limit:
        return text
    cut = byte_limit
    while cut > 0 and (encoded[cut] & 0xC0) == 0x80:
        cut -= 1
    return encoded[:cut].decode("utf-8")


def _parse_url(url: str) -> tuple[str, int]:
    normalized = url
    if not normalized.startswith(("http://", "https://")):
        normalized = f"http://{normalized}"
    parsed = urlparse(normalized)
    host = parsed.hostname or "127.0.0.1"
    port = parsed.port or 5000
    return host, port


def _normalize_collection_names(raw_collections: Iterable[Any]) -> list[str]:
    names: list[str] = []
    for item in raw_collections:
        if isinstance(item, str):
            names.append(item)
        elif isinstance(item, dict):
            name = item.get("CollectionName") or item.get("collection_name") or item.get("name")
            if isinstance(name, str):
                names.append(name)
    return names


def _normalize_result_score(value: Any) -> float:
    """Return a finite numeric score; scalar sort values may be strings or datetimes."""
    if isinstance(value, (int, float)) and math.isfinite(value):
        return float(value)
    return 0.0


class CollectionAdapter(ABC):
    """Backend-specific adapter for single-collection operations.

    Public API methods are kept without prefix (create/query/upsert/delete/count...).
    Internal extension hooks for subclasses use leading underscore.
    """

    # Maximum number of records per single data-plane request (upsert / fetch / delete).
    # ``None`` means no batching (suitable for backends without a hard limit).
    # VikingDB-backed adapters override this to 100 to avoid 400 errors.
    _DATA_BATCH_SIZE: int | None = None

    mode: str
    # Remote glob can use this adapter's random-search post-processing path.
    # Used when enable_path_glob is unspecified in VectorDB configuration.
    enable_path_glob: bool = False
    supports_partition_scope: bool = False
    supports_item_search: bool = False
    # Full-text grep recalls candidates, then reads their files for regex matching.
    # Custom adapters opt in independently of their backend mode name.
    supports_fulltext_grep: bool = False
    fulltext_candidate_limit: int = 100000
    _URI_FIELD_NAMES = {"uri", "parent_uri"}

    # Only derived fields may be shortened silently. An oversized abstract is
    # stored as a prefix, so an exact-match filter using the original full
    # abstract will not match the stored value.
    _TRUNCATABLE_STRING_FIELDS: tuple[str, ...] = ("abstract",)
    _TRUNCATABLE_TEXT_FIELDS: tuple[str, ...] = ("content",)

    # Per-backend byte limits. ``None`` means no truncation. VikingDB-backed
    # adapters set both limits; local adapters keep the complete values.
    _STRING_FIELD_BYTE_LIMIT: int | None = None
    _TEXT_FIELD_BYTE_LIMIT: int | None = None

    # Whether this backend stores the ``content`` (full text) field on writes.
    # Independent of full-text read support: an adapter may read existing content
    # without writing it, or store content while using filesystem grep.
    USE_CONTENT_FIELD: bool = False

    def __init__(self, collection_name: str, index_name: str = DEFAULT_INDEX_NAME):
        self._collection_name = collection_name
        self._index_name = index_name
        self._collection: Optional[Collection] = None
        self._dimension = 0

    @property
    def collection_name(self) -> str:
        return self._collection_name

    @property
    def supports_event_time_decay(self) -> bool:
        return True

    @property
    def index_name(self) -> str:
        return self._index_name

    def fulltext_available(self) -> bool | None:
        """Report serving readiness, or defer to collection metadata with ``None``.

        Adapters may override this hook to probe their actual serving plane and
        own any readiness cache. ``False`` forces filesystem grep; ``True`` skips
        metadata validation. The default preserves the collection-schema probe.
        """
        return None

    @classmethod
    @abstractmethod
    def from_config(cls, config: Any) -> "CollectionAdapter":
        """Create an adapter instance from VectorDB backend config."""

    @abstractmethod
    def _load_existing_collection_if_needed(self) -> None:
        """Load existing bound collection handle when possible."""

    @abstractmethod
    def _create_backend_collection(self, meta: Dict[str, Any]) -> Collection:
        """Create backend collection handle for bound collection."""

    def collection_exists(self) -> bool:
        self._load_existing_collection_if_needed()
        return self._collection is not None

    def get_collection(self) -> Collection:
        self._load_existing_collection_if_needed()
        if self._collection is None:
            raise CollectionNotFoundError(f"Collection {self._collection_name} does not exist")
        return self._collection

    def create_collection(
        self,
        name: str,
        schema: Dict[str, Any],
        *,
        distance: str,
        sparse_weight: float,
        index_name: str,
    ) -> bool:
        if self.collection_exists():
            return False

        self._collection_name = name
        self._index_name = index_name
        collection_meta = dict(schema)
        scalar_index_fields = collection_meta.get("ScalarIndex", [])
        if "CollectionName" not in collection_meta:
            collection_meta["CollectionName"] = name

        self._collection = self._create_backend_collection(collection_meta)

        scalar_index_fields = self._sanitize_scalar_index_fields(
            scalar_index_fields=scalar_index_fields,
            fields_meta=collection_meta.get("Fields", []),
        )
        index_meta = self._build_default_index_meta(
            index_name=index_name,
            distance=distance,
            use_sparse=sparse_weight > 0.0,
            sparse_weight=sparse_weight,
            scalar_index_fields=scalar_index_fields,
        )
        self._collection.create_index(index_name, index_meta)
        return True

    def drop_collection(self) -> bool:
        if not self.collection_exists():
            return False

        coll = self.get_collection()

        # Drop indexes first so index lifecycle remains internal to adapter.
        try:
            for index_name in coll.list_indexes() or []:
                try:
                    coll.drop_index(index_name)
                except Exception as e:
                    logger.info(
                        "Failed to drop index %s: %s", short_hash(str(index_name)), type(e).__name__
                    )
        except Exception as e:
            logger.info("Failed to list indexes before dropping collection: %s", type(e).__name__)

        try:
            coll.drop()
        except NotImplementedError as _log_error:
            logger.info(
                "Collection drop is not supported by backend mode=%s error_type=%s",
                self.mode,
                type(_log_error).__name__,
            )
            return False
        self._collection = None
        return True

    def close(self) -> None:
        if self._collection is not None:
            self._collection.close()
            self._collection = None

    def begin_bulk_ingest(self) -> None:
        """Begin a derived-index maintenance suppression scope.

        Remote adapters and backends without derived indexes intentionally use
        this default no-op implementation.
        """

    def end_bulk_ingest(self) -> None:
        """End a matching bulk-ingest maintenance scope."""

    def get_collection_info(self) -> Optional[Dict[str, Any]]:
        if not self.collection_exists():
            return None
        return self.get_collection().get_meta_data()

    def _sanitize_scalar_index_fields(
        self,
        scalar_index_fields: list[str],
        fields_meta: list[dict[str, Any]],
    ) -> list[str]:
        return scalar_index_fields

    def _build_default_index_meta(
        self,
        *,
        index_name: str,
        distance: str,
        use_sparse: bool,
        sparse_weight: float,
        scalar_index_fields: list[str],
    ) -> Dict[str, Any]:
        index_type = "flat_hybrid" if use_sparse else "flat"
        index_meta: Dict[str, Any] = {
            "IndexName": index_name,
            "VectorIndex": {
                "IndexType": index_type,
                "Distance": distance,
                "Quant": "int8",
            },
            "ScalarIndex": scalar_index_fields,
        }
        if use_sparse:
            index_meta["VectorIndex"]["EnableSparse"] = True
            index_meta["VectorIndex"]["SearchWithSparseLogitAlpha"] = sparse_weight
        return index_meta

    def _normalize_record_for_read(self, record: Dict[str, Any]) -> Dict[str, Any]:
        normalized = dict(record)
        for key in self._URI_FIELD_NAMES:
            if key in normalized:
                normalized[key] = self._decode_uri_field_value(normalized[key])
        return normalized

    def _normalize_record_for_write(self, record: Dict[str, Any]) -> Dict[str, Any]:
        normalized = dict(record)
        for key in self._URI_FIELD_NAMES:
            if key in normalized:
                normalized[key] = self._encode_uri_field_value(normalized[key])
        if self._TEXT_FIELD_BYTE_LIMIT is not None:
            for field in self._TRUNCATABLE_TEXT_FIELDS:
                value = normalized.get(field)
                if isinstance(value, str):
                    normalized[field] = _truncate_text_field(value, self._TEXT_FIELD_BYTE_LIMIT)
        if self._STRING_FIELD_BYTE_LIMIT is not None:
            for field in self._TRUNCATABLE_STRING_FIELDS:
                value = normalized.get(field)
                if isinstance(value, str):
                    normalized[field] = _truncate_text_field(value, self._STRING_FIELD_BYTE_LIMIT)
        return normalized

    @staticmethod
    def _encode_uri_field_value(value: Any) -> Any:
        if not isinstance(value, str):
            return value
        stripped = value.strip()
        if not stripped.startswith("viking://"):
            return value
        suffix = stripped[len("viking://") :].strip("/")
        return f"/{suffix}" if suffix else "/"

    @staticmethod
    def _decode_uri_field_value(value: Any) -> Any:
        if not isinstance(value, str):
            return value
        stripped = value.strip()
        if stripped.startswith("viking://"):
            return stripped
        if not stripped.startswith("/"):
            return value
        suffix = stripped.strip("/")
        return f"viking://{suffix}" if suffix else "viking://"

    def _normalize_filter_payload_for_write(self, payload: Any) -> Any:
        if isinstance(payload, list):
            return [self._normalize_filter_payload_for_write(item) for item in payload]
        if not isinstance(payload, dict):
            return payload

        field_name = payload.get("field") if isinstance(payload.get("field"), str) else None
        normalized: Dict[str, Any] = {}
        for key, value in payload.items():
            if key in self._URI_FIELD_NAMES:
                normalized[key] = self._encode_uri_field_value(value)
                continue

            if key == "conds" and isinstance(value, list) and field_name in self._URI_FIELD_NAMES:
                normalized[key] = [
                    self._encode_uri_field_value(item) if isinstance(item, str) else item
                    for item in value
                ]
                continue

            if key == "prefix" and field_name in self._URI_FIELD_NAMES:
                normalized[key] = self._encode_uri_field_value(value)
                continue

            normalized[key] = self._normalize_filter_payload_for_write(value)
        return normalized

    def _compile_filter(self, expr: FilterExpr | Dict[str, Any] | None) -> Dict[str, Any]:
        if expr is None:
            return {}
        if isinstance(expr, dict):
            return self._normalize_filter_payload_for_write(expr)
        if isinstance(expr, RawDSL):
            return self._normalize_filter_payload_for_write(expr.payload)
        if isinstance(expr, And):
            conds = [self._compile_filter(c) for c in expr.conds if c is not None]
            conds = [c for c in conds if c]
            if not conds:
                return {}
            if len(conds) == 1:
                return conds[0]
            return {"op": "and", "conds": conds}
        if isinstance(expr, Or):
            conds = [self._compile_filter(c) for c in expr.conds if c is not None]
            conds = [c for c in conds if c]
            if not conds:
                return {}
            if len(conds) == 1:
                return conds[0]
            return {"op": "or", "conds": conds}
        if isinstance(expr, Eq):
            value = (
                self._encode_uri_field_value(expr.value)
                if expr.field in self._URI_FIELD_NAMES
                else expr.value
            )
            payload = {"op": "must", "field": expr.field, "conds": [value]}
            if expr.field in self._URI_FIELD_NAMES:
                payload["para"] = "-d=0"
            return payload
        if isinstance(expr, In):
            values = (
                [self._encode_uri_field_value(v) for v in expr.values]
                if expr.field in self._URI_FIELD_NAMES
                else list(expr.values)
            )
            return {"op": "must", "field": expr.field, "conds": values}
        if isinstance(expr, PathScope):
            path = (
                self._encode_uri_field_value(expr.path)
                if expr.field in self._URI_FIELD_NAMES
                else expr.path
            )
            return {
                "op": "must",
                "field": expr.field,
                "conds": [path],
                "para": f"-d={expr.depth}",
            }
        if isinstance(expr, Range):
            payload: Dict[str, Any] = {"op": "range", "field": expr.field}
            if expr.gte is not None:
                payload["gte"] = expr.gte
            if expr.gt is not None:
                payload["gt"] = expr.gt
            if expr.lte is not None:
                payload["lte"] = expr.lte
            if expr.lt is not None:
                payload["lt"] = expr.lt
            return payload
        if isinstance(expr, Contains):
            return {
                "op": "contains",
                "field": expr.field,
                "substring": expr.substring,
            }
        if isinstance(expr, TimeRange):
            payload: Dict[str, Any] = {"op": "range", "field": expr.field}
            if expr.start is not None:
                payload["gte"] = expr.start
            if expr.end is not None:
                payload["lt"] = expr.end
            return payload
        raise TypeError(f"Unsupported filter expr type: {type(expr)!r}")

    # Backward-compatible aliases: keep old non-underscore names callable.
    def upsert(self, data: Dict[str, Any] | list[Dict[str, Any]]) -> list[str]:
        coll = self.get_collection()
        records = [data] if isinstance(data, dict) else data
        normalized: list[Dict[str, Any]] = []
        ids: list[str] = []
        for item in records:
            record = self._normalize_record_for_write(item)
            record_id = record.get("id") or str(uuid.uuid4())
            record["id"] = record_id
            ids.append(record_id)
            normalized.append(record)
        batch_size = self._DATA_BATCH_SIZE
        if not normalized:
            pass
        elif batch_size and len(normalized) > batch_size:
            for i in range(0, len(normalized), batch_size):
                coll.upsert_data(normalized[i : i + batch_size])
        else:
            coll.upsert_data(normalized)
        return ids

    def _extract_update_ids(self, result: Any, batch: list[Dict[str, Any]]) -> list[str]:
        """Extract updated primary keys from a backend update_data response."""
        if result is None:
            # VikingDB data-plane update succeeds with ``result: null`` and never
            # echoes primary keys; failures already raise on the non-200 status.
            return [str(item["id"]) for item in batch if item.get("id") is not None]
        if not isinstance(result, dict) and hasattr(result, "ids"):
            values = result.ids
            if isinstance(values, list):
                return [str(item) for item in values if item is not None]
            return []
        if isinstance(result, dict):
            for key in ("primary_keys", "ids"):
                values = result.get(key)
                if isinstance(values, list):
                    return [str(item) for item in values if item is not None]
            updated = result.get("updated")
            if isinstance(updated, int) and not isinstance(updated, bool) and updated == len(batch):
                return [str(item["id"]) for item in batch if item.get("id") is not None]
            return []
        if isinstance(result, list):
            return [str(item) for item in result if item is not None]
        return []

    def update_data(
        self, data_list: list[Dict[str, Any]], *, partition_by: str | None = None
    ) -> list[str]:
        if not data_list:
            return []
        normalized = [self._normalize_record_for_write(item) for item in data_list]
        coll = self.get_collection()
        batch_size = self._DATA_BATCH_SIZE
        kwargs = {"partition_by": partition_by} if partition_by is not None else {}
        if not batch_size or len(normalized) <= batch_size:
            return self._extract_update_ids(coll.update_data(normalized, **kwargs), normalized)
        updated_ids: list[str] = []
        for start in range(0, len(normalized), batch_size):
            batch = normalized[start : start + batch_size]
            updated_ids.extend(self._extract_update_ids(coll.update_data(batch, **kwargs), batch))
        return updated_ids

    def get(self, ids: list[str], *, partition_by: str | None = None) -> list[Dict[str, Any]]:
        if not ids:
            return []
        coll = self.get_collection()
        batch_size = self._DATA_BATCH_SIZE

        if not batch_size or len(ids) <= batch_size:
            return self._fetch_and_normalize(coll, ids, partition_by=partition_by)

        records: list[Dict[str, Any]] = []
        for i in range(0, len(ids), batch_size):
            records.extend(
                self._fetch_and_normalize(coll, ids[i : i + batch_size], partition_by=partition_by)
            )
        return records

    def _fetch_and_normalize(
        self, coll: Collection, ids: list[str], *, partition_by: str | None = None
    ) -> list[Dict[str, Any]]:
        result = coll.fetch_data(
            ids, **({"partition_by": partition_by} if partition_by is not None else {})
        )
        records: list[Dict[str, Any]] = []
        if isinstance(result, FetchDataInCollectionResult):
            for item in result.items:
                record = dict(item.fields) if item.fields else {}
                record["id"] = item.id
                records.append(self._normalize_record_for_read(record))
        elif isinstance(result, dict) and "fetch" in result:
            for item in result.get("fetch", []):
                record = dict(item.get("fields", {})) if item.get("fields") else {}
                record_id = item.get("id")
                if record_id:
                    record["id"] = record_id
                records.append(self._normalize_record_for_read(record))
        return records

    def catalog_execute(self, request: Dict[str, Any]) -> Dict[str, Any]:
        """Translate URI encoding only; Catalog semantics belong to the backend."""
        request = dict(request)
        collection = self.get_collection()
        for field in ("uri", "from_uri", "to_uri"):
            if field in request:
                request[field] = self._encode_uri_field_value(request[field])
        if "uris" in request:
            request["uris"] = [self._encode_uri_field_value(uri) for uri in request["uris"]]
        return self._normalize_record_for_read(collection.catalog_execute(request))

    def search_item_groups(
        self,
        *,
        query_vector: Optional[list[float]] = None,
        sparse_query_vector: Optional[Dict[str, float]] = None,
        filter: Optional[Dict[str, Any] | FilterExpr] = None,
        **options: Any,
    ) -> Dict[str, Any]:
        result = self.get_collection().search_item_groups(
            self._index_name,
            dense_vector=query_vector,
            sparse_vector=sparse_query_vector,
            filters=self._compile_filter(filter),
            **options,
        )
        for group in result["groups"]:
            group["entity_uri"] = self._decode_uri_field_value(group["entity_uri"])
            if "candidate_members_uri" in group:
                group["candidate_members_uri"] = [
                    self._decode_uri_field_value(uri) for uri in group["candidate_members_uri"]
                ]
        return result

    def query(
        self,
        *,
        query_vector: Optional[list[float]] = None,
        sparse_query_vector: Optional[Dict[str, float]] = None,
        filter: Optional[Dict[str, Any] | FilterExpr] = None,
        limit: int = 10,
        offset: int = 0,
        output_fields: Optional[list[str]] = None,
        order_by: Optional[str] = None,
        order_desc: bool = False,
        advance: Optional[Dict[str, Any]] = None,
    ) -> list[Dict[str, Any]]:
        decay_request = (advance or {}).get("time_decay")
        if decay_request is not None and self.mode not in {"opengauss", "pgvector"}:
            from openviking.utils.time_decay import (
                build_time_decay_fusion_spec,
                build_time_decay_post_process_ops,
            )
            from openviking.utils.time_utils import parse_iso_datetime

            protection = decay_request["protection"]
            origin = parse_iso_datetime(decay_request["origin"])
            if self.mode in {"local", "cuvs", "http"}:
                spec = build_time_decay_fusion_spec(protection=protection, origin=origin)
                advance = {
                    "time_decay": {
                        "field": spec.field,
                        "origin_ms": spec.origin_ms,
                        "offset_ms": spec.offset_ms,
                        "scale_ms": spec.scale_ms,
                        "decay": spec.decay,
                    }
                }
            elif self.mode in {"vikingdb", "volcengine"}:
                advance = {
                    "post_process_ops": build_time_decay_post_process_ops(
                        protection=protection, origin=origin
                    )
                }
            else:
                raise NotImplementedError(f"Time decay is not supported by {self.mode}")
        coll = self.get_collection()
        vectordb_filter = self._compile_filter(filter)

        if query_vector or sparse_query_vector:
            result = coll.search_by_vector(
                index_name=self._index_name,
                dense_vector=query_vector,
                sparse_vector=sparse_query_vector,
                limit=limit,
                offset=offset,
                filters=vectordb_filter,
                output_fields=output_fields,
                advance=advance,
                return_detail_info=decay_request is not None,
            )
        elif order_by:
            result = coll.search_by_scalar(
                index_name=self._index_name,
                field=order_by,
                order="desc" if order_desc else "asc",
                limit=limit,
                offset=offset,
                filters=vectordb_filter,
                output_fields=output_fields,
            )
        else:
            # Approximate random sampling with a client-generated random
            # vector so every backend behaves consistently.
            dim = self._dimension
            if dim <= 0:
                dim = next(
                    (
                        field["Dim"]
                        for field in coll.get_meta_data().get("Fields", [])
                        if field.get("FieldName") == "vector"
                    ),
                    0,
                )
            if dim <= 0:
                raise ValueError("Vector collection dimension is unavailable")
            random_vector = [random.uniform(-1, 1) for _ in range(dim)]
            result = coll.search_by_vector(
                index_name=self._index_name,
                dense_vector=random_vector,
                limit=limit,
                offset=offset,
                filters=vectordb_filter,
                output_fields=output_fields,
            )

        records: list[Dict[str, Any]] = []
        for item in result.data:
            record = dict(item.fields) if item.fields else {}
            record["id"] = item.id
            record["_score"] = _normalize_result_score(item.score)
            if item.origin_score is not None:
                record["_origin_score"] = _normalize_result_score(item.origin_score)
            if item.addition_score is not None:
                record["_time_score"] = _normalize_result_score(item.addition_score)
            record = self._normalize_record_for_read(record)
            records.append(record)
        return records

    def search_by_random(
        self,
        *,
        filter: Optional[Dict[str, Any] | FilterExpr] = None,
        limit: int = 10,
        offset: int = 0,
        output_fields: Optional[list[str]] = None,
        advance: Optional[Dict[str, Any]] = None,
    ) -> list[Dict[str, Any]]:
        coll = self.get_collection()
        result = coll.search_by_random(
            index_name=self._index_name,
            limit=limit,
            offset=offset,
            filters=self._compile_filter(filter),
            output_fields=output_fields,
            advance=advance,
        )

        records: list[Dict[str, Any]] = []
        for item in result.data:
            record = dict(item.fields) if item.fields else {}
            record["id"] = item.id
            record["_score"] = _normalize_result_score(item.score)
            record = self._normalize_record_for_read(record)
            records.append(record)
        return records

    def delete(
        self,
        *,
        ids: Optional[list[str]] = None,
        filter: Optional[Dict[str, Any] | FilterExpr] = None,
        partition_by: str | None = None,
        preserve_item_root_id: str | None = None,
    ) -> int:
        """Submit IDs for deletion in batches, without waiting for index visibility."""
        coll = self.get_collection()
        batch_size = self._DATA_BATCH_SIZE or 100
        if ids is not None:
            for start in range(0, len(ids), batch_size):
                coll.delete_data(
                    ids[start : start + batch_size],
                    **({"partition_by": partition_by} if partition_by is not None else {}),
                )
            return len(ids)
        if filter is None:
            return 0

        output_fields = ["id", "item_uuids"] if preserve_item_root_id is not None else ["id"]
        # Enumerate before deleting so our own deletes cannot shift offset pages.
        # Spool only IDs to disk to keep memory bounded for large accounts.
        with TemporaryFile(mode="w+t", encoding="utf-8") as pending_ids:
            offset = 0
            deleted_count = 0
            while True:
                matched = self.query(
                    filter=filter,
                    limit=batch_size,
                    offset=offset,
                    output_fields=output_fields,
                    order_by="updated_at",
                    order_desc=False,
                )
                if not matched:
                    break
                offset += len(matched)
                batch_ids = [record["id"] for record in matched]
                if preserve_item_root_id is not None and any(
                    row["id"] == preserve_item_root_id and row.get("item_uuids") for row in matched
                ):
                    # The scalar index can return an inherited UUID. Check the stored root.
                    root = self.get([preserve_item_root_id], partition_by=partition_by)
                    if any(row.get("item_uuids") for row in root):
                        batch_ids = [
                            record_id
                            for record_id in batch_ids
                            if record_id != preserve_item_root_id
                        ]
                if batch_ids:
                    pending_ids.write(json.dumps(batch_ids) + "\n")
                    deleted_count += len(batch_ids)
                if len(matched) < batch_size:
                    break

            pending_ids.seek(0)
            for batch in pending_ids:
                coll.delete_data(
                    json.loads(batch),
                    **({"partition_by": partition_by} if partition_by is not None else {}),
                )
            return deleted_count

    @staticmethod
    def _coerce_int(value: Any) -> Optional[int]:
        if isinstance(value, bool):
            return None
        if isinstance(value, int):
            return value
        if isinstance(value, float) and value.is_integer():
            return int(value)
        if isinstance(value, str):
            stripped = value.strip()
            if stripped.isdigit():
                return int(stripped)
        return None

    @staticmethod
    def _extract_count_total(agg: Dict[str, Any]) -> Optional[int]:
        for key in ("_total", "__TOTAL__", "__total_count__"):
            if key not in agg:
                continue
            parsed_total = CollectionAdapter._coerce_int(agg.get(key))
            if parsed_total is not None:
                return parsed_total
        return None

    def count(self, filter: Optional[Dict[str, Any] | FilterExpr] = None) -> int:
        coll = self.get_collection()
        result = coll.aggregate_data(
            index_name=self._index_name,
            op="count",
            filters=self._compile_filter(filter),
        )
        parsed_total = self._extract_count_total(result.agg)
        if parsed_total is not None:
            return parsed_total

        raise RuntimeError("Vector backend returned an invalid count result")

    def strict_count(self, filter: Optional[Dict[str, Any] | FilterExpr] = None) -> int:
        """Count records and reject responses without an explicit total."""
        coll = self.get_collection()
        result = coll.aggregate_data(
            index_name=self._index_name,
            op="count",
            filters=self._compile_filter(filter),
        )
        parsed_total = self._extract_count_total(result.agg)
        if parsed_total is None:
            raise RuntimeError("Vector backend returned an invalid count response")
        return parsed_total

    def search_by_keywords(
        self,
        keywords: Optional[list[str]] = None,
        query: Optional[str] = None,
        limit: int = 10,
        offset: int = 0,
        filter: Optional[Dict[str, Any] | FilterExpr] = None,
        output_fields: Optional[list[str]] = None,
        mode: Optional[str] = None,
        fields: Optional[list[str]] = None,
        bm25_k1: Optional[float] = None,
        bm25_b: Optional[float] = None,
        advance: Optional[Dict[str, Any]] = None,
    ) -> list[Dict[str, Any]]:
        coll = self.get_collection()
        compiled_filter = self._compile_filter(filter)
        logger.debug(
            "Keyword search prepared keyword_count=%d query_length=%d limit=%s offset=%s has_filter=%s",
            # input params choose either keywords or query
            len(keywords or ()),
            len(query or ""),
            limit,
            offset,
            bool(compiled_filter),
        )
        result = coll.search_by_keywords(
            index_name=self._index_name,
            keywords=keywords,
            query=query,
            mode=mode,
            fields=fields,
            limit=limit,
            offset=offset,
            filters=compiled_filter,
            output_fields=output_fields,
            bm25_k1=bm25_k1,
            bm25_b=bm25_b,
            advance=advance,
        )
        records: list[Dict[str, Any]] = []
        for item in result.data:
            record = dict(item.fields) if item.fields else {}
            record["id"] = item.id
            raw_score = item.score if item.score is not None else 0.0
            if not math.isfinite(raw_score):
                raw_score = 0.0
            record["_score"] = raw_score
            record = self._normalize_record_for_read(record)
            records.append(record)
        return records

    def clear(self) -> bool:
        self.get_collection().delete_all_data()
        return True
