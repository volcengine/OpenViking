# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""VikingDB storage backend for OpenViking."""

from __future__ import annotations

import asyncio
import re
import threading
import time
import uuid
from collections import defaultdict
from contextlib import asynccontextmanager
from dataclasses import dataclass, field
from datetime import datetime, timezone
from functools import wraps
from typing import (
    Any,
    AsyncIterator,
    Awaitable,
    Callable,
    Container,
    Dict,
    Iterable,
    List,
    Literal,
    Mapping,
    Optional,
    Protocol,
)

from openviking.concurrency import FILE_TASK_CONCURRENCY, bounded_map
from openviking.core.namespace import (
    resolve_uri,
    uri_parts,
    visible_roots,
)
from openviking.observability.log_safety import safe_log_fields, safe_uri_for_log, short_hash
from openviking.server.identity import RequestContext, Role
from openviking.service.task_tracker_concurrency import KeyedAsyncLockPool, run_to_completion
from openviking.storage.acl import (
    ACL_CONTEXT_FIELDS,
    ACL_GRANT_FIELDS,
    ACL_MODE_FIELD,
    EMPTY_ACL_GRANT,
    AclAction,
    AclManager,
    AclUpdate,
    acl_filter,
    is_acl_uri,
)
from openviking.storage.expr import And, Eq, FilterExpr, In, Or, PathScope, Range, RawDSL
from openviking.storage.scope_filter import build_scope_filter, merge_filters
from openviking.storage.vector_ids import vector_record_id
from openviking.storage.vector_migration import (
    rewrite_transfer_uri,
    rewrite_vector_record,
    uri_in_transfer_scope,
)
from openviking.storage.vectordb.collection.collection import Collection
from openviking.storage.vectordb.collection.result import UpdateResult
from openviking.storage.vectordb.utils.logging_init import init_cpp_logging
from openviking.storage.vectordb_adapters import create_collection_adapter
from openviking.utils.tags import (
    merge_search_tags,
    normalize_search_tags,
    preserve_memory_type_tag,
)
from openviking.utils.time_decay import parse_duration_ms
from openviking.utils.time_utils import get_current_timestamp, parse_iso_datetime
from openviking_cli.exceptions import (
    ConflictError,
    InvalidArgumentError,
    PermissionDeniedError,
    UnimplementedError,
)
from openviking_cli.utils import get_logger
from openviking_cli.utils.config.vectordb_config import DEFAULT_INDEX_NAME, VectorDBBackendConfig

logger = get_logger(__name__)

_LOCAL_PURE_DENSE_SCORE_SCALES = {
    "cosine": "cosine_affine_0_1",
    "ip": "inner_product",
    "l2": "one_minus_squared_l2",
}

RETRIEVAL_OUTPUT_FIELDS = [
    "uri",
    "level",
    "context_type",
    "abstract",
    "active_count",
    "updated_at",
    "search_tags",
]

LOOKUP_OUTPUT_FIELDS = [
    "uri",
    "level",
    "active_count",
]

FETCH_BY_URI_OUTPUT_FIELDS = [
    "id",
    "uri",
    "type",
    "context_type",
    "created_at",
    "updated_at",
    "active_count",
    "level",
    "name",
    "description",
    "tags",
    "search_tags",
    "abstract",
    "account_id",
    "owner_user_id",
]

# Fields an incremental diff needs from existing target records. md5 is listed
# explicitly because the default lookup projection omits it; a missing value
# means "unknown" and the caller falls back to reading file bytes.
INCREMENTAL_DIFF_OUTPUT_FIELDS = [
    "id",
    "uri",
    "level",
    "abstract",
    "md5",
]

INCREMENTAL_INVENTORY_OUTPUT_FIELDS = ["id", "uri", "level", "md5"]

INCREMENTAL_HYDRATION_OUTPUT_FIELDS = [
    "id",
    "uri",
    "type",
    "context_type",
    "created_at",
    "updated_at",
    "active_count",
    "level",
    "name",
    "description",
    "tags",
    "search_tags",
    "abstract",
    "md5",
    "account_id",
    "owner_user_id",
    ACL_MODE_FIELD,
    *ACL_GRANT_FIELDS,
]

VIKINGDB_CONTENT_MAX_SIZE = 1024 * 1024

# The original record, its source scope and its destination URI.
_VectorTransferRow = tuple[Dict[str, Any], str, str]


class _TransferEntryView(Protocol):
    """The URI and overwrite fields of a filesystem transfer entry."""

    @property
    def source_uri(self) -> str: ...

    @property
    def target_uri(self) -> str: ...

    @property
    def target_exists(self) -> bool: ...


@dataclass(frozen=True)
class UpsertOptions:
    partial_update: bool = False
    search_tag_mode: str = "replace"
    acl_update: AclUpdate | None = None


@dataclass(frozen=True)
class _PreparedVectorTransfer:
    """Read-only transfer data used within one request's filesystem lease."""

    account_id: str
    target_uri: str
    recursive: bool
    source_records: tuple[Dict[str, Any], ...]
    batches: int
    affected_target_ids: tuple[str, ...] = ()
    target_acl_fields: Dict[str, Dict[str, Any]] = field(default_factory=dict)
    writes: tuple[_VectorTransferRow, ...] = ()
    item_targets: dict[str, str] = field(default_factory=dict)


@dataclass
class VectorTransferResult:
    """Counts produced by one strict online vector URI transfer."""

    scanned: int = 0
    written: int = 0
    deleted: int = 0
    restored: int = 0
    batches: int = 0
    source_acl: Dict[str, Dict[str, Any]] = field(default_factory=dict)


class VectorTransferRollbackError(RuntimeError):
    """Raised when a vector transfer and its compensation both fail."""

    def __init__(self, message: str, *, phase: str, residual_count: int):
        super().__init__(message)
        self.phase = phase
        self.residual_count = residual_count


def normalize_upsert_options(
    options: UpsertOptions | Mapping[str, Any] | None = None,
) -> UpsertOptions:
    if options is None:
        return UpsertOptions()
    if isinstance(options, UpsertOptions):
        return options
    return UpsertOptions(
        partial_update=bool(options.get("partial_update", False)),
        search_tag_mode=str(options.get("search_tag_mode", "replace")),
        acl_update=(
            AclUpdate.model_validate(options["acl_update"])
            if options.get("acl_update") is not None
            else None
        ),
    )


async def _wait_for_task_completion_despite_cancellation(
    task: asyncio.Task[Any],
) -> Optional[asyncio.CancelledError]:
    """Wait for an offloaded lifecycle operation without leaking its state."""

    pending_cancellation: Optional[asyncio.CancelledError] = None
    while not task.done():
        try:
            await asyncio.shield(task)
        except asyncio.CancelledError as exc:
            # A child that cancels itself did not complete the lifecycle
            # operation and must still be reported by ``task.result()``.
            if not task.cancelled() and pending_cancellation is None:
                pending_cancellation = exc
        except BaseException:
            # Read the task's exception below so the caller can apply the
            # lifecycle-specific exception ordering.
            if not task.done():
                raise
    return pending_cancellation


class _AsyncVectorAdapter:
    """Thread-offloaded facade for sync vector adapters."""

    def __init__(self, adapter: Any):
        self._adapter = adapter
        self._condition = threading.Condition()
        self._active = 0
        self._closing = False
        self._closed = False

    async def call(self, method_name: str, /, *args: Any, **kwargs: Any) -> Any:
        if method_name == "close":
            return await run_to_completion(lambda: asyncio.to_thread(self._close))
        return await self.run(getattr(self._adapter, method_name), *args, **kwargs)

    async def run(self, func: Any, /, *args: Any, **kwargs: Any) -> Any:
        with self._condition:
            if self._closing:
                raise RuntimeError("Vector adapter is closing")
            self._active += 1
        try:
            return await run_to_completion(lambda: asyncio.to_thread(func, *args, **kwargs))
        finally:
            with self._condition:
                self._active -= 1
                self._condition.notify_all()

    def _close(self) -> None:
        with self._condition:
            self._closing = True
            while self._active:
                self._condition.wait()
            if not self._closed:
                self._adapter.close()
                self._closed = True

    async def collection_meta(
        self, index_name: str, *, raise_on_error: bool = False
    ) -> Dict[str, Any]:
        def _get() -> Dict[str, Any]:
            collection = self._adapter.get_collection()
            meta = (
                collection.get_meta_data(raise_on_error=True)
                if raise_on_error
                else collection.get_meta_data()
            ) or {}
            if self._adapter.mode in {"local", "cuvs"}:
                index_meta = collection.get_index_meta_data(index_name) or {}
                for key in ("VectorIndex", "ScalarIndex"):
                    if key in index_meta:
                        meta[key] = index_meta[key]
            return meta

        return await self.run(_get)

    async def update_collection_description(self, description: str) -> None:
        await self.run(lambda: self._adapter.get_collection().update(description=description))

    async def update_collection_schema(
        self, fields: List[Dict[str, Any]], scalar_index: List[str], index_name: str
    ) -> None:
        def _update() -> None:
            collection = self._adapter.get_collection()
            existing_fields = {
                field.get("FieldName") for field in collection.get_meta_data().get("Fields", [])
            }
            missing_fields = [
                field for field in fields if field.get("FieldName") not in existing_fields
            ]
            if missing_fields:
                collection.update(fields=missing_fields)

            index_meta = collection.get_index_meta_data(index_name) or {}
            current_scalar_index = index_meta.get("ScalarIndex", [])
            indexed_fields = set(current_scalar_index)
            missing_scalar_fields = [field for field in scalar_index if field not in indexed_fields]
            if missing_scalar_fields:
                collection.update_index(
                    index_name,
                    scalar_index=[*current_scalar_index, *missing_scalar_fields],
                )

        await self.run(_update)


def _record_handled_vikingdb_error(error: Exception) -> None:
    """Keep a swallowed backend error available to the outer metrics wrapper."""
    from openviking.metrics.datasources.vikingdb import VikingDBEventDataSource

    VikingDBEventDataSource.record_handled_error(error)


def _backend_operation(method):
    @wraps(method)
    async def call(self, *args, **kwargs):
        async with self.operation():
            from openviking.metrics.datasources.vikingdb import VikingDBEventDataSource

            owns_metric, depth_token, error_token = VikingDBEventDataSource.enter_operation()
            started_at = time.perf_counter()
            try:
                result = await method(self, *args, **kwargs)
            except Exception as error:
                if owns_metric:
                    VikingDBEventDataSource.record_operation(
                        backend=self._mode,
                        access_mode=str(
                            getattr(self._adapter, "config", {}).get("mode") or "default"
                        ),
                        operation=method.__name__,
                        duration_seconds=time.perf_counter() - started_at,
                        error=error,
                    )
                raise
            else:
                if owns_metric:
                    VikingDBEventDataSource.record_operation(
                        backend=self._mode,
                        access_mode=str(
                            getattr(self._adapter, "config", {}).get("mode") or "default"
                        ),
                        operation=method.__name__,
                        duration_seconds=time.perf_counter() - started_at,
                        result=result,
                        error=VikingDBEventDataSource.handled_error(),
                    )
                return result
            finally:
                VikingDBEventDataSource.exit_operation(depth_token, error_token)

    return call


class _SingleAccountBackend:
    """绑定单个 account 的后端实现（内部类）"""

    def __init__(
        self,
        config: VectorDBBackendConfig,
        bound_account_id: Optional[str],
        shared_adapter=None,
    ):
        """
        初始化单 account 后端。

        Args:
            config: VectorDB 配置
            bound_account_id: 绑定的 account_id，None 表示 root 特权模式
            shared_adapter: Optional pre-created adapter to share across backends.
                If provided, reuses the existing adapter (and its underlying
                PersistStore) instead of creating a new one. This avoids
                RocksDB LOCK contention when multiple account backends point
                to the same storage path.
        """
        self._bound_account_id = bound_account_id
        self._operation_condition = threading.Condition()
        self._operations: dict[asyncio.Task, int] = {}
        self._retired = False
        self.vector_dim = config.dimension
        self._adapter = shared_adapter or create_collection_adapter(config)
        self._async_adapter = _AsyncVectorAdapter(self._adapter)
        self._collection_config: Dict[str, Any] = {}
        self._meta_data_cache: Dict[str, Any] = {}
        self._mode = self._adapter.mode
        self._enable_path_glob_override = getattr(config, "enable_path_glob", None)
        self._distance_metric = config.distance_metric
        self._sparse_weight = config.sparse_weight
        self._collection_name = config.name or "context"
        self._index_name = config.index_name or DEFAULT_INDEX_NAME

        logger.debug(
            "_SingleAccountBackend initialized (bound_account_id=%s, mode=%s)",
            short_hash(str(bound_account_id)),
            self._mode,
        )

    def _partition_kwargs(self) -> Dict[str, Any]:
        if getattr(self._adapter, "supports_partition_scope", False) is True:
            return {"partition_by": self._bound_account_id}
        return {}

    @asynccontextmanager
    async def operation(self):
        """Borrow across every I/O step, including nested backend operations."""
        task = asyncio.current_task()
        with self._operation_condition:
            if self._retired and task not in self._operations:
                raise RuntimeError("Account vector backend is closing")
            self._operations[task] = self._operations.get(task, 0) + 1
        try:
            yield
        finally:
            with self._operation_condition:
                self._operations[task] -= 1
                if not self._operations[task]:
                    del self._operations[task]
                self._operation_condition.notify_all()

    def _wait_for_operations(self):
        with self._operation_condition:
            while self._operations:
                self._operation_condition.wait()

    def _get_collection(self) -> Collection:
        return self._adapter.get_collection()

    @property
    def enable_path_glob(self) -> bool:
        """Resolve PathGlob enablement from account configuration and adapter default."""
        configured = getattr(self, "_enable_path_glob_override", None)
        if configured is not None:
            return configured
        return getattr(self._adapter, "enable_path_glob", False) is True

    @property
    def collection_name(self) -> str:
        return self._collection_name

    def _get_meta_data(self, coll: Collection) -> Dict[str, Any]:
        if not self._meta_data_cache:
            self._meta_data_cache = coll.get_meta_data() or {}
        return self._meta_data_cache

    def _filter_known_fields(self, data: Dict[str, Any]) -> Dict[str, Any]:
        try:
            coll = self._get_collection()
            fields = self._get_meta_data(coll).get("Fields", [])
            allowed = {item.get("FieldName") for item in fields}
            return {k: v for k, v in data.items() if k in allowed and v is not None}
        except Exception:
            return data

    def _prepare_upsert_payload(self, data: Dict[str, Any]) -> Dict[str, Any]:
        """Drop runtime-only or stale legacy fields before writing back to the current schema."""
        self._validate_vector_dimension(data.get("vector"))
        payload = {k: v for k, v in data.items() if v is not None}
        if payload.get("item_uuids"):
            payload.setdefault("item_attrs", [])
        filtered = self._filter_known_fields(payload)
        if payload.get("item_uuids") and not {"item_uuids", "item_attrs"} <= filtered.keys():
            raise ValueError("Item root indexing requires item_uuids and item_attrs fields")
        result = {k: v for k, v in filtered.items() if v is not None}
        # Raw writes (including transfer rollback) also encode explicit empty grants.
        for grant_field in ACL_GRANT_FIELDS:
            if result.get(grant_field) == []:
                result[grant_field] = [EMPTY_ACL_GRANT]
        # Full-record writes must not carry legacy invalid tags through a merge.
        if "search_tags" in result:
            result["search_tags"] = normalize_search_tags(
                result["search_tags"], discard_invalid=True
            )

        # Ensure text fields required by the schema are present (even if empty).
        # VikingDB requires all schema-defined fields in upsert data.
        try:
            coll = self._get_collection()
            meta = self._get_meta_data(coll)
            for field in meta.get("Fields", []):
                if field.get("FieldType") == "text" and field.get("FieldName") not in result:
                    result[field["FieldName"]] = ""
        except Exception:
            pass

        # ``content`` (full text) is only meaningful for VikingDB-backed backends,
        # which use it for server-side full-text grep. Every other backend leaves
        # ``USE_CONTENT_FIELD=False`` and gets ``content`` dropped here, so its large
        # payload can't blow past the local engine's per-field byte limit. A new backend
        # that doesn't need ``content`` requires no extra code.
        if self._adapter.USE_CONTENT_FIELD:
            content = result.get("content")
            if isinstance(content, (str, bytes)):
                result["content"] = content[:VIKINGDB_CONTENT_MAX_SIZE]
        else:
            result.pop("content", None)

        return result

    def _prepare_upsert_payloads(self, data_list: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
        """Prepare a batch in one worker-thread handoff."""
        return [self._prepare_upsert_payload(data) for data in data_list]

    def _prepare_update_payload(self, data: Dict[str, Any]) -> Dict[str, Any]:
        """Prepare a strict partial update without inventing omitted fields."""
        self._validate_vector_dimension(data.get("vector"))
        payload = self._filter_known_fields(
            {key: value for key, value in data.items() if value is not None}
        )
        if "search_tags" in payload:
            payload["search_tags"] = normalize_search_tags(
                payload["search_tags"], discard_invalid=True
            )
        if self._adapter.USE_CONTENT_FIELD:
            content = payload.get("content")
            if isinstance(content, (str, bytes)):
                payload["content"] = content[:VIKINGDB_CONTENT_MAX_SIZE]
        else:
            payload.pop("content", None)
        return payload

    def _validate_vector_dimension(self, vector) -> None:
        if vector is not None and self.vector_dim and len(vector) != self.vector_dim:
            raise ValueError(
                f"Dense vector dimension mismatch: expected {self.vector_dim}, got {len(vector)}"
            )

    def _bind_upsert_payload(self, data: Dict[str, Any]) -> Dict[str, Any]:
        """Copy a record, enforce its bound account, and apply write defaults."""
        payload = dict(data)
        if self._bound_account_id:
            account_id = payload.get("account_id")
            if account_id and account_id != self._bound_account_id:
                raise PermissionError(
                    "record account_id does not match the request context account_id"
                )
            payload["account_id"] = self._bound_account_id

        context_type = payload.get("context_type")
        if context_type and context_type not in VikingVectorIndexBackend.ALLOWED_CONTEXT_TYPES:
            raise ValueError(
                f"Invalid context_type: {context_type}. "
                f"Must be one of {sorted(VikingVectorIndexBackend.ALLOWED_CONTEXT_TYPES)}"
            )

        if not payload.get("id"):
            payload["id"] = str(uuid.uuid4())
        return payload

    @staticmethod
    def _is_not_found_error(exc: Exception) -> bool:
        message = str(exc).lower()
        return "not found" in message or "does not exist" in message

    async def _refresh_meta_data_async(self) -> None:
        self._meta_data_cache = await self._async_adapter.collection_meta(self._index_name)

    # =========================================================================
    # Collection Management
    # =========================================================================

    @_backend_operation
    async def create_collection(self, name: str, schema: Dict[str, Any]) -> bool:
        try:
            collection_meta = dict(schema)
            vector_dim = None
            for field in collection_meta.get("Fields", []):
                if field.get("FieldType") == "vector":
                    vector_dim = field.get("Dim")
                    break

            created = await self._async_adapter.call(
                "create_collection",
                name=name,
                schema=collection_meta,
                distance=self._distance_metric,
                sparse_weight=self._sparse_weight,
                index_name=self._index_name,
            )
            if not created:
                return False

            self._collection_config = {
                "vector_dim": vector_dim,
                "distance": self._distance_metric,
                "schema": schema,
            }
            await self._refresh_meta_data_async()
            logger.debug("Created collection: %s", short_hash(str(name)))
            return True
        except Exception as e:
            logger.error(
                "Error creating collection %s: %s", short_hash(str(name)), type(e).__name__
            )
            _record_handled_vikingdb_error(e)
            return False

    @_backend_operation
    async def drop_collection(self) -> bool:
        try:
            dropped = await self._async_adapter.call("drop_collection")
            if dropped:
                self._collection_config = {}
                self._meta_data_cache = {}
            return dropped
        except Exception as e:
            logger.error("Error dropping collection: %s", type(e).__name__)
            _record_handled_vikingdb_error(e)
            return False

    @_backend_operation
    async def collection_exists(self) -> bool:
        return await self._async_adapter.call("collection_exists")

    @_backend_operation
    async def get_collection_info(self) -> Optional[Dict[str, Any]]:
        if not await self.collection_exists():
            return None
        meta = (
            await self._async_adapter.collection_meta(self._index_name)
            if self._mode in {"local", "cuvs"}
            else {}
        )
        vector_index = meta.get("VectorIndex") or {}
        distance_metric = vector_index.get("Distance")
        if not isinstance(distance_metric, str):
            distance_metric = None
        vector_dim = (
            vector_index.get("Dimension")
            or self._collection_config.get("vector_dim")
            or next(
                (
                    field.get("Dim")
                    for field in meta.get("Fields", [])
                    if field.get("FieldType") == "vector"
                ),
                None,
            )
        )
        return {
            "name": self._collection_name,
            "backend": self._mode,
            "index_name": self._index_name,
            "vector_dim": vector_dim,
            "count": await self.count(),
            "status": "active",
            "distance_metric": distance_metric,
            "pure_dense_score_scale": (
                _LOCAL_PURE_DENSE_SCORE_SCALES.get(distance_metric, "backend_defined")
                if self._mode == "local" and distance_metric is not None
                else "backend_defined"
            ),
        }

    @_backend_operation
    async def get_collection_meta(
        self, *, raise_on_error: bool = False
    ) -> Optional[Dict[str, Any]]:
        if not await self.collection_exists():
            return None
        return await self._async_adapter.collection_meta(
            self._index_name,
            raise_on_error=raise_on_error,
        )

    @_backend_operation
    async def update_collection_description(self, description: str) -> bool:
        if not await self.collection_exists():
            return False
        await self._async_adapter.update_collection_description(description)
        await self._refresh_meta_data_async()
        return True

    @_backend_operation
    async def update_collection_schema(
        self, fields: List[Dict[str, Any]], scalar_index: List[str]
    ) -> None:
        await self._async_adapter.update_collection_schema(fields, scalar_index, self._index_name)
        await self._refresh_meta_data_async()

    # =========================================================================
    # Data Operations (with tenant enforcement)
    # =========================================================================

    @_backend_operation
    async def upsert(
        self,
        data: Dict[str, Any],
        options: UpsertOptions | Mapping[str, Any] | None = None,
    ) -> str:
        options = normalize_upsert_options(options)
        try:
            payload = self._bind_upsert_payload(data)
        except (PermissionError, ValueError) as exc:
            logger.info("Rejecting upsert: %s", type(exc).__name__)
            _record_handled_vikingdb_error(exc)
            return ""

        if options.partial_update:
            try:
                existing_records = await self._async_adapter.call(
                    "get", [payload["id"]], **self._partition_kwargs()
                )
                if self._bound_account_id:
                    existing_records = [
                        record
                        for record in existing_records
                        if record.get("account_id") == self._bound_account_id
                    ]
            except Exception as e:
                logger.debug(
                    "Error reading existing record before partial update: %s", type(e).__name__
                )
                raise

            if existing_records:
                existing = dict(existing_records[0])
                if options.search_tag_mode == "append" and payload.get("search_tags") is not None:
                    payload["search_tags"] = merge_search_tags(
                        existing.get("search_tags"),
                        payload.get("search_tags"),
                    )
                existing.update({k: v for k, v in payload.items() if v is not None})
                payload = existing

        payload = await self._async_adapter.run(self._prepare_upsert_payload, payload)
        ids = await self._async_adapter.call("upsert", payload)
        return ids[0] if ids else ""

    @_backend_operation
    async def upsert_many(self, data_list: List[Dict[str, Any]]) -> List[str]:
        """Bulk full-record upsert through one adapter call.

        The batch is validated before the adapter is invoked. Partial-update
        semantics intentionally remain on :meth:`upsert`, where each existing
        record is read and merged independently. Returned IDs preserve input
        order; invalid batches raise before the adapter is invoked.
        """
        if not data_list:
            return []

        payloads = await self._prepare_bound_upserts(data_list)
        ids = await self._async_adapter.call("upsert", payloads)
        normalized_ids = [str(item) for item in (ids or []) if item is not None]
        expected_ids = [str(payload["id"]) for payload in payloads]
        if normalized_ids != expected_ids:
            raise RuntimeError(
                "bulk upsert adapter returned IDs that do not match the input count and order "
                f"(expected {len(expected_ids)}, got {len(normalized_ids)})"
            )
        return normalized_ids

    async def _prepare_bound_upserts(self, data_list: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
        payloads: List[Dict[str, Any]] = []
        seen_ids: set[str] = set()
        for index, data in enumerate(data_list):
            try:
                payload = self._bind_upsert_payload(data)
            except PermissionError as exc:
                raise PermissionError(f"record at index {index}: {exc}") from exc
            except ValueError as exc:
                raise ValueError(f"record at index {index}: {exc}") from exc
            record_id = str(payload["id"])
            if record_id in seen_ids:
                raise ValueError(f"duplicate record id at index {index}")
            seen_ids.add(record_id)
            payloads.append(payload)

        return await self._async_adapter.run(self._prepare_upsert_payloads, payloads)

    async def begin_bulk_ingest(self) -> None:
        await self._async_adapter.call("begin_bulk_ingest")

    async def end_bulk_ingest(self) -> None:
        await self._async_adapter.call("end_bulk_ingest")

    @_backend_operation
    async def update(self, data: Dict[str, Any]) -> UpdateResult:
        """Strict update path. The target record must already exist."""
        try:
            payload = dict(data)
            logger.debug(
                "Vector update account scope resolved",
                extra=safe_log_fields({"account_id": self._bound_account_id}),
            )

            if self._bound_account_id and not payload.get("account_id"):
                payload["account_id"] = self._bound_account_id

            if not payload.get("id"):
                raise ValueError("id is required for update")

            context_type = payload.get("context_type")
            if context_type and context_type not in VikingVectorIndexBackend.ALLOWED_CONTEXT_TYPES:
                allowed = sorted(VikingVectorIndexBackend.ALLOWED_CONTEXT_TYPES)
                raise ValueError(f"Invalid context_type: {context_type}. Must be one of {allowed}")

            payload = await self._async_adapter.run(self._prepare_update_payload, payload)
            ids = await self._async_adapter.call(
                "update_data", [payload], **self._partition_kwargs()
            )
            normalized_ids = [str(item) for item in (ids or []) if item is not None]
            return UpdateResult(
                ok=bool(normalized_ids),
                ids=normalized_ids,
                updated_count=len(normalized_ids),
                error_code=None if normalized_ids else "UPDATE_FAILED",
                error_message=None
                if normalized_ids
                else "update completed without any updated ids",
            )
        except ValueError as e:
            _record_handled_vikingdb_error(e)
            message = str(e)
            error_code = "NOT_FOUND" if "not found" in message.lower() else "INVALID_ARGUMENT"
            return UpdateResult(
                ok=False,
                ids=[],
                updated_count=0,
                error_code=error_code,
                error_message=message,
            )
        except Exception as e:
            logger.error("Error updating record: %s", type(e).__name__)
            _record_handled_vikingdb_error(e)
            return UpdateResult(
                ok=False,
                ids=[],
                updated_count=0,
                error_code="UPDATE_FAILED",
                error_message=str(e),
            )

    @_backend_operation
    async def get(self, ids: List[str]) -> List[Dict[str, Any]]:
        try:
            records = await self._async_adapter.call("get", ids, **self._partition_kwargs())
            if self._bound_account_id:
                records = [r for r in records if r.get("account_id") == self._bound_account_id]
            return records
        except Exception as e:
            logger.debug("Error getting records: %s", type(e).__name__)
            raise

    def _with_account_filter(
        self, filter: Optional[Dict[str, Any] | FilterExpr]
    ) -> Optional[FilterExpr]:
        if not self._bound_account_id:
            if isinstance(filter, dict):
                return RawDSL(filter)
            return filter
        account_filter = Eq("account_id", self._bound_account_id)
        if not filter:
            return account_filter
        if isinstance(filter, dict):
            filter = RawDSL(filter)
        return And([account_filter, filter])

    @_backend_operation
    async def get_strict(self, ids: List[str]) -> List[Dict[str, Any]]:
        """Fetch records without converting backend errors to misses."""
        records = await self._async_adapter.call("get", ids, **self._partition_kwargs())
        if self._bound_account_id:
            records = [r for r in records if r.get("account_id") == self._bound_account_id]
        return records

    @_backend_operation
    async def strict_get(self, ids: List[str]) -> List[Dict[str, Any]]:
        """Transaction alias for strict record reads."""
        return await self.get_strict(ids)

    @_backend_operation
    async def strict_delete(
        self, ids: List[str], *, records: List[Dict[str, Any]] | None = None
    ) -> int:
        """Delete transaction records and propagate every backend failure."""
        if self._bound_account_id:
            if records is None:
                records = await self.strict_get(ids)
                ids = [str(record["id"]) for record in records if record.get("id")]
            else:
                requested = set(ids)
                ids = [
                    str(record["id"])
                    for record in records
                    if record.get("account_id") == self._bound_account_id
                    and str(record.get("id")) in requested
                ]
        if not ids:
            return 0
        return int(
            await self._async_adapter.call("delete", ids=ids, **self._partition_kwargs()) or 0
        )

    @_backend_operation
    async def strict_query(
        self,
        *,
        filter: Optional[Dict[str, Any] | FilterExpr] = None,
        limit: int = 10,
        offset: int = 0,
        output_fields: Optional[List[str]] = None,
        order_by: Optional[str] = None,
        order_desc: bool = False,
    ) -> List[Dict[str, Any]]:
        """Query transaction records without fail-open exception handling."""
        return await self._async_adapter.call(
            "query",
            query_vector=None,
            sparse_query_vector=None,
            filter=self._with_account_filter(filter),
            limit=limit,
            offset=offset,
            output_fields=output_fields,
            order_by=order_by,
            order_desc=order_desc,
        )

    @_backend_operation
    async def strict_count(self, filter: Optional[Dict[str, Any] | FilterExpr] = None) -> int:
        """Count transaction records without converting backend errors to zero."""
        return int(
            await self._async_adapter.call("strict_count", filter=self._with_account_filter(filter))
        )

    @_backend_operation
    async def delete(self, ids: List[str]) -> int:
        try:
            if self._bound_account_id:
                records = await self.get(ids)
                valid_ids = [r["id"] for r in records if r.get("id")]
                if len(valid_ids) != len(ids):
                    logger.warning("Attempted to delete records outside bound account")
                ids = valid_ids

            return await self._async_adapter.call("delete", ids=ids, **self._partition_kwargs())
        except Exception as e:
            logger.debug("Error deleting records: %s", type(e).__name__)
            raise

    @_backend_operation
    async def delete_by_filter(
        self, filter: FilterExpr, *, preserve_item_root_id: str | None = None
    ) -> int:
        """Root-only: 直接通过 filter 删除"""
        try:
            options = self._partition_kwargs()
            if preserve_item_root_id is not None:
                options["preserve_item_root_id"] = preserve_item_root_id
            return await self._async_adapter.call("delete", filter=filter, **options)
        except Exception as e:
            logger.debug("Error deleting by filter: %s", type(e).__name__)
            raise

    @_backend_operation
    async def exists(self, id: str) -> bool:
        return len(await self.get([id])) > 0

    @_backend_operation
    async def fetch_by_uri(self, uri: str) -> Optional[Dict[str, Any]]:
        try:
            records = await self.filter(
                filter={"op": "must", "field": "uri", "conds": [uri]},
                limit=2,
                output_fields=FETCH_BY_URI_OUTPUT_FIELDS,
            )
            if len(records) == 1:
                return records[0]
            return None
        except Exception as e:
            logger.debug(
                "Error fetching record by URI %s: %s", safe_uri_for_log(str(uri)), type(e).__name__
            )
            raise

    @_backend_operation
    async def query(
        self,
        query_vector: Optional[List[float]] = None,
        sparse_query_vector: Optional[Dict[str, float]] = None,
        filter: Optional[Dict[str, Any] | FilterExpr] = None,
        limit: int = 10,
        offset: int = 0,
        output_fields: Optional[List[str]] = None,
        order_by: Optional[str] = None,
        order_desc: bool = False,
        advance: Optional[Dict[str, Any]] = None,
    ) -> List[Dict[str, Any]]:
        self._validate_vector_dimension(query_vector)
        try:
            logger.debug("Vector query prepared has_filter=%s", bool(filter))
            if self._bound_account_id:
                account_filter = Eq("account_id", self._bound_account_id)
                if filter:
                    if isinstance(filter, dict):
                        filter = RawDSL(filter)
                    filter = And([account_filter, filter])
                else:
                    filter = account_filter
                logger.debug("Vector query account filter applied")

            return await self._async_adapter.call(
                "query",
                query_vector=query_vector,
                sparse_query_vector=sparse_query_vector,
                filter=filter,
                limit=limit,
                offset=offset,
                output_fields=output_fields,
                order_by=order_by,
                order_desc=order_desc,
                advance=advance,
            )
        except Exception as e:
            logger.debug("Error querying collection: %s", type(e).__name__)
            raise

    @_backend_operation
    async def search_item_groups(
        self,
        *,
        query_vector: Optional[List[float]] = None,
        sparse_query_vector: Optional[Dict[str, float]] = None,
        filter: Optional[Dict[str, Any] | FilterExpr] = None,
        **options: Any,
    ) -> Dict[str, Any]:
        self._validate_vector_dimension(query_vector)
        return await self._async_adapter.call(
            "search_item_groups",
            query_vector=query_vector,
            sparse_query_vector=sparse_query_vector,
            filter=self._with_account_filter(filter),
            **options,
        )

    @_backend_operation
    async def search_by_random(
        self,
        filter: Optional[Dict[str, Any] | FilterExpr] = None,
        limit: int = 10,
        offset: int = 0,
        output_fields: Optional[List[str]] = None,
        advance: Optional[Dict[str, Any]] = None,
    ) -> List[Dict[str, Any]]:
        try:
            return await self._async_adapter.call(
                "search_by_random",
                filter=self._with_account_filter(filter),
                limit=limit,
                offset=offset,
                output_fields=output_fields,
                advance=advance,
            )
        except Exception as e:
            logger.debug("Error searching collection by random: %s", type(e).__name__)
            raise

    @_backend_operation
    async def search(
        self,
        query_vector: Optional[List[float]] = None,
        sparse_query_vector: Optional[Dict[str, float]] = None,
        filter: Optional[Dict[str, Any] | FilterExpr] = None,
        limit: int = 10,
        offset: int = 0,
        output_fields: Optional[List[str]] = None,
        advance: Optional[Dict[str, Any]] = None,
    ) -> List[Dict[str, Any]]:
        return await self.query(
            query_vector=query_vector,
            sparse_query_vector=sparse_query_vector,
            filter=filter,
            limit=limit,
            offset=offset,
            output_fields=output_fields,
            advance=advance,
        )

    @_backend_operation
    async def filter(
        self,
        filter: Dict[str, Any] | FilterExpr,
        limit: int = 10,
        offset: int = 0,
        output_fields: Optional[List[str]] = None,
        order_by: Optional[str] = None,
        order_desc: bool = False,
    ) -> List[Dict[str, Any]]:
        if order_by is None:
            order_by = "id" if self._mode in {"opengauss", "pgvector"} else "updated_at"
        return await self.query(
            filter=filter,
            limit=limit,
            offset=offset,
            output_fields=output_fields,
            order_by=order_by,
            order_desc=order_desc,
        )

    @_backend_operation
    async def remove_by_uri(self, uri: str) -> int:
        try:
            target_records = await self.filter(
                {"op": "must", "field": "uri", "conds": [uri]},
                limit=10,
                output_fields=LOOKUP_OUTPUT_FIELDS,
            )
            if not target_records:
                return 0

            total_deleted = 0
            if any(r.get("level") in [0, 1] for r in target_records):
                total_deleted += await self._remove_descendants(parent_uri=uri)

            ids = [str(r["id"]) for r in target_records if r.get("id")]
            if ids:
                total_deleted += await self.delete(ids)
            return total_deleted
        except Exception as e:
            logger.debug("Error removing URI %s: %s", safe_uri_for_log(str(uri)), type(e).__name__)
            raise

    async def _remove_descendants(self, parent_uri: str) -> int:
        total_deleted = 0
        children = await self.filter(
            PathScope("uri", parent_uri, depth=1),
            limit=100000,
            output_fields=LOOKUP_OUTPUT_FIELDS,
        )
        for child in children:
            child_uri = child.get("uri")
            level = child.get("level", 2)
            if level in [0, 1] and child_uri:
                total_deleted += await self._remove_descendants(parent_uri=child_uri)
            child_id = child.get("id")
            if child_id:
                await self.delete([child_id])
                total_deleted += 1
        return total_deleted

    @_backend_operation
    async def scroll(
        self,
        filter: Optional[Dict[str, Any] | FilterExpr] = None,
        limit: int = 100,
        cursor: Optional[str] = None,
        output_fields: Optional[List[str]] = None,
    ) -> tuple[List[Dict[str, Any]], Optional[str]]:
        """Return an updated_at-ordered page and propagate backend failures."""
        offset = int(cursor) if cursor else 0
        records = await self.strict_query(
            filter=filter,
            limit=limit,
            offset=offset,
            output_fields=output_fields,
            # The local engine's scalar sorter does not return records for
            # path/string fields. ``updated_at`` is an indexed date-time field
            # on every context collection and provides stable offset pages.
            order_by="updated_at",
            order_desc=False,
        )
        next_cursor = str(offset + len(records)) if len(records) == limit else None
        return records, next_cursor

    @_backend_operation
    async def count(self, filter: Optional[Dict[str, Any] | FilterExpr] = None) -> int:
        try:
            if self._bound_account_id:
                account_filter = Eq("account_id", self._bound_account_id)
                if filter:
                    if isinstance(filter, dict):
                        filter = RawDSL(filter)
                    filter = And([account_filter, filter])
                else:
                    filter = account_filter

            return await self._async_adapter.call("count", filter=filter)
        except Exception as e:
            logger.debug("Error counting records: %s", type(e).__name__)
            raise

    @_backend_operation
    async def clear(self) -> bool:
        try:
            if self._bound_account_id:
                return await self.delete_by_filter(Eq("account_id", self._bound_account_id)) > 0
            return await self._async_adapter.call("clear")
        except Exception as e:
            logger.debug("Error clearing collection: %s", type(e).__name__)
            raise

    @_backend_operation
    async def optimize(self) -> bool:
        logger.debug("Optimization requested")
        return True

    @_backend_operation
    async def search_by_keywords(
        self,
        keywords: Optional[List[str]] = None,
        query: Optional[str] = None,
        limit: int = 10,
        offset: int = 0,
        filter: Optional[Dict[str, Any] | FilterExpr] = None,
        output_fields: Optional[List[str]] = None,
        mode: Optional[str] = None,
        fields: Optional[List[str]] = None,
        bm25_k1: Optional[float] = None,
        bm25_b: Optional[float] = None,
        advance: Optional[Dict[str, Any]] = None,
    ) -> List[Dict[str, Any]]:
        try:
            if self._bound_account_id:
                account_filter = Eq("account_id", self._bound_account_id)
                if filter:
                    if isinstance(filter, dict):
                        filter = RawDSL(filter)
                    filter = And([account_filter, filter])
                else:
                    filter = account_filter

            return await self._async_adapter.run(
                self._adapter.search_by_keywords,
                keywords=keywords,
                query=query,
                mode=mode,
                fields=fields,
                limit=limit,
                offset=offset,
                filter=filter,
                output_fields=output_fields,
                bm25_k1=bm25_k1,
                bm25_b=bm25_b,
                advance=advance,
            )
        except Exception as e:
            logger.debug("Error searching by keywords: %s", type(e).__name__)
            raise

    async def close(self) -> None:
        with self._operation_condition:
            self._retired = True
        await run_to_completion(self._close_after_operations)

    async def _close_after_operations(self) -> None:
        await asyncio.to_thread(self._wait_for_operations)
        await self._async_adapter.call("close")
        self._collection_config = {}
        self._meta_data_cache = {}
        logger.debug("_SingleAccountBackend closed")

    @_backend_operation
    async def health_check(self) -> bool:
        try:
            await self.collection_exists()
            return True
        except Exception as e:
            _record_handled_vikingdb_error(e)
            return False

    @_backend_operation
    async def get_stats(self) -> Dict[str, Any]:
        try:
            exists = await self.collection_exists()
            total_records = await self.count() if exists else 0
            return {
                "collections": 1 if exists else 0,
                "total_records": total_records,
                "backend": "vikingdb",
                "mode": self._mode,
                "bound_account_id": self._bound_account_id,
            }
        except Exception as e:
            logger.error("Error getting stats: %s", type(e).__name__)
            _record_handled_vikingdb_error(e)
            return {
                "collections": 0,
                "total_records": 0,
                "backend": "vikingdb",
                "error": str(e),
            }

    @property
    def is_closing(self) -> bool:
        return self._retired


class VikingVectorIndexBackend:
    """单例门面，管理 per-account 后端实例"""

    ALLOWED_CONTEXT_TYPES = {"resource", "skill", "memory"}

    def __init__(
        self,
        config: Optional[VectorDBBackendConfig],
    ):
        init_cpp_logging()

        self._config = config
        self._backend_type = self._config.backend if self._config else None
        self.vector_dim = self._config.dimension if self._config else 0
        self.distance_metric = self._config.distance_metric if self._config else None
        self.sparse_weight = self._config.sparse_weight if self._config else 0
        self._collection_name = self._config.name or "context" if self._config else None
        self._index_name = self._config.index_name or DEFAULT_INDEX_NAME if self._config else None
        self.acl_manager: Optional[AclManager] = None
        self._account_backends: Dict[str, _SingleAccountBackend] = {}
        self._vector_config_resolver = None
        self._account_backend_locks = KeyedAsyncLockPool[str]()
        self._resolved_backends: Dict[str, _SingleAccountBackend] = {}
        self._retiring_backends: set[_SingleAccountBackend] = set()
        self._initializing_accounts: set[str] = set()
        self._root_backend: Optional[_SingleAccountBackend] = None
        # Share a single adapter (and its underlying PersistStore/RocksDB instance)
        # across all account backends to avoid LOCK contention.
        self._shared_adapter = create_collection_adapter(self._config) if self._config else None
        self._shared_async_adapter = (
            _AsyncVectorAdapter(self._shared_adapter) if self._shared_adapter is not None else None
        )
        self._closing = False

        logger.debug("VikingVectorIndexBackend facade initialized")

    @property
    def collection_name(self) -> str:
        self._require_shared_backend()
        return self._collection_name

    @property
    def mode(self) -> str:
        return self._get_default_backend()._mode

    @property
    def uses_content_field(self) -> bool:
        self._require_shared_backend()
        return self._shared_adapter.USE_CONTENT_FIELD

    # =========================================================================
    # 内部辅助方法
    # =========================================================================

    def _require_shared_backend(self) -> None:
        if self._config is None:
            raise ValueError(
                "Vector operations require an account_id and account vector settings; "
                "no cluster default backend is available"
            )

    def _get_default_backend(self) -> _SingleAccountBackend:
        """获取默认 backend（用于 collection 管理等操作）"""
        return self._get_backend_for_account("default")

    def _get_backend_for_account(self, account_id: str) -> _SingleAccountBackend:
        """获取指定 account 的 backend，懒创建"""
        self._require_shared_backend()
        if account_id not in self._account_backends:
            backend = _SingleAccountBackend(
                self._config, bound_account_id=account_id, shared_adapter=self._shared_adapter
            )
            backend._distance_metric = self.distance_metric
            backend._sparse_weight = self.sparse_weight
            backend._collection_name = self._collection_name
            backend._index_name = self._index_name
            backend._async_adapter = self._shared_async_adapter
            self._account_backends[account_id] = backend
        return self._account_backends[account_id]

    async def _get_backend_for_context(self, ctx: RequestContext) -> _SingleAccountBackend:
        """根据上下文获取 backend"""
        return await self.get_account_backend(ctx.account_id)

    async def _get_item_backend(self, ctx: RequestContext) -> _SingleAccountBackend:
        backend = await self._get_backend_for_context(ctx)
        if not backend._adapter.supports_item_search:
            raise UnimplementedError(
                "Item Search requires a native local or commercial VikingDB backend"
            )
        return backend

    async def require_item_support(self, ctx: RequestContext) -> None:
        await self._get_item_backend(ctx)

    async def uses_local_index(self, ctx: RequestContext) -> bool:
        if getattr(self._shared_adapter, "mode", None) != "local":
            return False
        return (await self._get_backend_for_context(ctx))._mode == "local"

    async def catalog_execute(
        self, request: Dict[str, Any], *, ctx: RequestContext
    ) -> Dict[str, Any]:
        backend = await self._get_item_backend(ctx)
        return await self._execute_catalog(backend, request, ctx.account_id)

    async def maintain_item_catalog(
        self, request: Dict[str, Any], *, ctx: RequestContext
    ) -> Dict[str, Any]:
        # The embedded collection is workspace-owned. Account overrides use remote backends.
        if not getattr(self._shared_adapter, "manages_item_catalog", False):
            return {}
        backend = await self._get_backend_for_context(ctx)
        if not getattr(getattr(backend, "_adapter", None), "manages_item_catalog", False):
            return {}
        return await self._execute_catalog(backend, request, ctx.account_id)

    async def iter_local_uri_prefix(
        self, prefix: str, *, ctx: RequestContext
    ) -> AsyncIterator[tuple[str, Literal["move", "item", "vector"]]]:
        """Look up local URI spellings and distinguish declarations from vector rows."""
        if not await self.uses_local_index(ctx):
            return
        declarations = await self.maintain_item_catalog(
            {"op": "list_uri_prefix", "prefix": prefix}, ctx=ctx
        )
        for uri in declarations.get("move_uris", ()):
            yield "viking:/" + uri, "move"
        for uri in declarations.get("uris", ()):
            yield "viking:/" + uri, "item"

        scope = And(
            [
                Eq("account_id", ctx.account_id),
                Or(
                    [
                        RawDSL({"op": "prefix", "field": "uri", "prefix": prefix}),
                        RawDSL({"op": "prefix", "field": "uri", "prefix": "/" + prefix}),
                    ]
                ),
            ]
        )
        async for record in self._strict_scan(
            ctx, scope, output_fields=["uri"], batch_size=100, what="Logical URI lookup"
        ):
            yield record["uri"], "vector"

    async def list_local_item_moves(self) -> list[dict[str, Any]]:
        """Read local move records for startup before accepting account requests."""
        if not getattr(self._shared_adapter, "manages_item_catalog", False):
            return []
        result = await self._shared_async_adapter.call(
            "catalog_execute", {"op": "list_moves", "scope": "recovery"}
        )
        return result["moves"]

    async def has_local_move_source_records(
        self, uri: str, recursive: bool, *, ctx: RequestContext
    ) -> bool:
        """Check for newly indexed source rows before cleaning up a committed move."""
        backend = await self._get_backend_for_context(ctx)
        return bool(
            await backend.strict_query(
                filter=self._uri_transfer_filter(ctx, uri, recursive=recursive),
                limit=1,
                output_fields=["id"],
            )
        )

    @staticmethod
    async def _execute_catalog(
        backend: _SingleAccountBackend, request: Dict[str, Any], account_id: str
    ) -> Dict[str, Any]:
        try:
            return await backend._async_adapter.call(
                "catalog_execute", {**request, "scope": account_id}
            )
        except NotImplementedError as exc:
            raise UnimplementedError(str(exc)) from exc
        except ValueError as exc:
            raise InvalidArgumentError(str(exc)) from exc

    def set_vector_config_resolver(self, resolver) -> None:
        self._vector_config_resolver = resolver

    async def _resolve_vector_settings(self, account_id: str):
        if self._vector_config_resolver is None:
            raise RuntimeError("Account vector configuration resolver is not initialized")
        return await self._vector_config_resolver.resolve(account_id)

    async def get_account_backend(self, account_id: str) -> _SingleAccountBackend:
        if not account_id:
            raise ValueError("account_id is required")
        if self._vector_config_resolver is None:
            raise RuntimeError("Account vector configuration resolver is not initialized")
        async with self._account_backend_locks.acquire(account_id):
            if self._closing:
                raise RuntimeError("Vector backend is closing")
            self._initializing_accounts.add(account_id)
            try:
                return await self._load_account_backend(account_id)
            finally:
                self._initializing_accounts.discard(account_id)

    async def _load_account_backend(self, account_id: str) -> _SingleAccountBackend:
        if account_id in self._resolved_backends:
            return self._resolved_backends[account_id]
        settings = await self._resolve_vector_settings(account_id)
        if not settings.dedicated_vectordb:
            backend = self._get_backend_for_account(account_id)
            backend.vector_dim = settings.vectordb.dimension
        else:
            backend = _SingleAccountBackend(
                settings.vectordb.model_copy(deep=True),
                bound_account_id=account_id,
            )
        self._resolved_backends[account_id] = backend
        return backend

    async def account_uses_content_field(self, account_id: str) -> bool:
        return (await self.get_account_backend(account_id))._adapter.USE_CONTENT_FIELD

    async def release_account(self, account_id: str) -> None:
        """Release derived resources after account data cleanup; never drop a collection."""
        async with self._account_backend_locks.acquire(account_id):
            backend = self._resolved_backends.pop(account_id, None)
            self._account_backends.pop(account_id, None)
        if backend and backend._adapter is not self._shared_adapter:
            self._retiring_backends.add(backend)
            await backend.close()
            self._retiring_backends.discard(backend)

    def _get_root_backend(self) -> _SingleAccountBackend:
        """获取 root 特权 backend"""
        self._require_shared_backend()
        if not self._root_backend:
            self._root_backend = _SingleAccountBackend(
                self._config, bound_account_id=None, shared_adapter=self._shared_adapter
            )
            self._root_backend._distance_metric = self.distance_metric
            self._root_backend._sparse_weight = self.sparse_weight
            self._root_backend._collection_name = self._collection_name
            self._root_backend._index_name = self._index_name
            self._root_backend._async_adapter = self._shared_async_adapter
        return self._root_backend

    def _check_root_role(self, ctx: RequestContext) -> None:
        """校验是否为 root 角色"""
        if ctx.role != Role.ROOT:
            raise PermissionError(f"Root role required, got {ctx.role}")

    # =========================================================================
    # Collection Management（委托给默认 backend）
    # =========================================================================

    async def create_collection(self, name: str, schema: Dict[str, Any]) -> bool:
        return await self._get_default_backend().create_collection(name, schema)

    async def drop_collection(self) -> bool:
        return await self._get_default_backend().drop_collection()

    async def collection_exists(self) -> bool:
        return await self._get_default_backend().collection_exists()

    async def collection_exists_bound(self) -> bool:
        return await self.collection_exists()

    async def get_collection_info(self) -> Optional[Dict[str, Any]]:
        return await self._get_default_backend().get_collection_info()

    async def get_collection_meta(
        self,
        *,
        ctx: Optional[RequestContext] = None,
        raise_on_error: bool = False,
    ) -> Optional[Dict[str, Any]]:
        if ctx:
            backend = await self._get_backend_for_context(ctx)
        else:
            backend = self._get_default_backend()
        return await backend.get_collection_meta(raise_on_error=raise_on_error)

    async def update_collection_description(self, description: str) -> bool:
        return await self._get_default_backend().update_collection_description(description)

    async def update_collection_schema(
        self, fields: List[Dict[str, Any]], scalar_index: List[str]
    ) -> None:
        default_backend = self._get_default_backend()
        await default_backend.update_collection_schema(fields, scalar_index)
        for backend in [*self._account_backends.values(), self._root_backend]:
            if backend is not None and backend is not default_backend:
                await backend._refresh_meta_data_async()

    # =========================================================================
    # 公开数据操作 API（强制要求 ctx）
    # =========================================================================

    async def upsert(
        self,
        data: Dict[str, Any],
        *,
        ctx: RequestContext,
        options: UpsertOptions | Mapping[str, Any] | None = None,
    ) -> str:
        """Main write entrypoint.

        With the default ``options.partial_update=False``, this preserves the legacy
        full-record upsert behavior. When ``options.partial_update=True``, the backend
        first reads the current record and preserves unspecified existing
        fields before issuing the final upsert.
        """
        options = normalize_upsert_options(options)
        logger.debug(
            "uri=%s partial_update=%s search_tag_mode=%s",
            type(data.get("uri", "")).__name__,
            type(options.partial_update).__name__,
            type(options.search_tag_mode).__name__,
        )
        data = {key: value for key, value in data.items() if key not in ACL_CONTEXT_FIELDS}
        data = (
            await self._materialize_acl_fields(
                [data],
                ctx,
                update=options.acl_update,
            )
        )[0]
        backend = await self._get_backend_for_context(ctx)
        logger.debug("Using backend for account_id=%s", short_hash(str(ctx.account_id)))
        result = await backend.upsert(
            data,
            options=options,
        )
        if result and options.acl_update and data.get("uri") == options.acl_update.uri:
            # Import descendants can reach the index before their root. Once its
            # own record exists, converge all stored inherited grants as well.
            await self.acl_manager.refresh_context_subtree(options.acl_update.uri, ctx)
        logger.debug(
            "Vector upsert completed partial_update=%s tag_mode=%s",
            options.partial_update,
            options.search_tag_mode,
        )
        return result

    async def upsert_many(
        self, data_list: List[Dict[str, Any]], *, ctx: RequestContext
    ) -> List[str]:
        """Bulk full-record upsert.

        All records are validated for the bound account before one adapter
        invocation is made. Adapters may split that invocation into multiple
        data-plane requests, so this API does not guarantee transaction
        atomicity. Use :meth:`upsert` with
        ``options=UpsertOptions(partial_update=True)`` when omitted fields must
        be preserved from existing records.
        """
        logger.debug(
            "Called with ctx.account_id=%s, count=%s",
            short_hash(str(ctx.account_id)),
            len(data_list),
        )
        data_list = [
            {key: value for key, value in record.items() if key not in ACL_CONTEXT_FIELDS}
            for record in data_list
        ]
        data_list = await self._materialize_acl_fields(data_list, ctx)
        result = await self._upsert_many_raw(data_list, ctx=ctx)
        logger.debug("Completed with count=%s, result_count=%s", len(data_list), len(result))
        return result

    async def _upsert_many_raw(
        self, data_list: List[Dict[str, Any]], *, ctx: RequestContext
    ) -> List[str]:
        """Write records whose ACL fields have already been materialized."""
        return await (await self._get_backend_for_context(ctx)).upsert_many(data_list)

    async def _materialize_acl_fields(
        self,
        records: List[Dict[str, Any]],
        ctx: RequestContext,
        *,
        update: AclUpdate | None = None,
    ) -> List[Dict[str, Any]]:
        if not self.acl_manager or not records:
            return records
        return await self.acl_manager.materialize_context_records(records, ctx, update=update)

    async def update(self, data: Dict[str, Any], *, ctx: RequestContext) -> UpdateResult:
        """Strict update path. The target record must already exist."""
        data = {key: value for key, value in data.items() if key not in ACL_CONTEXT_FIELDS}
        logger.debug("uri=%s", type(data.get("uri", "")).__name__)
        backend = await self._get_backend_for_context(ctx)
        logger.debug("Using backend for account_id=%s", short_hash(str(ctx.account_id)))
        result = await backend.update(data)
        logger.debug("Vector update completed result_type=%s", type(result).__name__)
        return result

    @asynccontextmanager
    async def bulk_ingest(self, *, ctx: RequestContext) -> AsyncIterator[None]:
        """Coalesce optional derived-index rebuilds across many write calls.

        The scope is a performance hint only. It does not make the enclosed
        writes transactional or atomic, and adapters that do not maintain a
        derived local index treat it as a no-op.
        """
        backend = await self._get_backend_for_context(ctx)
        async with backend.operation():
            async with self._bulk_ingest_backend(backend):
                yield

    @asynccontextmanager
    async def _bulk_ingest_backend(self, backend) -> AsyncIterator[None]:
        begin_task = asyncio.create_task(backend.begin_bulk_ingest())
        entry_cancellation = await _wait_for_task_completion_despite_cancellation(begin_task)
        # A failed or self-cancelled begin did not acquire the scope, so it
        # must not be balanced with an end call.
        begin_task.result()
        if entry_cancellation is not None:
            end_task = asyncio.create_task(backend.end_bulk_ingest())
            await _wait_for_task_completion_despite_cancellation(end_task)
            # Cleanup failures take priority because they mean the suspension
            # may still be live. Otherwise preserve the original cancellation.
            end_task.result()
            raise entry_cancellation
        try:
            yield
        finally:
            end_task = asyncio.create_task(backend.end_bulk_ingest())
            exit_cancellation = await _wait_for_task_completion_despite_cancellation(end_task)
            end_task.result()
            if exit_cancellation is not None:
                raise exit_cancellation

    async def get(self, ids: List[str], *, ctx: RequestContext) -> List[Dict[str, Any]]:
        backend = await self._get_backend_for_context(ctx)
        return await backend.get(ids)

    async def get_strict(self, ids: List[str], *, ctx: RequestContext) -> List[Dict[str, Any]]:
        return await (await self._get_backend_for_context(ctx)).get_strict(ids)

    async def delete(self, ids: List[str], *, ctx: RequestContext) -> int:
        backend = await self._get_backend_for_context(ctx)
        return await backend.delete(ids)

    async def strict_delete(self, ids: List[str], *, ctx: RequestContext) -> int:
        """Delete exact record IDs without converting backend failures to success."""
        return await (await self._get_backend_for_context(ctx)).strict_delete(ids)

    async def exists(self, id: str, *, ctx: RequestContext) -> bool:
        backend = await self._get_backend_for_context(ctx)
        return await backend.exists(id)

    async def fetch_by_uri(self, uri: str, *, ctx: RequestContext) -> Optional[Dict[str, Any]]:
        backend = await self._get_backend_for_context(ctx)
        return await backend.fetch_by_uri(uri)

    async def update_search_tags(
        self,
        uri: str,
        tags: List[str],
        *,
        mode: str,
        levels: Optional[List[int]] = None,
        ctx: RequestContext,
    ) -> List[Dict[str, Any]]:
        """Update search tags for the exact indexed record or directory summary records."""
        if mode not in {"replace", "append"}:
            raise ValueError(f"unsupported tag mode: {mode}")

        from openviking.utils.tags import merge_search_tags

        if levels is None:
            record = await self.fetch_by_uri(uri, ctx=ctx)
            if not record or not record.get("id"):
                return []

            full_records = await self.get([str(record["id"])], ctx=ctx)
            if not full_records:
                logger.debug(
                    "update_search_tags failed to fetch full exact record uri=%s account_id=%s id=%s",
                    safe_uri_for_log(str(uri)),
                    short_hash(str(ctx.account_id)),
                    type(record.get("id")).__name__,
                )
                return []

            updated_record = dict(full_records[0])
            try:
                if mode == "append":
                    updated_record["search_tags"] = merge_search_tags(
                        updated_record.get("search_tags"), tags
                    )
                else:
                    updated_record["search_tags"] = list(tags)
                if updated_record.get("context_type") == "memory":
                    updated_record["search_tags"] = preserve_memory_type_tag(
                        full_records[0].get("search_tags"),
                        updated_record["search_tags"],
                    )
            except InvalidArgumentError:
                raise
            except Exception as exc:
                logger.info(
                    "Search tag merge failed; returning no updates target=%s error_type=%s",
                    safe_uri_for_log(uri),
                    type(exc).__name__,
                )
                return []

            if await self.upsert(updated_record, ctx=ctx):
                return [updated_record]
            return []

        records = await self.filter(
            filter=And([Eq("uri", uri), In("level", levels)]),
            limit=max(len(levels), 2),
            output_fields=FETCH_BY_URI_OUTPUT_FIELDS,
            ctx=ctx,
        )
        if not records:
            return []

        record_ids = [str(record["id"]) for record in records if record.get("id")]
        if not record_ids:
            return []
        full_records = await self.get(record_ids, ctx=ctx)
        full_records_by_id = {
            str(record["id"]): record for record in full_records if record.get("id") is not None
        }

        updated_records: List[Dict[str, Any]] = []
        for record in records:
            if not record or not record.get("id"):
                continue
            full_record = full_records_by_id.get(str(record["id"]))
            if not full_record:
                logger.debug(
                    "update_search_tags failed to fetch full leveled record uri=%s account_id=%s level=%s id=%s",
                    safe_uri_for_log(str(uri)),
                    short_hash(str(ctx.account_id)),
                    type(record.get("level")).__name__,
                    type(record.get("id")).__name__,
                )
                continue
            updated_record = dict(full_record)
            try:
                if mode == "append":
                    updated_record["search_tags"] = merge_search_tags(
                        updated_record.get("search_tags"), tags
                    )
                else:
                    updated_record["search_tags"] = list(tags)
                if updated_record.get("context_type") == "memory":
                    updated_record["search_tags"] = preserve_memory_type_tag(
                        full_record.get("search_tags"),
                        updated_record["search_tags"],
                    )
            except InvalidArgumentError:
                raise
            except Exception as exc:
                logger.info(
                    "Search tag merge failed; returning no updates target=%s error_type=%s",
                    safe_uri_for_log(uri),
                    type(exc).__name__,
                )
                return []
            # Tags do not replace summaries or vectors produced concurrently.
            result = await self.update(
                {"id": updated_record["id"], "search_tags": updated_record["search_tags"]},
                ctx=ctx,
            )
            if not result.ok:
                raise RuntimeError("Failed to update directory search tags")
            updated_records.append(updated_record)
        return updated_records

    async def query(
        self,
        query_vector: Optional[List[float]] = None,
        sparse_query_vector: Optional[Dict[str, float]] = None,
        filter: Optional[Dict[str, Any] | FilterExpr] = None,
        limit: int = 10,
        offset: int = 0,
        output_fields: Optional[List[str]] = None,
        order_by: Optional[str] = None,
        order_desc: bool = False,
        advance: Optional[Dict[str, Any]] = None,
        *,
        ctx: RequestContext,
    ) -> List[Dict[str, Any]]:
        backend = await self._get_backend_for_context(ctx)
        return await backend.query(
            query_vector=query_vector,
            sparse_query_vector=sparse_query_vector,
            filter=filter,
            limit=limit,
            offset=offset,
            output_fields=output_fields,
            order_by=order_by,
            order_desc=order_desc,
            advance=advance,
        )

    async def search_by_random(
        self,
        filter: Optional[Dict[str, Any] | FilterExpr] = None,
        limit: int = 10,
        offset: int = 0,
        output_fields: Optional[List[str]] = None,
        advance: Optional[Dict[str, Any]] = None,
        *,
        ctx: RequestContext,
    ) -> List[Dict[str, Any]]:
        backend = await self._get_backend_for_context(ctx)
        acl_enabled = await self._acl_enabled(ctx)
        filter = self._merge_filters(
            filter,
            self._tenant_filter(ctx, acl_enabled=acl_enabled),
        )
        return await backend.search_by_random(
            filter=filter,
            limit=limit,
            offset=offset,
            output_fields=output_fields,
            advance=advance,
        )

    async def search(
        self,
        query_vector: Optional[List[float]] = None,
        sparse_query_vector: Optional[Dict[str, float]] = None,
        filter: Optional[Dict[str, Any] | FilterExpr] = None,
        limit: int = 10,
        offset: int = 0,
        output_fields: Optional[List[str]] = None,
        advance: Optional[Dict[str, Any]] = None,
        *,
        ctx: RequestContext,
    ) -> List[Dict[str, Any]]:
        return await self.query(
            query_vector=query_vector,
            sparse_query_vector=sparse_query_vector,
            filter=filter,
            limit=limit,
            offset=offset,
            output_fields=output_fields,
            advance=advance,
            ctx=ctx,
        )

    async def filter(
        self,
        filter: Dict[str, Any] | FilterExpr,
        limit: int = 10,
        offset: int = 0,
        output_fields: Optional[List[str]] = None,
        order_by: Optional[str] = None,
        order_desc: bool = False,
        *,
        ctx: RequestContext,
    ) -> List[Dict[str, Any]]:
        backend = await self._get_backend_for_context(ctx)
        return await backend.filter(
            filter=filter,
            limit=limit,
            offset=offset,
            output_fields=output_fields,
            order_by=order_by,
            order_desc=order_desc,
        )

    async def remove_by_uri(self, uri: str, *, ctx: RequestContext) -> int:
        backend = await self._get_backend_for_context(ctx)
        return await backend.remove_by_uri(uri)

    async def scroll(
        self,
        filter: Optional[Dict[str, Any] | FilterExpr] = None,
        limit: int = 100,
        cursor: Optional[str] = None,
        output_fields: Optional[List[str]] = None,
        *,
        ctx: RequestContext,
    ) -> tuple[List[Dict[str, Any]], Optional[str]]:
        backend = await self._get_backend_for_context(ctx)
        acl_enabled = await self._acl_enabled(ctx)
        filter = self._merge_filters(
            filter,
            self._tenant_filter(ctx, acl_enabled=acl_enabled),
        )
        return await backend.scroll(
            filter=filter,
            limit=limit,
            cursor=cursor,
            output_fields=output_fields,
        )

    async def _strict_transfer_page(
        self,
        ctx: RequestContext,
        filter: FilterExpr,
        *,
        limit: int,
        cursor: Optional[str],
        output_fields: List[str],
    ) -> tuple[List[Dict[str, Any]], Optional[str]]:
        backend = await self._get_backend_for_context(ctx)
        return await backend.scroll(
            filter=filter,
            limit=limit,
            cursor=cursor,
            output_fields=output_fields,
        )

    async def _strict_transfer_count(self, ctx: RequestContext, filter: FilterExpr) -> int:
        backend = await self._get_backend_for_context(ctx)
        return await backend.strict_count(filter=filter)

    async def _strict_scan(
        self,
        ctx: RequestContext,
        scope: FilterExpr,
        *,
        output_fields: List[str],
        batch_size: int,
        what: str,
    ) -> AsyncIterator[Dict[str, Any]]:
        """Yield every record under ``scope`` with strict count/cursor guarantees.

        Consolidates the paginated scan skeleton shared by the incremental
        readers: it pins the expected total up front, then walks cursor pages,
        raising if a page ends early, overshoots the count, or the cursor repeats
        or dies before the total is reached — so a truncated scan can never look
        like "records absent". Per-record parsing/validation stays with the
        caller; this only guarantees the traversal is complete.
        """
        if batch_size <= 0:
            raise ValueError("batch_size must be positive")
        expected_count = await self._strict_transfer_count(ctx, scope)
        cursor: Optional[str] = None
        scanned_count = 0
        seen_cursors: set[str] = set()
        while True:
            page, next_cursor = await self._strict_transfer_page(
                ctx,
                scope,
                limit=batch_size,
                cursor=cursor,
                output_fields=output_fields,
            )
            if not page and scanned_count < expected_count:
                raise RuntimeError(
                    f"{what} ended after {scanned_count} of {expected_count} records"
                )
            scanned_count += len(page)
            if scanned_count > expected_count:
                raise RuntimeError(
                    f"{what} returned {scanned_count} records but count was {expected_count}"
                )
            for record in page:
                yield record
            if next_cursor is None:
                if scanned_count == expected_count:
                    return
                raise RuntimeError(
                    f"{what} cursor ended after {scanned_count} of {expected_count} records"
                )
            if next_cursor in seen_cursors:
                raise RuntimeError(f"{what} cursor repeated: {next_cursor}")
            seen_cursors.add(next_cursor)
            cursor = next_cursor

    async def _strict_transfer_get(
        self, ctx: RequestContext, ids: List[str]
    ) -> List[Dict[str, Any]]:
        backend = await self._get_backend_for_context(ctx)
        return await backend.strict_get(ids)

    async def _strict_transfer_delete(self, ctx: RequestContext, ids: List[str]) -> int:
        backend = await self._get_backend_for_context(ctx)
        return await backend.strict_delete(ids)

    async def count(
        self,
        filter: Optional[Dict[str, Any] | FilterExpr] = None,
        *,
        ctx: Optional[RequestContext] = None,
    ) -> int:
        if ctx:
            backend = await self._get_backend_for_context(ctx)
            acl_enabled = await self._acl_enabled(ctx)
            filter = self._merge_filters(
                filter,
                self._tenant_filter(ctx, acl_enabled=acl_enabled, request_filter=filter),
            )
        else:
            backend = self._get_default_backend()
        return await backend.count(filter=filter)

    async def search_by_keywords(
        self,
        keywords: Optional[List[str]] = None,
        query: Optional[str] = None,
        limit: int = 10,
        offset: int = 0,
        filter: Optional[Dict[str, Any] | FilterExpr] = None,
        output_fields: Optional[List[str]] = None,
        *,
        ctx: Optional[RequestContext] = None,
        mode: Optional[str] = None,
        fields: Optional[List[str]] = None,
        bm25_k1: Optional[float] = None,
        bm25_b: Optional[float] = None,
        advance: Optional[Dict[str, Any]] = None,
    ) -> List[Dict[str, Any]]:
        if ctx:
            backend = await self._get_backend_for_context(ctx)
            acl_enabled = await self._acl_enabled(ctx)
            filter = self._merge_filters(
                filter,
                self._tenant_filter(ctx, acl_enabled=acl_enabled),
            )
        else:
            backend = self._get_default_backend()
        return await backend.search_by_keywords(
            keywords=keywords,
            query=query,
            mode=mode,
            fields=fields,
            limit=limit,
            offset=offset,
            filter=filter,
            output_fields=output_fields,
            bm25_k1=bm25_k1,
            bm25_b=bm25_b,
            advance=advance,
        )

    async def clear(self, *, ctx: Optional[RequestContext] = None) -> bool:
        if ctx:
            backend = await self._get_backend_for_context(ctx)
        else:
            backend = self._get_default_backend()
        return await backend.clear()

    async def optimize(self) -> bool:
        return await self._get_default_backend().optimize()

    async def close(self) -> None:
        self._closing = True
        await run_to_completion(self._close_backends)

    async def _close_backends(self) -> None:
        adapters: dict[int, _AsyncVectorAdapter] = {}
        if self._shared_async_adapter is not None:
            adapters[id(self._shared_adapter)] = self._shared_async_adapter
        backends: set[_SingleAccountBackend] = set()
        backends.update(self._account_backends.values())
        backends.update(self._retiring_backends)
        if self._root_backend is not None:
            backends.add(self._root_backend)
        for account_id in set(self._resolved_backends) | self._initializing_accounts:
            async with self._account_backend_locks.acquire(account_id):
                backend = self._resolved_backends.get(account_id)
                if backend is not None:
                    backends.add(backend)
        for backend in backends:
            with backend._operation_condition:
                backend._retired = True
            adapters[id(backend._adapter)] = backend._async_adapter
        for backend in backends:
            await asyncio.to_thread(backend._wait_for_operations)
        for adapter in adapters.values():
            await adapter.call("close")
        self._account_backends.clear()
        self._resolved_backends.clear()
        self._retiring_backends.clear()
        self._initializing_accounts.clear()
        self._root_backend = None
        logger.debug("VikingVectorIndexBackend facade closed")

    async def health_check(self) -> bool:
        return await self._get_default_backend().health_check()

    async def get_stats(self) -> Dict[str, Any]:
        return await self._get_default_backend().get_stats()

    @property
    def is_closing(self) -> bool:
        return self._closing

    @property
    def has_queue_manager(self) -> bool:
        return False

    async def enqueue_embedding_msg(self, _embedding_msg) -> bool:
        raise NotImplementedError("Queue management requires VikingDBManager")

    # =========================================================================
    # Tenant-Aware 方法（保持向后兼容）
    # =========================================================================

    async def search_items_in_tenant(
        self,
        ctx: RequestContext,
        *,
        query_vector: Optional[List[float]],
        sparse_query_vector: Optional[Dict[str, float]] = None,
        context_type: Optional[str] = None,
        target_directories: Optional[List[str]] = None,
        extra_filter: Optional[FilterExpr | Dict[str, Any]] = None,
        level: Optional[List[int]] = None,
        limit: int = 10,
        item_tags: Optional[List[str]] = None,
        aggregation: str = "max",
        score_threshold: Optional[float] = None,
        filter_only: bool = False,
        keywords_query: Optional[str] = None,
        keywords_args: Optional[Dict[str, Any]] = None,
    ) -> Dict[str, Any]:
        acl_enabled = await self._acl_enabled(ctx)
        scope_filter = self._build_scope_filter(
            ctx=ctx,
            context_type=context_type,
            target_directories=target_directories,
            extra_filter=extra_filter,
            level=level,
            acl_enabled=acl_enabled,
        )
        backend = await self._get_item_backend(ctx)
        try:
            return await backend.search_item_groups(
                query_vector=query_vector,
                sparse_query_vector=sparse_query_vector,
                filter=scope_filter,
                max_groups=limit,
                **({"item_tags": item_tags} if item_tags else {}),
                aggregation=aggregation,
                score_threshold=score_threshold,
                filter_only=filter_only,
                keywords_query=keywords_query,
                keywords_args=keywords_args,
            )
        except NotImplementedError as exc:
            raise UnimplementedError(str(exc)) from exc
        except ValueError as exc:
            raise InvalidArgumentError(str(exc)) from exc

    async def search_in_tenant(
        self,
        ctx: RequestContext,
        query_vector: Optional[List[float]],
        sparse_query_vector: Optional[Dict[str, float]] = None,
        context_type: Optional[str] = None,
        target_directories: Optional[List[str]] = None,
        extra_filter: Optional[FilterExpr | Dict[str, Any]] = None,
        level: Optional[List[int]] = None,
        limit: int = 10,
        offset: int = 0,
        events_time_decay_protection: Optional[str] = None,
        request_now: Optional[datetime] = None,
    ) -> List[Dict[str, Any]]:
        acl_enabled = await self._acl_enabled(ctx)
        scope_filter = self._build_scope_filter(
            ctx=ctx,
            context_type=context_type,
            target_directories=target_directories,
            extra_filter=extra_filter,
            level=level,
            acl_enabled=acl_enabled,
        )
        if events_time_decay_protection is not None:
            parse_duration_ms(
                events_time_decay_protection, parameter_name="events_time_decay_protection"
            )
        backend = await self._get_backend_for_context(ctx)
        if events_time_decay_protection is None or not backend._adapter.supports_event_time_decay:
            return await backend.query(
                query_vector=query_vector,
                sparse_query_vector=sparse_query_vector,
                filter=scope_filter,
                limit=limit,
                offset=offset,
                output_fields=RETRIEVAL_OUTPUT_FIELDS,
            )

        return await self._search_with_event_time_decay(
            backend=backend,
            query_vector=query_vector,
            sparse_query_vector=sparse_query_vector,
            scope_filter=scope_filter,
            limit=limit,
            offset=offset,
            events_time_decay_protection=events_time_decay_protection,
            request_now=request_now,
        )

    async def search_by_keywords_in_tenant(
        self,
        ctx: RequestContext,
        query: str,
        context_type: Optional[str] = None,
        target_directories: Optional[List[str]] = None,
        extra_filter: Optional[FilterExpr | Dict[str, Any]] = None,
        level: Optional[List[int]] = None,
        limit: int = 10,
        offset: int = 0,
        keywords_args: Optional[Dict[str, Any]] = None,
    ) -> List[Dict[str, Any]]:
        acl_enabled = await self._acl_enabled(ctx)
        scope_filter = self._build_scope_filter(
            ctx=ctx,
            context_type=context_type,
            target_directories=target_directories,
            extra_filter=extra_filter,
            level=level,
            acl_enabled=acl_enabled,
        )
        backend = await self._get_backend_for_context(ctx)
        bm25_k1 = None
        bm25_b = None
        advance = None
        if keywords_args:
            bm25_k1 = keywords_args.get("bm25_k1")
            bm25_b = keywords_args.get("bm25_b")
            post_process_input_limit = keywords_args.get("post_process_input_limit")
            if post_process_input_limit is not None:
                # Rerank multiplies the recall limit; keep the engine-side input
                # limit at least as large as what this call actually asks for.
                advance = {"post_process_input_limit": max(post_process_input_limit, limit)}
        return await backend.search_by_keywords(
            query=query,
            mode="bm25",
            fields=["content"],
            filter=scope_filter,
            limit=limit,
            offset=offset,
            output_fields=RETRIEVAL_OUTPUT_FIELDS,
            bm25_k1=bm25_k1,
            bm25_b=bm25_b,
            advance=advance,
        )

    async def filter_in_tenant(
        self,
        ctx: RequestContext,
        context_type: Optional[str] = None,
        target_directories: Optional[List[str]] = None,
        extra_filter: Optional[FilterExpr | Dict[str, Any]] = None,
        level: Optional[List[int]] = None,
        limit: int = 10,
        offset: int = 0,
    ) -> List[Dict[str, Any]]:
        """Metadata-only lookup scoped exactly like search_in_tenant.

        Used when a caller supplies a filter but no query, so there is no vector
        to search by. Scoping goes through the same _build_scope_filter as the
        vector path, which keeps tenant isolation and target-directory limits
        identical between the two — a separately hand-built filter would be one
        refactor away from silently losing them.
        """
        acl_enabled = await self._acl_enabled(ctx)
        scope_filter = self._build_scope_filter(
            ctx=ctx,
            context_type=context_type,
            target_directories=target_directories,
            extra_filter=extra_filter,
            level=level,
            acl_enabled=acl_enabled,
        )
        if scope_filter is None:
            raise InvalidArgumentError(
                "A query-less lookup needs a filter or a target directory to scope by."
            )
        return await self.filter(
            filter=scope_filter,
            limit=limit,
            offset=offset,
            output_fields=RETRIEVAL_OUTPUT_FIELDS,
            ctx=ctx,
        )

    async def _search_with_event_time_decay(
        self,
        *,
        backend: _SingleAccountBackend,
        query_vector: Optional[List[float]],
        sparse_query_vector: Optional[Dict[str, float]],
        scope_filter: Optional[FilterExpr],
        limit: int,
        offset: int,
        events_time_decay_protection: str,
        request_now: Optional[datetime],
    ) -> List[Dict[str, Any]]:
        request_now = request_now or datetime.now(timezone.utc)
        final_window = limit + offset
        event_filter = self._merge_filters(scope_filter, Eq("search_tags", "memory_type=events"))
        non_event_filter = self._merge_filters(
            scope_filter,
            RawDSL({"op": "must_not", "field": "search_tags", "conds": ["memory_type=events"]}),
        )
        # The adapter owns backend parameters and the engine owns amplification.
        advance = {
            "time_decay": {
                "protection": events_time_decay_protection,
                "origin": request_now.isoformat(),
            }
        }
        search_kwargs: Dict[str, Any] = {
            "query_vector": query_vector,
            "sparse_query_vector": sparse_query_vector,
            "limit": final_window,
            "offset": 0,
            "output_fields": RETRIEVAL_OUTPUT_FIELDS,
        }
        remaining_results, event_results = await asyncio.gather(
            backend.query(filter=non_event_filter, **search_kwargs),
            backend.query(filter=event_filter, advance=advance, **search_kwargs),
        )

        results = remaining_results + event_results
        results.sort(key=lambda item: item.get("_score", 0.0), reverse=True)
        return results[offset : offset + limit]

    async def get_context_by_uri(
        self,
        uri: str,
        owner_space: Optional[str] = None,
        level: Optional[int] = None,
        limit: int = 1,
        *,
        ctx: RequestContext,
    ) -> List[Dict[str, Any]]:
        conds: List[FilterExpr] = [
            PathScope("uri", uri, depth=0),
            Eq("account_id", ctx.account_id),
        ]
        if level is not None:
            conds.append(Eq("level", level))

        backend = await self._get_backend_for_context(ctx)
        return await backend.filter(
            filter=And(conds),
            limit=limit,
            output_fields=LOOKUP_OUTPUT_FIELDS,
        )

    async def get_l2_abstracts_by_uris(
        self,
        uris: List[str],
        *,
        ctx: RequestContext,
    ) -> Dict[str, str]:
        """Strictly load existing L2 abstracts for a bounded URI set."""
        requested_by_canonical: Dict[str, str] = {}
        for uri in uris:
            requested_by_canonical.setdefault(resolve_uri(uri).uri, uri)
        canonical_uris = list(requested_by_canonical)
        if not canonical_uris:
            return {}

        abstracts: Dict[str, str] = {}
        chunk_size = 100
        for start in range(0, len(canonical_uris), chunk_size):
            chunk = canonical_uris[start : start + chunk_size]
            cursor: Optional[str] = None
            while True:
                records, cursor = await self._strict_transfer_page(
                    ctx,
                    And([In("uri", chunk), Eq("level", 2)]),
                    limit=100,
                    cursor=cursor,
                    output_fields=["uri", "abstract", "updated_at"],
                )
                for record in records:
                    uri = str(record.get("uri") or "")
                    abstract = str(record.get("abstract") or "").strip()
                    if uri and abstract and uri not in abstracts:
                        abstracts[uri] = abstract
                if cursor is None:
                    break
        return {
            requested_by_canonical[uri]: abstract
            for uri, abstract in abstracts.items()
            if uri in requested_by_canonical
        }

    async def get_l2_diff_records_by_uris(
        self,
        uris: List[str],
        *,
        ctx: RequestContext,
    ) -> Dict[str, Dict[str, Any]]:
        """Load existing L2 diff metadata (md5 + abstract) for a bounded URI set.

        Returns a map keyed by the caller's original URI to
        ``{"md5": str, "abstract": str}``. ``md5`` is empty when the record
        predates the field, in which case incremental diff must fall back to
        comparing file bytes rather than assuming equality. Uses full strict
        pagination so a truncated page never masquerades as "record absent".
        """
        requested_by_canonical: Dict[str, str] = {}
        for uri in uris:
            requested_by_canonical.setdefault(resolve_uri(uri).uri, uri)
        canonical_uris = list(requested_by_canonical)
        if not canonical_uris:
            return {}

        records_by_uri: Dict[str, Dict[str, Any]] = {}
        chunk_size = 100
        for start in range(0, len(canonical_uris), chunk_size):
            chunk = canonical_uris[start : start + chunk_size]
            cursor: Optional[str] = None
            while True:
                records, cursor = await self._strict_transfer_page(
                    ctx,
                    And([In("uri", chunk), Eq("level", 2)]),
                    limit=100,
                    cursor=cursor,
                    output_fields=["uri", "md5", "abstract"],
                )
                for record in records:
                    uri = str(record.get("uri") or "")
                    if uri and uri not in records_by_uri:
                        records_by_uri[uri] = {
                            "md5": str(record.get("md5") or ""),
                            "abstract": str(record.get("abstract") or ""),
                        }
                if cursor is None:
                    break
        return {
            requested_by_canonical[uri]: record
            for uri, record in records_by_uri.items()
            if uri in requested_by_canonical
        }

    async def get_l2_diff_records_under_uri(
        self,
        uri: str,
        *,
        ctx: RequestContext,
        batch_size: int = 100,
    ) -> Dict[str, Dict[str, Any]]:
        """Strictly load every L2 diff record below one target directory."""
        canonical_uri = resolve_uri(uri).uri.rstrip("/")
        scope = And(
            [
                Eq("account_id", ctx.account_id),
                PathScope("uri", canonical_uri, depth=-1),
                Eq("level", 2),
            ]
        )
        records: Dict[str, Dict[str, Any]] = {}
        what = f"Vector scan under {canonical_uri}"
        async for record in self._strict_scan(
            ctx,
            scope,
            output_fields=INCREMENTAL_DIFF_OUTPUT_FIELDS,
            batch_size=batch_size,
            what=what,
        ):
            record_uri = str(record.get("uri") or "")
            if not record_uri or not uri_in_transfer_scope(
                record_uri, canonical_uri, recursive=True
            ):
                raise RuntimeError(f"{what} returned invalid L2 URI: {record_uri or '<missing>'}")
            if record_uri in records:
                raise RuntimeError(f"{what} returned duplicate L2 URI: {record_uri}")
            records[record_uri] = {
                "md5": str(record.get("md5") or ""),
                "abstract": str(record.get("abstract") or ""),
            }
        return records

    async def _timestamp_scan_pages(
        self,
        ctx: RequestContext,
        scope: FilterExpr,
        *,
        batch_size: int,
        output_fields: List[str],
        timestamp_bounds: bool = True,
    ) -> AsyncIterator[List[Dict[str, Any]]]:
        """Share the inclusive timestamp/offset walk used by AddResource inventory."""
        backend = await self._get_backend_for_context(ctx)
        page_fields = list(dict.fromkeys([*output_fields, "updated_at"]))
        timestamp = None
        offset = 0
        while True:
            page = await backend.strict_query(
                filter=scope
                if timestamp is None
                else And([scope, Range("updated_at", gte=timestamp)]),
                limit=batch_size,
                offset=offset,
                output_fields=page_fields,
                order_by="updated_at",
                order_desc=False,
            )
            yield page
            if len(page) < batch_size:
                return
            if not timestamp_bounds:
                offset += len(page)
                continue
            last_timestamp = page[-1].get("updated_at")
            # Historical raw records can lack a timestamp. Walk their leading
            # pages by offset until a valid timestamp boundary is available.
            if last_timestamp in (None, "") or last_timestamp == timestamp:
                offset += len(page)
            else:
                timestamp = last_timestamp
                offset = sum(record.get("updated_at") == timestamp for record in page)

    @staticmethod
    def _missing_inventory_uris(
        records: Iterable[Mapping[str, Any]], expected_levels: Mapping[str, set[int]]
    ) -> List[str]:
        found: Dict[str, set[int]] = {}
        for record in records:
            try:
                level = int(record.get("level"))
            except (TypeError, ValueError):
                continue
            found.setdefault(str(record["uri"]), set()).add(level)
        return [
            uri
            for uri, levels in expected_levels.items()
            if not levels.issubset(found.get(uri, set()))
        ]

    @staticmethod
    def _inventory_view_changed(before: List[Dict[str, Any]], after: List[Dict[str, Any]]) -> bool:
        current = {str(record["id"]): record for record in after}
        if {str(record["id"]) for record in before} != set(current):
            return True
        return any(
            record["uri"] != current[str(record["id"])]["uri"]
            or (
                "updated_at" in record
                and "updated_at" in current[str(record["id"])]
                and record["updated_at"] != current[str(record["id"])]["updated_at"]
            )
            for record in before
        )

    async def get_incremental_inventory_under_uri(
        self,
        uri: str,
        *,
        ctx: RequestContext,
        batch_size: int = 100,
        output_fields: Optional[List[str]] = None,
        recursive: bool = True,
        include_direct_children: bool = False,
        expected_levels: Optional[Mapping[str, set[int]]] = None,
    ) -> Dict[str, Dict[str, Any]]:
        """Read incremental inventory by timestamp and recover missing known URIs.

        The timestamp is an inclusive lower bound; offset only skips records
        already visited at that timestamp. Ties can still reorder, so known
        file/directory levels identify URIs to read again with an exact query.
        The records returned by these reads are authoritative. A separate count
        can observe a different index state and must not gate incremental writes.
        """
        if batch_size <= 0:
            raise ValueError("batch_size must be positive")
        projection = list(
            dict.fromkeys(
                [
                    *INCREMENTAL_INVENTORY_OUTPUT_FIELDS,
                    *(output_fields or []),
                ]
            )
        )
        canonical_uri = resolve_uri(uri).uri.rstrip("/")
        scope = And(
            [
                Eq("account_id", ctx.account_id),
                PathScope(
                    "uri",
                    canonical_uri,
                    depth=-1 if recursive else 1 if include_direct_children else 0,
                ),
                In("level", [0, 1, 2]),
            ]
        )
        what = f"Incremental inventory under {canonical_uri}"
        records: Dict[str, Dict[str, Any]] = {}
        async for page in self._timestamp_scan_pages(
            ctx, scope, batch_size=batch_size, output_fields=projection
        ):
            for record in page:
                record_id = str(record.get("id") or "")
                record_uri = str(record.get("uri") or "")
                try:
                    level = int(record.get("level"))
                except (TypeError, ValueError):
                    level = -1
                if (
                    not record_id
                    or level not in {0, 1, 2}
                    or not uri_in_transfer_scope(
                        record_uri, canonical_uri, recursive=recursive or include_direct_children
                    )
                    or (
                        not recursive
                        and include_direct_children
                        and len(uri_parts(record_uri)) > len(uri_parts(canonical_uri)) + 1
                    )
                    or record.get("updated_at") is None
                ):
                    raise RuntimeError(
                        f"{what} returned an invalid record: id={record_id or '<missing>'} "
                        f"uri={record_uri or '<missing>'} level={level}"
                    )
                if record_id in records:
                    continue
                records[record_id] = {
                    field: record[field] for field in projection if field in record
                }
                records[record_id].update(
                    {
                        "id": record_id,
                        "uri": record_uri,
                        "level": level,
                        "md5": str(record.get("md5") or ""),
                    }
                )
        if expected_levels:
            missing_uris = self._missing_inventory_uris(records.values(), expected_levels)
            for known_uri in missing_uris:
                if not uri_in_transfer_scope(
                    known_uri, canonical_uri, recursive=recursive or include_direct_children
                ) or (
                    not recursive
                    and include_direct_children
                    and len(uri_parts(known_uri)) > len(uri_parts(canonical_uri)) + 1
                ):
                    raise ValueError(f"Recovery URI is outside inventory scope: {known_uri}")
            recovered = await self.get_incremental_inventory_by_uris(
                missing_uris, ctx=ctx, output_fields=projection
            )
            for uri_records in recovered.values():
                for record_id, record in uri_records.items():
                    records.setdefault(record_id, record)
        return records

    async def get_reindex_inventory_under_uri(
        self,
        uri: str,
        *,
        ctx: RequestContext,
        output_fields: Optional[List[str]] = None,
        recursive: bool = True,
        include_direct_children: bool = False,
        include_virtual_chunks: bool = False,
    ) -> Dict[str, Dict[str, Any]]:
        """Load one complete lightweight reindex inventory without page-level planning."""
        projection = list(
            dict.fromkeys(
                [
                    *INCREMENTAL_INVENTORY_OUTPUT_FIELDS,
                    *(output_fields or []),
                ]
            )
        )
        canonical_uri = resolve_uri(uri).uri.rstrip("/")
        depth = -1 if recursive else 1 if include_direct_children else 0
        if include_virtual_chunks and depth != 0:
            raise ValueError("virtual chunk inventory requires an exact file scope")
        # Path-index queries are portable; some VikingDB services reject string prefixes.
        inventory_uri = canonical_uri.rsplit("/", 1)[0] if include_virtual_chunks else canonical_uri
        inventory_depth = 1 if include_virtual_chunks else depth
        root_parts = uri_parts(inventory_uri)
        chunk_prefix = canonical_uri + "#chunk_"
        scope = And(
            [
                Eq("account_id", ctx.account_id),
                PathScope("uri", inventory_uri, depth=inventory_depth),
                In("level", [0, 1, 2]),
            ]
        )
        records: Dict[str, Dict[str, Any]] = {}
        seen_ids: set[str] = set()
        async for record in self._strict_scan(
            ctx,
            scope,
            output_fields=projection,
            batch_size=5000,
            what=f"Reindex inventory under {canonical_uri}",
        ):
            record_id = str(record.get("id") or "")
            record_uri = str(record.get("uri") or "")
            try:
                record_parts = uri_parts(record_uri)
            except ValueError:
                record_parts = None
            try:
                level = int(record.get("level"))
            except (TypeError, ValueError):
                level = -1
            is_chunk = (
                include_virtual_chunks
                and level == 2
                and re.fullmatch(re.escape(chunk_prefix) + r"[0-9]{4,}", record_uri) is not None
            )
            if (
                not record_id
                or level not in {0, 1, 2}
                or record_parts is None
                or record_parts[: len(root_parts)] != root_parts
                or (inventory_depth >= 0 and len(record_parts) - len(root_parts) > inventory_depth)
            ):
                raise RuntimeError(
                    f"Reindex inventory under {canonical_uri} returned an invalid record: "
                    f"id={record_id or '<missing>'} uri={record_uri or '<missing>'} level={level}"
                )
            if record_id in seen_ids:
                raise RuntimeError(f"Reindex inventory returned duplicate record id: {record_id}")
            seen_ids.add(record_id)
            if include_virtual_chunks and record_uri != canonical_uri and not is_chunk:
                continue
            records[record_id] = {field: record[field] for field in projection if field in record}
            records[record_id].update(
                {
                    "id": record_id,
                    "uri": record_uri,
                    "level": level,
                    "md5": str(record.get("md5") or ""),
                }
            )
        return records

    async def get_incremental_inventory_by_uris(
        self,
        uris: List[str],
        *,
        ctx: RequestContext,
        batch_size: int = 50,
        output_fields: Optional[List[str]] = None,
    ) -> Dict[str, Dict[str, Dict[str, Any]]]:
        """Read lightweight inventory with one exact scalar query per URI chunk.

        Unlike :meth:`get_incremental_inventory_under_uri`, this never uses a
        path scope: every returned record must belong to one of ``uris``.  The
        result remains keyed by the caller's URI spelling and then by record ID
        so file-scoped RNFV snapshots can consume a pre-hydrated V subset
        without one vector query per file. Files have one L2 record and
        directories have L0/L1, so 50 URIs fit within the 100-record limit.
        """
        if batch_size <= 0:
            raise ValueError("batch_size must be positive")

        requested_by_canonical: Dict[str, str] = {}
        for uri in uris:
            requested_by_canonical.setdefault(resolve_uri(uri).uri, uri)
        canonical_uris = list(requested_by_canonical)
        if not canonical_uris:
            return {}
        result_limit = 100
        batch_size = min(batch_size, result_limit // 2)
        backend = await self._get_backend_for_context(ctx)

        projection = list(
            dict.fromkeys(
                [
                    *INCREMENTAL_INVENTORY_OUTPUT_FIELDS,
                    *(output_fields or []),
                ]
            )
        )
        records_by_uri: Dict[str, Dict[str, Dict[str, Any]]] = {uri: {} for uri in canonical_uris}
        for start in range(0, len(canonical_uris), batch_size):
            chunk = canonical_uris[start : start + batch_size]
            scope = And(
                [
                    Eq("account_id", ctx.account_id),
                    # URI is a path field: bare In also matches descendants.
                    # Eq compiles with depth=0, keeping this batch exact.
                    Or([Eq("uri", item) for item in chunk]),
                    In("level", [0, 1, 2]),
                ]
            )
            what = f"Incremental inventory for {len(chunk)} exact URI(s)"
            page = await backend.strict_query(
                filter=scope,
                limit=result_limit,
                offset=0,
                output_fields=projection,
                order_by="updated_at",
                order_desc=False,
            )
            for record in page:
                record_id = str(record.get("id") or "")
                record_uri = str(record.get("uri") or "")
                try:
                    level = int(record.get("level"))
                except (TypeError, ValueError):
                    level = -1
                if not record_id or record_uri not in chunk or level not in {0, 1, 2}:
                    raise RuntimeError(
                        f"{what} returned an invalid record: id={record_id or '<missing>'} "
                        f"uri={record_uri or '<missing>'} level={level}"
                    )
                if record_id in records_by_uri[record_uri]:
                    continue
                records_by_uri[record_uri][record_id] = {
                    field: record[field] for field in projection if field in record
                }
                records_by_uri[record_uri][record_id].update(
                    {
                        "id": record_id,
                        "uri": record_uri,
                        "level": level,
                        "md5": str(record.get("md5") or ""),
                    }
                )

        return {requested_by_canonical[uri]: records for uri, records in records_by_uri.items()}

    async def hydrate_incremental_records(
        self,
        expected: Mapping[str, Mapping[str, Any]],
        *,
        ctx: RequestContext,
        batch_size: int = 100,
        output_fields: Optional[Container[str]] = None,
    ) -> Dict[str, Dict[str, Any]]:
        """Load requested non-vector fields by primary-key point-get.

        ``expected`` maps each known record id to its ``{uri, level}`` identity.
        Records are fetched by primary key (never filtered on ``id``), and the
        selected non-vector fields are projected on the client side, so the
        returned rows never carry ``vector``/``sparse_vector``/``content``.
        """
        if batch_size <= 0:
            raise ValueError("batch_size must be positive")
        requested_ids = list(expected)
        if output_fields is None:
            selected_fields = list(INCREMENTAL_HYDRATION_OUTPUT_FIELDS)
            try:
                collection_meta = await self.get_collection_meta(ctx=ctx)
                schema_fields = [
                    str(item.get("FieldName") or "")
                    for item in (collection_meta or {}).get("Fields", [])
                ]
                dynamic_fields = [
                    field
                    for field in schema_fields
                    if field and field not in {"vector", "sparse_vector", "content"}
                ]
                if dynamic_fields:
                    selected_fields = list(dict.fromkeys(dynamic_fields))
            except Exception:
                # Backends without collection metadata retain the known portable
                # projection; correctness remains fail-closed at identity checks.
                pass
        else:
            selected_fields = list(dict.fromkeys(["id", "uri", "level", *sorted(output_fields)]))
        hydrated: Dict[str, Dict[str, Any]] = {}

        def _accept(record: Mapping[str, Any]) -> None:
            record_id = str(record.get("id") or "")
            wanted = expected.get(record_id)
            if wanted is None:
                raise RuntimeError(
                    f"Incremental hydration returned unexpected record id: {record_id or '<missing>'}"
                )
            record_uri = str(record.get("uri") or "")
            try:
                level = int(record.get("level"))
            except (TypeError, ValueError):
                level = -1
            if (
                record_uri != str(wanted.get("uri") or "")
                or level != int(wanted.get("level", -1))
                or (record.get("account_id") not in {None, ctx.account_id})
            ):
                raise RuntimeError(
                    f"Incremental hydration identity mismatch for record: {record_id}"
                )
            if record_id in hydrated:
                raise RuntimeError(
                    f"Incremental hydration returned duplicate record id: {record_id}"
                )
            hydrated[record_id] = {
                field: record[field] for field in selected_fields if field in record
            }

        for start in range(0, len(requested_ids), batch_size):
            chunk = requested_ids[start : start + batch_size]
            # ``id`` is the collection primary key. VikingDB only accepts ``must``
            # filters on ScalarIndex fields, and a primary key is intentionally not
            # indexed as a scalar (it is addressed by point-get). Filtering on it
            # (In("id", ...)) is rejected by strict backends, so fetch the records
            # by primary key directly: no scalar index, no ordering, no offset
            # pagination. Records that no longer exist are simply absent, and the
            # planner promotes those dependencies separately.
            for record in await self._strict_transfer_get(ctx, chunk):
                _accept(record)
        return hydrated

    async def delete_account_data(self, account_id: str, *, ctx: RequestContext) -> int:
        """删除指定 account 的所有数据（仅限，root 角色操作）"""
        self._check_root_role(ctx)
        root_backend = await self.get_account_backend(account_id)
        deleted = await root_backend.delete_by_filter(Eq("account_id", account_id))
        if getattr(getattr(root_backend, "_adapter", None), "manages_item_catalog", False):
            await self._execute_catalog(
                root_backend, {"op": "delete_subtree", "uri": "/"}, account_id
            )
        return deleted

    async def delete_user_data(
        self,
        account_id: str,
        user_id: str,
        *,
        ctx: RequestContext,
    ) -> int:
        """Delete every vector record owned by one user as ROOT."""
        self._check_root_role(ctx)
        root_backend = await self.get_account_backend(account_id)
        return await root_backend.delete_by_filter(
            And([Eq("account_id", account_id), Eq("owner_user_id", user_id)])
        )

    async def delete_uris(
        self,
        ctx: RequestContext,
        uris: List[str],
        *,
        recursive: bool = False,
        preserve_item_root: str | None = None,
    ) -> int:
        """Return the number of records submitted for URI-scoped deletion."""
        deleted_count = 0
        if recursive:
            backend = await self._get_backend_for_context(ctx)
            for uri in uris:
                deleted_count += await backend.delete_by_filter(
                    self._uri_transfer_filter(ctx, uri, recursive=True)
                )
            return deleted_count
        for uri in uris:
            conds: List[FilterExpr] = [
                Eq("account_id", ctx.account_id),
                Or([Eq("uri", uri), In("uri", [f"{uri}/"])]),
            ]
            backend = await self._get_backend_for_context(ctx)
            options = {}
            if uri == preserve_item_root and backend._mode in {"vikingdb", "volcengine"}:
                options["preserve_item_root_id"] = vector_record_id(ctx.account_id, uri, level=0)
            deleted_count += await backend.delete_by_filter(And(conds), **options)
        return deleted_count

    def _uri_transfer_filter(self, ctx: RequestContext, uri: str, *, recursive: bool) -> FilterExpr:
        scopes: List[FilterExpr] = [Eq("uri", uri)]
        if recursive:
            scopes.append(PathScope("uri", uri, depth=-1))
        # Never include the parent: unrelated siblings are outside transfer locks
        # and may change between the count and paginated reads.
        return And([Eq("account_id", ctx.account_id), Or(scopes)])

    async def _read_uri_transfer_entries(
        self,
        ctx: RequestContext,
        entry_uris: List[str],
        *,
        include_full_records: bool,
    ) -> tuple[List[Dict[str, Any]], int]:
        """Use legacy per-entry reads; concurrent misses do not abort a transfer.

        Each URI has the pre-transaction limit of 100 records. Do not count or
        sort: separate aggregate and search requests need not share a snapshot.
        Backend failures still propagate, unlike the legacy fail-open query API.
        """
        backend = await self._get_backend_for_context(ctx)
        records: Dict[str, Dict[str, Any]] = {}
        entries = sorted(set(entry_uris))
        for uri in entries:
            page = await backend.strict_query(
                filter=self._uri_transfer_filter(ctx, uri, recursive=False),
                limit=100,
                output_fields=["id", "uri"],
            )
            ids = [
                str(record["id"])
                for record in page
                if record.get("id") and record.get("uri") == uri
            ]
            if include_full_records and ids:
                page = await self._strict_transfer_get(ctx, ids)
            records.update(
                (str(record["id"]), record)
                for record in page
                if record.get("uri") == uri and str(record.get("id")) in ids
            )
        return list(records.values()), len(entries)

    async def _read_transfer_inventory(
        self,
        ctx: RequestContext,
        scope: FilterExpr,
        *,
        what: str,
        entry_uris: List[str] | None = None,
        expected_levels: Mapping[str, set[int]] | None = None,
    ) -> List[Dict[str, Any]]:
        """Walk once, then recover missing entries and ambiguous historical IDs."""
        records: Dict[str, Dict[str, Any]] = {}
        changed = False
        had_full_page = False
        fields = ["id", "uri", "level"]
        selected = set(entry_uris) if entry_uris is not None else None

        def remember(page: List[Dict[str, Any]]) -> None:
            nonlocal changed
            for record in page:
                record_id = str(record.get("id") or "")
                if not record_id or not isinstance(record.get("uri"), str) or not record["uri"]:
                    if entry_uris is None:
                        raise RuntimeError(f"{what} returned an invalid vector record")
                    changed = True
                    return
                previous = records.get(record_id)
                if previous is not None and previous["uri"] != record["uri"]:
                    if entry_uris is None:
                        raise RuntimeError(
                            f"{what} returned a changed vector identity: {record_id}"
                        )
                    changed = True
                    return
                records.setdefault(record_id, record)

        async for page in self._timestamp_scan_pages(
            ctx, scope, batch_size=100, output_fields=fields
        ):
            had_full_page |= len(page) == 100
            remember(page)
            if changed:
                break

        if records and not changed:
            found_uris = {record["uri"] for record in records.values()}
            missing = (selected or set()) - found_uris
            if expected_levels:
                missing.update(self._missing_inventory_uris(records.values(), expected_levels))
            # Multiple IDs at one URI/level predate the canonical record schema.
            counts: Dict[tuple[str, int | None], int] = {}
            historical: set[str] = set()
            if had_full_page:
                for record in records.values():
                    try:
                        level = int(record.get("level"))
                    except (TypeError, ValueError):
                        level = None
                    key = (record["uri"], level)
                    counts[key] = counts.get(key, 0) + 1
                    if counts[key] > 1:
                        historical.add(record["uri"])
                if selected is not None and len(selected) * 3 < 100:
                    # A small batch has at most three canonical levels per URI;
                    # a full page signals overflow, including unseen old IDs.
                    historical.update(selected)
            recovery_uris = sorted(
                (missing | historical) & selected if selected is not None else missing | historical
            )
            for start in range(0, len(recovery_uris), 50):
                chunk = recovery_uris[start : start + 50]
                recovery_scope = And([scope, Or([Eq("uri", uri) for uri in chunk])])
                async for page in self._timestamp_scan_pages(
                    ctx,
                    recovery_scope,
                    batch_size=100,
                    output_fields=fields,
                    timestamp_bounds=False,
                ):
                    remember(page)
                    if changed:
                        break
                if changed:
                    break

            if had_full_page and not changed:
                backend = await self._get_backend_for_context(ctx)
                mode = getattr(backend, "_mode", None) or self.mode
                if mode in {"pgvector", "opengauss"}:
                    # SQL DESC puts NULL timestamps first; inspect that tail only.
                    probe = await backend.strict_query(
                        filter=scope,
                        limit=1,
                        offset=0,
                        output_fields=fields + ["updated_at"],
                        order_by="updated_at",
                        order_desc=True,
                    )
                    if probe and probe[0].get("updated_at") is None:
                        offset = 0
                        while True:
                            page = await backend.strict_query(
                                filter=scope,
                                limit=100,
                                offset=offset,
                                output_fields=fields + ["updated_at"],
                                order_by="updated_at",
                                order_desc=True,
                            )
                            null_records = [
                                record for record in page if record.get("updated_at") is None
                            ]
                            remember(null_records)
                            if changed or len(page) < 100 or len(null_records) < len(page):
                                break
                            offset += len(page)

        if entry_uris is not None and changed:
            # Preserve legacy URI/ID-change tolerance; genuine read errors propagate.
            legacy_records, _ = await self._read_uri_transfer_entries(
                ctx, entry_uris, include_full_records=False
            )
            return legacy_records
        return list(records.values())

    async def _fetch_transfer_records(
        self, ctx: RequestContext, inventory: List[Dict[str, Any]]
    ) -> List[Dict[str, Any]]:
        async def fetch(chunk: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
            expected = {str(record["id"]): record["uri"] for record in chunk}
            records = await self._strict_transfer_get(ctx, list(expected))
            by_id: Dict[str, Dict[str, Any]] = {}
            # Match legacy per-entry reads: concurrent misses/URI changes are
            # skipped; backend read failures still propagate.
            for record in records:
                record_id = str(record.get("id") or "")
                if (
                    record_id not in expected
                    or record.get("uri") != expected[record_id]
                    or record.get("account_id") not in (None, ctx.account_id)
                ):
                    continue
                by_id[record_id] = record
            return [by_id[record_id] for record_id in expected if record_id in by_id]

        pages = await bounded_map(
            (inventory[start : start + 100] for start in range(0, len(inventory), 100)),
            fetch,
            concurrency=FILE_TASK_CONCURRENCY,
        )
        return [record for page in pages for record in page]

    async def _scan_uri_transfer_scope(
        self,
        ctx: RequestContext,
        uri: str,
        *,
        recursive: bool,
        include_full_records: bool,
        batch_size: int = 100,
        entry_uris: List[str] | None = None,
    ) -> tuple[List[Dict[str, Any]], int]:
        """Scan one URI scope without a fixed total-record limit."""
        selected_entries = set(entry_uris) if entry_uris is not None else None
        if selected_entries is not None:
            if not selected_entries:
                return [], 0
            filters = [
                self._uri_transfer_filter(ctx, entry, recursive=False)
                for entry in sorted(selected_entries)
            ]
            transfer_filter = filters[0] if len(filters) == 1 else Or(filters)
        else:
            transfer_filter = self._uri_transfer_filter(ctx, uri, recursive=recursive)
        expected_count = await self._strict_transfer_count(ctx, transfer_filter)
        records: List[Dict[str, Any]] = []
        cursor: Optional[str] = None
        batches = 0
        seen_cursors: set[str] = set()
        seen_ids: set[str] = set()
        scanned_count = 0
        while True:
            page, next_cursor = await self._strict_transfer_page(
                ctx,
                transfer_filter,
                limit=batch_size,
                cursor=cursor,
                output_fields=["id", "uri"],
            )
            batches += 1
            if not page and scanned_count < expected_count:
                raise RuntimeError(
                    f"Vector scan ended after {scanned_count} of {expected_count} records under {uri}"
                )
            scanned_count += len(page)
            for record in page:
                record_id = record.get("id")
                if not record_id:
                    raise RuntimeError(f"Vector records without IDs found under {uri}")
                normalized_id = str(record_id)
                if normalized_id in seen_ids:
                    raise RuntimeError(
                        f"Vector scan returned duplicate vector record {normalized_id} under {uri}"
                    )
                seen_ids.add(normalized_id)
            scoped = [
                record
                for record in page
                if isinstance(record.get("uri"), str)
                and (
                    record["uri"] in selected_entries
                    if selected_entries is not None
                    else record["uri"] == uri
                    or (recursive and record["uri"].startswith(uri.rstrip("/") + "/"))
                )
            ]
            if include_full_records and scoped:
                ids = [str(record["id"]) for record in scoped if record.get("id")]
                if len(ids) != len(scoped):
                    raise RuntimeError(f"Vector records without IDs found under {uri}")
                full_records = await self._strict_transfer_get(ctx, ids)
                by_id = {str(record["id"]): record for record in full_records if record.get("id")}
                if len(by_id) != len(ids):
                    raise RuntimeError(f"Failed to fetch complete vector records under {uri}")
                records.extend(by_id[record_id] for record_id in ids)
            else:
                records.extend(scoped)

            if scanned_count == expected_count:
                break
            if scanned_count > expected_count:
                raise RuntimeError(
                    f"Vector scan returned {scanned_count} records but count was {expected_count} "
                    f"under {uri}"
                )
            if next_cursor is None:
                raise RuntimeError(
                    f"Vector scan cursor ended after {scanned_count} of {expected_count} records "
                    f"under {uri}"
                )
            if next_cursor in seen_cursors:
                raise RuntimeError(f"Vector scroll cursor repeated under {uri}: {next_cursor}")
            seen_cursors.add(next_cursor)
            cursor = next_cursor
        return records, batches

    async def _delete_vector_transfer_ids(
        self,
        ctx: RequestContext,
        ids: List[str],
        *,
        batch_size: int = 100,
        replacements: List[Dict[str, Any]] | None = None,
    ) -> int:
        deleted = 0
        backend = await self._get_backend_for_context(ctx) if replacements is not None else None
        if getattr(backend, "_mode", None) not in {"vikingdb", "volcengine"}:
            backend = None
        replacements_by_id = (
            {str(payload["id"]): payload for payload in replacements}
            if backend is not None and replacements is not None
            else {}
        )
        for offset in range(0, len(ids), batch_size):
            batch = ids[offset : offset + batch_size]
            if backend is not None:
                # Reuse the tenant check that precedes a transfer's deletion.
                # The point read exposes the root's own UUID, without inheritance.
                records = await backend.strict_get(batch)
                preserved = set()
                for record in records:
                    if record.get("level") != 0 or not record.get("item_uuids"):
                        continue
                    record_id = str(record["id"])
                    if record_id != vector_record_id(ctx.account_id, str(record["uri"]), 0):
                        continue
                    payload = replacements_by_id.get(record_id)
                    if payload is None:
                        preserved.add(record_id)
                    elif not payload.get("item_uuids"):
                        payload["item_uuids"] = record["item_uuids"]
                        payload["item_attrs"] = record.get("item_attrs") or []
                batch = [record_id for record_id in batch if record_id not in preserved]
                if not batch:
                    continue
                batch_deleted = await backend.strict_delete(batch, records=records)
            else:
                batch_deleted = await self._strict_transfer_delete(ctx, batch)
            residual = await self._strict_transfer_get(ctx, batch)
            if residual:
                raise RuntimeError(
                    f"Vector cleanup deleted {batch_deleted} of {len(batch)} records and left "
                    f"{len(residual)} records"
                )
            if batch_deleted != len(batch):
                logger.debug(
                    "Vector cleanup removed %s of %s attempted IDs; remaining IDs were never written",
                    type(batch_deleted).__name__,
                    len(batch),
                )
            deleted += batch_deleted
        return deleted

    @staticmethod
    def _vector_entry_uri(uri: str, known_uris: Container[str] = ()) -> str:
        """Prefer real entry URIs; only strip a trailing chunk identifier."""
        if uri in known_uris:
            return uri
        base, marker, suffix = uri.rpartition("#")
        if marker and "/" not in suffix and suffix.startswith(("chunk_", "chunk-")):
            return base
        return uri

    @staticmethod
    def _validate_uri_transfer_scopes(source_uri: str, target_uri: str) -> None:
        if uri_in_transfer_scope(target_uri, source_uri, recursive=True) or uri_in_transfer_scope(
            source_uri, target_uri, recursive=True
        ):
            raise InvalidArgumentError(
                "source and target vector scopes must not be equal or contain one another"
            )

    @staticmethod
    def _local_move_destinations(
        manifest: tuple[_TransferEntryView, ...],
        source_records: list[Dict[str, Any]],
        source_items: tuple[str, ...],
        target_items: tuple[str, ...],
        physical_uri: Callable[[str], str],
    ) -> tuple[dict[str, str], dict[str, str]]:
        """Assign one destination URI per physical entry, from parents to children."""
        entries = {physical_uri(entry.source_uri): entry for entry in manifest}
        target_paths = {physical_uri(entry.target_uri) for entry in manifest}
        names: dict[str, str] = {}
        for uri in (*source_items, *(row["uri"] for row in source_records)):
            physical = physical_uri(uri)
            while physical in entries:
                uri, _, name = uri.rpartition("/")
                if len(name.encode("utf-8")) > len(names.get(physical, "").encode("utf-8")):
                    names[physical] = name
                physical = physical.rpartition("/")[0]

        # Keep the actual URI of an existing target Item and its ancestry.
        target_roots = {physical_uri(uri) for uri in target_items}
        anchors: dict[str, str] = {}
        for uri in target_items:
            physical = physical_uri(uri)
            while physical in target_paths:
                if anchors.setdefault(physical, uri) != uri:
                    raise ConflictError("Conflicting spellings for destination Item", resource=uri)
                physical = physical.rpartition("/")[0]
                uri = uri.rpartition("/")[0]

        destinations: dict[str, str] = {}
        for physical, entry in entries.items():
            parent, _, listed_name = physical.rpartition("/")
            destination = entry.target_uri.rstrip("/")
            if parent in destinations:
                destination = f"{destinations[parent]}/{names.get(physical, listed_name)}"
            destinations[physical] = anchors.get(physical_uri(entry.target_uri), destination)

        declarations: dict[str, str] = {}
        for uri in source_items:
            destination = destinations.get(physical_uri(uri))
            if destination is not None:
                if physical_uri(destination) in target_roots:
                    raise InvalidArgumentError("Item move target already has a declaration")
                declarations[uri.removeprefix("viking:/")] = destination
        return destinations, declarations

    @staticmethod
    async def _deduplicate_local_move_vectors(
        writes: list[_VectorTransferRow],
        physical_uri: Callable[[str], str],
        current_content_md5: Callable[[str], Awaitable[str]],
    ) -> list[_VectorTransferRow]:
        """Choose a single vector version when multiple URIs name the same file."""
        by_entry: dict[tuple[str, str], list[_VectorTransferRow]] = defaultdict(list)
        for entry in writes:
            row, _, _ = entry
            by_entry[physical_uri(row["uri"]), str(row.get("level", 2))].append(entry)

        def updated_at(entry: _VectorTransferRow) -> float:
            value = entry[0].get("updated_at")
            if isinstance(value, (int, float)):
                return value / 1000
            if value:
                try:
                    timestamp = parse_iso_datetime(value)
                    return (
                        timestamp if timestamp.tzinfo else timestamp.replace(tzinfo=timezone.utc)
                    ).timestamp()
                except (TypeError, ValueError):
                    pass
            return float("-inf")

        selected: list[_VectorTransferRow] = []
        for (path, level), entries in by_entry.items():
            if len({row["uri"] for row, _, _ in entries}) < 2:
                selected.extend(entries)
                continue
            candidates = entries
            if level == "2" and len({row.get("md5") or "" for row, _, _ in entries}) > 1:
                digest = await current_content_md5(path)
                candidates = [
                    entry for entry in entries if entry[0].get("md5") == digest
                ] or entries
            versions = [(updated_at(entry), entry) for entry in candidates]
            latest, chosen = max(versions, key=lambda version: version[0])
            row, _, _ = chosen
            if any(
                version == latest
                and any(
                    entry[0].get(field) != row.get(field) for field in ("vector", "sparse_vector")
                )
                for version, entry in versions
            ):
                raise ConflictError(
                    "Cannot determine the latest vector for shortened URI", resource=path
                )
            selected.append(chosen)
        return selected

    async def _prepare_uri_transfer(
        self,
        ctx: RequestContext,
        source_uri: str,
        target_uri: str,
        *,
        recursive: bool,
        source_uris: List[str] | None,
        target_entry_exists: Callable[[str], Awaitable[bool]] | None = None,
        source_expected_levels: Mapping[str, set[int]] | None = None,
        physical_uri: Callable[[str], str] | None = None,
        source_aliases: tuple[str, ...] = (),
        target_aliases: tuple[str, ...] = (),
        current_content_md5: Callable[[str], Awaitable[str]] | None = None,
        manifest: tuple[_TransferEntryView, ...] = (),
        source_items: tuple[str, ...] = (),
        target_items: tuple[str, ...] = (),
        shortened_uri_prefix: Callable[[str], str | None] | None = None,
    ) -> _PreparedVectorTransfer:
        """Read and validate a transfer without modifying files or vectors.

        ``source_uris`` selects entries; an explicit empty list is a no-op.
        Expected levels only guide inventory recovery for selected entries.
        ``physical_uri`` matches indexed URIs to listed filesystem entries
        and includes old rows indexed under a shortened name.
        """
        source_uri = resolve_uri(source_uri).uri
        target_uri = resolve_uri(target_uri).uri
        self._validate_uri_transfer_scopes(source_uri, target_uri)
        selected_source_uris = {
            resolve_uri(uri).uri
            for uri in (source_uris if source_uris is not None else [source_uri])
        }
        if source_uris is not None and not selected_source_uris:
            return _PreparedVectorTransfer(
                account_id=ctx.account_id,
                target_uri=target_uri,
                recursive=recursive,
                source_records=(),
                batches=0,
            )
        use_entry_queries = source_uris is not None or not recursive
        use_manifest_scan = recursive and source_uris is not None
        physical_source_uri = physical_uri(source_uri) if physical_uri else source_uri
        source_scopes = tuple(dict.fromkeys((source_uri, *source_aliases, physical_source_uri)))

        def listed_entry(uri: str) -> str:
            if uri in selected_source_uris or physical_uri is None:
                return uri
            return rewrite_transfer_uri(physical_uri(uri), physical_source_uri, source_uri)

        def stored_source_scope(uri: str) -> str:
            return next(
                (
                    scope
                    for scope in source_scopes[1:]
                    if uri_in_transfer_scope(uri, scope, recursive=recursive)
                ),
                source_uri,
            )

        def source_entry(record: Dict[str, Any]) -> str:
            uri = record["uri"]
            logical = rewrite_transfer_uri(uri, stored_source_scope(uri), source_uri)
            return self._vector_entry_uri(logical, selected_source_uris)

        entry_uris = list(
            dict.fromkeys(
                rewrite_transfer_uri(uri, source_uri, scope)
                for scope in source_scopes
                for uri in sorted(selected_source_uris)
            )
        )

        if source_expected_levels is not None:
            source_expected_levels = {
                resolve_uri(uri).uri: levels for uri, levels in source_expected_levels.items()
            }
        if use_manifest_scan:
            source_scope: FilterExpr = And(
                [Eq("account_id", ctx.account_id), PathScope("uri", source_uri, depth=-1)]
            )
            if len(source_scopes) > 1:
                source_scope = Or(
                    [
                        source_scope,
                        *(
                            self._uri_transfer_filter(ctx, scope, recursive=True)
                            for scope in source_scopes[1:]
                        ),
                    ]
                )
            inventory = await self._read_transfer_inventory(
                ctx,
                source_scope,
                what=f"Vector transfer scan under {source_uri}",
                entry_uris=entry_uris,
                expected_levels=source_expected_levels,
            )
            selected_inventory = [
                record
                for record in inventory
                if listed_entry(record["uri"]) in selected_source_uris
            ]
            source_records = await self._fetch_transfer_records(ctx, selected_inventory)
            view_changed = self._inventory_view_changed(selected_inventory, source_records)
            if view_changed:
                # A changed read view can hide extra IDs even at known URIs.
                refreshed = await self._read_transfer_inventory(
                    ctx,
                    source_scope,
                    what=f"Vector transfer recovery under {source_uri}",
                    entry_uris=entry_uris,
                    expected_levels=source_expected_levels,
                )
                initial_ids = {str(record["id"]) for record in selected_inventory}
                source_records.extend(
                    await self._fetch_transfer_records(
                        ctx,
                        [
                            record
                            for record in refreshed
                            if listed_entry(record["uri"]) in selected_source_uris
                            and str(record["id"]) not in initial_ids
                        ],
                    )
                )
            # Keep the filesystem API's existing per-entry diagnostic count.
            batches = len(selected_source_uris)
        elif not use_entry_queries:
            # Direct vector callers without a filesystem manifest retain subtree scans.
            source_records, batches = await self._scan_uri_transfer_scope(
                ctx, source_uri, recursive=recursive, include_full_records=True
            )
        else:
            # Filesystem transfers supply the actual entries under their locks.
            # Match legacy mv: do not discover independent #chunk_* records.
            source_records, batches = await self._read_uri_transfer_entries(
                ctx, entry_uris, include_full_records=True
            )

        destinations: dict[str, str] = {}
        item_targets: dict[str, str] = {}
        if manifest and physical_uri is not None:
            destinations, item_targets = self._local_move_destinations(
                manifest, source_records, source_items, target_items, physical_uri
            )

        def moved_uri(uri: str, scope: str) -> str:
            if destinations and physical_uri is not None:
                destination = destinations.get(physical_uri(uri))
                if destination is not None:
                    return destination
            return rewrite_transfer_uri(uri, scope, target_uri)

        # Match legacy mv: unindexed source entries leave old target records intact.
        if not source_records:
            return _PreparedVectorTransfer(
                account_id=ctx.account_id,
                target_uri=target_uri,
                recursive=recursive,
                source_records=(),
                batches=batches,
                item_targets=item_targets,
            )
        replacement_source_uris = {source_entry(record) for record in source_records}
        replacement_target_uris = {moved_uri(uri, source_uri) for uri in replacement_source_uris}
        if any(
            not uri_in_transfer_scope(
                physical_uri(uri) if destinations and physical_uri else uri,
                physical_uri(target_uri) if destinations and physical_uri else target_uri,
                recursive=recursive,
            )
            for uri in replacement_target_uris
        ):
            raise InvalidArgumentError("replacement entry is outside the target vector scope")

        indexed_spellings: dict[str, set[str]] = defaultdict(set)
        if destinations and physical_uri is not None and shortened_uri_prefix is not None:
            existing = {physical_uri(entry.target_uri) for entry in manifest if entry.target_exists}
            overwritten = {physical_uri(uri) for uri in replacement_target_uris} & existing
            prefixes = {
                prefix for path in overwritten if (prefix := shortened_uri_prefix(path)) is not None
            }
            for prefix in sorted(prefixes):
                async for uri, kind in self.iter_local_uri_prefix(prefix, ctx=ctx):
                    path = physical_uri(uri)
                    if kind != "move" and path in overwritten:
                        indexed_spellings[path].add(uri)

        def target_spellings(uri: str) -> set[str]:
            spellings = {
                uri,
                *(rewrite_transfer_uri(uri, target_uri, alias) for alias in target_aliases),
            }
            if physical_uri:
                path = physical_uri(uri)
                spellings.add(path)
                spellings.update(indexed_spellings.get(path, ()))
            return spellings

        target_lookup_uris = {
            spelling for uri in replacement_target_uris for spelling in target_spellings(uri)
        }
        # URI spelling alone cannot distinguish a chunk from a real file whose
        # name ends in #chunk_*. Ask the filesystem only for ambiguous candidates.
        independent_targets: Dict[str, bool] = {}

        async def is_independent_target(uri: str) -> bool:
            if target_entry_exists is None or uri in target_lookup_uris:
                return False
            if self._vector_entry_uri(uri, replacement_target_uris) == uri:
                return False
            if uri not in independent_targets:
                independent_targets[uri] = await target_entry_exists(uri)
            return independent_targets[uri]

        writes: list[_VectorTransferRow] = []
        for record in source_records:
            scope = stored_source_scope(record["uri"])
            written_uri = moved_uri(record["uri"], scope)
            if await is_independent_target(written_uri):
                raise InvalidArgumentError(
                    f"vector chunk conflicts with an existing filesystem entry: {written_uri}"
                )
            writes.append((record, scope, written_uri))
        # A chunk cannot carry ACL for its base file URI. Keep the old main record
        # when copy has no main record to replace it, accepting its stale content.
        preserved_acl_uris: set[str] = set()
        if self.acl_manager is not None:
            written_uris = {uri for _, _, uri in writes}
            preserved_acl_uris = {
                uri for uri in replacement_target_uris - written_uris if is_acl_uri(uri)
            }
        # Query only overwritten entries, never destination-only subtrees.
        affected_target_ids: List[str] = []
        if use_manifest_scan:
            target_entries = sorted(target_lookup_uris)
            # Keep canonical L0/L1/L2 records below one page; overflow is then
            # visible even when the historical ID itself has not been read.
            target_batch_size = 100 // 3
            target_expected_levels: Dict[str, set[int]] = {}
            for record in source_records:
                entry = source_entry(record)
                try:
                    levels = {int(record.get("level"))}
                except (TypeError, ValueError):
                    levels = set()
                levels = (source_expected_levels or {}).get(listed_entry(entry), levels)
                uri = moved_uri(entry, source_uri)
                for spelling in target_spellings(uri):
                    target_expected_levels.setdefault(spelling, set()).update(levels)

            async def read_target(entries: List[str]) -> List[Dict[str, Any]]:
                records = await self._read_transfer_inventory(
                    ctx,
                    And(
                        [Eq("account_id", ctx.account_id), Or([Eq("uri", uri) for uri in entries])]
                    ),
                    what=f"Vector transfer target scan under {target_uri}",
                    entry_uris=entries,
                    expected_levels={uri: target_expected_levels[uri] for uri in entries},
                )
                return [record for record in records if record["uri"] in entries]

            target_pages = await bounded_map(
                (
                    target_entries[start : start + target_batch_size]
                    for start in range(0, len(target_entries), target_batch_size)
                ),
                read_target,
                concurrency=FILE_TASK_CONCURRENCY,
            )
            target_records = [record for page in target_pages for record in page]
        elif use_entry_queries:
            target_records, _ = await self._read_uri_transfer_entries(
                ctx, list(target_lookup_uris), include_full_records=False
            )
        else:
            target_records = []
            target_entries = sorted(replacement_target_uris)
            for offset in range(0, len(target_entries), 100):
                records, _ = await self._scan_uri_transfer_scope(
                    ctx,
                    target_uri,
                    recursive=False,
                    include_full_records=False,
                    entry_uris=target_entries[offset : offset + 100],
                )
                target_records.extend(records)
        for record in target_records:
            if record["uri"] not in preserved_acl_uris and not await is_independent_target(
                str(record["uri"])
            ):
                affected_target_ids.append(str(record["id"]))
        target_acl_fields: Dict[str, Dict[str, Any]] = {}
        if self.acl_manager is not None and replacement_target_uris:
            acl_target_uris = {uri for uri in replacement_target_uris if is_acl_uri(uri)}
            # Resolve previous permissions through the actual indexed target spelling.
            acl_sources = {uri: uri for uri in acl_target_uris}
            if physical_uri is not None:
                for uri in acl_target_uris:
                    stored = indexed_spellings.get(physical_uri(uri))
                    if stored and uri not in stored:
                        acl_sources[uri] = max(
                            stored, key=lambda value: (len(value.encode("utf-8")), value)
                        )
            effective_acls = await self.acl_manager.resolve_many(acl_sources.values(), ctx)
            target_acl_fields = {
                uri: effective_acls[lookup].context_fields() for uri, lookup in acl_sources.items()
            }
        if physical_uri is not None and current_content_md5 is not None:
            writes = await self._deduplicate_local_move_vectors(
                writes, physical_uri, current_content_md5
            )
        elif len(source_scopes) > 1:
            # Copies retain the existing preference for the record at the logical URI.
            logical_rows = {
                (uri, row.get("level")) for row, scope, uri in writes if scope == source_uri
            }
            writes = [
                (row, scope, uri)
                for row, scope, uri in writes
                if scope == source_uri or (uri, row.get("level")) not in logical_rows
            ]
        return _PreparedVectorTransfer(
            account_id=ctx.account_id,
            target_uri=target_uri,
            recursive=recursive,
            source_records=tuple(source_records),
            batches=batches,
            affected_target_ids=tuple(affected_target_ids),
            target_acl_fields=target_acl_fields,
            writes=tuple(writes),
            item_targets=item_targets,
        )

    async def copy_uri_mapping(
        self,
        ctx: RequestContext,
        source_uri: str,
        target_uri: str,
        recursive: bool = False,
        *,
        source_uris: List[str] | None = None,
        target_entry_exists: Callable[[str], Awaitable[bool]] | None = None,
        source_expected_levels: Mapping[str, set[int]] | None = None,
    ) -> VectorTransferResult:
        """Copy every vector record in a URI scope without regenerating embeddings."""
        prepared = await self._prepare_uri_transfer(
            ctx,
            source_uri,
            target_uri,
            recursive=recursive,
            source_uris=source_uris,
            target_entry_exists=target_entry_exists,
            source_expected_levels=source_expected_levels,
        )
        return await self._copy_prepared_uri_mapping(ctx, prepared)

    async def _copy_prepared_uri_mapping(
        self, ctx: RequestContext, prepared: _PreparedVectorTransfer
    ) -> VectorTransferResult:
        if prepared.account_id != ctx.account_id:
            raise PermissionDeniedError("prepared vector transfer belongs to another account")
        target_uri = prepared.target_uri
        source_records = prepared.source_records
        target_acl_fields = prepared.target_acl_fields
        result = VectorTransferResult(scanned=len(source_records), batches=prepared.batches)
        timestamp = get_current_timestamp()
        target_payloads = [
            rewrite_vector_record(
                record,
                source_uri=source_uri,
                target_uri=target_uri,
                ctx=ctx,
                mode="copy",
                timestamp=timestamp,
                target_record_uri=destination,
            )
            for record, source_uri, destination in prepared.writes
        ]
        if target_acl_fields:
            for payload in target_payloads:
                acl_fields = target_acl_fields.get(
                    self._vector_entry_uri(str(payload["uri"]), target_acl_fields)
                )
                if acl_fields is not None:
                    payload.update(acl_fields)

        if not target_payloads:
            return result

        if prepared.affected_target_ids:
            await self._delete_vector_transfer_ids(
                ctx,
                list(prepared.affected_target_ids),
                replacements=target_payloads,
            )
        attempted_target_ids: List[str] = []
        try:
            for offset in range(0, len(target_payloads), 100):
                payload_batch = target_payloads[offset : offset + 100]
                attempted_target_ids.extend(str(payload["id"]) for payload in payload_batch)
                written_ids = (
                    await self._upsert_many_raw(payload_batch, ctx=ctx)
                    if target_acl_fields
                    else await self.upsert_many(payload_batch, ctx=ctx)
                )
                if len(written_ids) != len(payload_batch):
                    raise RuntimeError(
                        f"Vector copy wrote {len(written_ids)} of {len(payload_batch)} records"
                    )
                result.written += len(written_ids)
        except Exception as transfer_error:
            try:
                await self._delete_vector_transfer_ids(ctx, attempted_target_ids)
            except Exception as rollback_error:
                diagnostic_suffix = ""
                try:
                    residual_count = len(await self._strict_transfer_get(ctx, attempted_target_ids))
                except Exception as diagnostic_error:
                    residual_count = len(attempted_target_ids)
                    diagnostic_suffix = f"; residual scan failed: {diagnostic_error}"
                raise VectorTransferRollbackError(
                    f"Vector copy failed and target cleanup failed: {rollback_error}"
                    f"{diagnostic_suffix}",
                    phase="copy_target_cleanup",
                    residual_count=residual_count,
                ) from transfer_error
            raise
        return result

    async def update_uri_mapping(
        self,
        ctx: RequestContext,
        source_uri: str,
        target_uri: str,
        recursive: bool = False,
        *,
        source_uris: List[str] | None = None,
        target_entry_exists: Callable[[str], Awaitable[bool]] | None = None,
        restore_acl: Dict[str, Dict[str, Any]] | None = None,
        source_expected_levels: Mapping[str, set[int]] | None = None,
    ) -> VectorTransferResult:
        """Move every vector record in a URI scope with compensating rollback."""
        prepared = await self._prepare_uri_transfer(
            ctx,
            source_uri,
            target_uri,
            recursive=recursive,
            source_uris=source_uris,
            target_entry_exists=target_entry_exists,
            source_expected_levels=source_expected_levels,
        )
        return await self._move_prepared_uri_mapping(ctx, prepared, restore_acl=restore_acl)

    async def _move_prepared_uri_mapping(
        self,
        ctx: RequestContext,
        prepared: _PreparedVectorTransfer,
        *,
        restore_acl: Dict[str, Dict[str, Any]] | None = None,
        commit_item_move: Callable[[list[str], list[dict[str, Any]]], Awaitable[None]]
        | None = None,
    ) -> VectorTransferResult:
        if prepared.account_id != ctx.account_id:
            raise PermissionDeniedError("prepared vector transfer belongs to another account")
        target_uri = prepared.target_uri
        source_records = prepared.source_records
        target_acl_fields = dict(prepared.target_acl_fields)
        result = VectorTransferResult(
            scanned=len(source_records),
            batches=prepared.batches,
            # Keep the original ACL only for a failed move's compensation.
            source_acl={
                str(record["uri"]): {
                    key: value for key, value in record.items() if key in ACL_CONTEXT_FIELDS
                }
                for record in source_records
            },
        )
        if restore_acl is not None:
            target_acl_fields.update(restore_acl)
        if not source_records and commit_item_move is None:
            return result

        timestamp = get_current_timestamp()
        target_payloads: List[Dict[str, Any]] = []
        for record, source_scope, destination in prepared.writes:
            payload = rewrite_vector_record(
                record,
                source_uri=source_scope,
                target_uri=target_uri,
                ctx=ctx,
                mode="move",
                timestamp=timestamp,
                target_record_uri=destination,
            )
            acl_fields = target_acl_fields.get(
                self._vector_entry_uri(str(payload["uri"]), target_acl_fields)
            )
            if acl_fields is not None:
                payload.update(acl_fields)
            target_payloads.append(payload)
        target_ids = [str(payload["id"]) for payload in target_payloads]
        source_ids = [str(record["id"]) for record in source_records]
        if commit_item_move is not None:
            if not target_acl_fields:
                target_payloads = await self._materialize_acl_fields(target_payloads, ctx)
            backend = await self._get_backend_for_context(ctx)
            targets = await backend._prepare_bound_upserts(target_payloads)
            # A put already replaces the previous row and its scalar postings.
            stale_targets = set(prepared.affected_target_ids).difference(target_ids)
            await commit_item_move(source_ids + sorted(stale_targets), targets)
            result.written = len(targets)
            result.deleted = len(source_ids)
            return result
        if prepared.affected_target_ids:
            await self._delete_vector_transfer_ids(
                ctx,
                list(prepared.affected_target_ids),
                replacements=target_payloads,
            )
        attempted_target_ids: List[str] = []
        try:
            for offset in range(0, len(target_payloads), 100):
                payload_batch = target_payloads[offset : offset + 100]
                attempted_target_ids.extend(str(payload["id"]) for payload in payload_batch)
                written_ids = (
                    await self._upsert_many_raw(payload_batch, ctx=ctx)
                    if target_acl_fields
                    else await self.upsert_many(payload_batch, ctx=ctx)
                )
                if len(written_ids) != len(payload_batch):
                    raise RuntimeError(
                        f"Vector move wrote {len(written_ids)} of {len(payload_batch)} records"
                    )
                result.written += len(written_ids)
        except Exception as transfer_error:
            try:
                await self._delete_vector_transfer_ids(ctx, attempted_target_ids)
            except Exception as rollback_error:
                diagnostic_suffix = ""
                try:
                    residual_count = len(await self._strict_transfer_get(ctx, attempted_target_ids))
                except Exception as diagnostic_error:
                    residual_count = len(attempted_target_ids)
                    diagnostic_suffix = f"; residual scan failed: {diagnostic_error}"
                raise VectorTransferRollbackError(
                    f"Vector move prepare failed and target cleanup failed: {rollback_error}"
                    f"{diagnostic_suffix}",
                    phase="move_target_cleanup",
                    residual_count=residual_count,
                ) from transfer_error
            raise

        try:
            for offset in range(0, len(source_ids), 100):
                source_batch = source_ids[offset : offset + 100]
                deleted = await self._strict_transfer_delete(ctx, source_batch)
                if deleted != len(source_batch):
                    raise RuntimeError(
                        f"Vector move deleted {deleted} of {len(source_batch)} source records"
                    )
                result.deleted += deleted
        except Exception as transfer_error:
            rollback_errors: List[Exception] = []
            try:
                restored_ids = await self._upsert_many_raw(list(source_records), ctx=ctx)
                result.restored = len(restored_ids)
                if result.restored != len(source_records):
                    raise RuntimeError(
                        f"Vector move restored {result.restored} of {len(source_records)} records"
                    )
            except Exception as rollback_error:
                rollback_errors.append(rollback_error)
            try:
                await self._delete_vector_transfer_ids(ctx, target_ids)
            except Exception as rollback_error:
                rollback_errors.append(rollback_error)
            if rollback_errors:
                raise VectorTransferRollbackError(
                    "Vector move source deletion failed and compensation was incomplete: "
                    + "; ".join(str(error) for error in rollback_errors),
                    phase="move_source_restore",
                    residual_count=len(source_records),
                ) from transfer_error
            raise
        return result

    def _build_scope_filter(
        self,
        ctx: RequestContext,
        context_type: Optional[str],
        target_directories: Optional[List[str]],
        extra_filter: Optional[FilterExpr | Dict[str, Any]],
        level: Optional[List[int]] = None,
        *,
        acl_enabled: bool,
    ) -> Optional[FilterExpr]:
        targets = [target_dir for target_dir in target_directories or [] if target_dir]
        tenant_filter = self._tenant_filter(ctx, acl_enabled=acl_enabled)
        if (
            tenant_filter
            and not acl_enabled
            and ctx.data_access is None
            and self._targets_within_visible_roots(ctx, targets)
        ):
            # The target scopes are already narrower than the tenant-visible
            # roots. Keep account isolation, but avoid recursively evaluating
            # the broader path scopes as an additional filter.
            tenant_filter = Eq("account_id", ctx.account_id)
        return build_scope_filter(
            context_type=context_type,
            base_filter=tenant_filter,
            target_directories=targets,
            target_depth=-1,
            wrap_single_target=True,
            extra_filter=extra_filter,
            level=level,
        )

    @staticmethod
    def _targets_within_visible_roots(ctx: RequestContext, targets: List[str]) -> bool:
        if not targets:
            return False

        root_parts = [tuple(uri_parts(root)) for root in visible_roots(ctx)]
        return all(
            any(
                len(target_parts) >= len(root) and target_parts[: len(root)] == root
                for root in root_parts
            )
            for target_parts in (tuple(uri_parts(target)) for target in targets)
        )

    @staticmethod
    def _required_uri_scope(request_filter: Dict[str, Any] | FilterExpr) -> str | None:
        """Read a mandatory, positive URI scope without interpreting raw filters."""
        predicates = request_filter.conds if isinstance(request_filter, And) else [request_filter]
        for predicate in predicates:
            if (
                not isinstance(predicate, PathScope)
                or predicate.field != "uri"
                or type(predicate.depth) is not int
                or predicate.depth < -1
            ):
                continue
            path = predicate.path
            if not isinstance(path, str) or not path.startswith("viking://"):
                continue
            if any(marker in path for marker in ("?", "#", "\\")):
                continue
            parts = path.removeprefix("viking://").rstrip("/").split("/")
            if all(part not in ("", ".", "..") for part in parts):
                return path
        return None

    def _tenant_filter(
        self,
        ctx: RequestContext,
        *,
        acl_enabled: bool,
        request_filter: Optional[Dict[str, Any] | FilterExpr] = None,
    ) -> Optional[FilterExpr]:
        if ctx.bypass_acl:
            return Eq("account_id", ctx.account_id)
        if ctx.role == Role.ROOT:
            return None

        account_filter = Eq("account_id", ctx.account_id)
        if ctx.data_access is not None:
            account_filter = And([account_filter, ctx.data_access.query_filter()])
        elif request_filter is not None:
            scope = self._required_uri_scope(request_filter)
            if scope is not None and self._targets_within_visible_roots(ctx, [scope]):
                # The request itself enforces the visible root. Resources still need READ ACL.
                if acl_enabled and is_acl_uri(scope) and ctx.role != Role.ADMIN:
                    return And([account_filter, acl_filter(ctx, AclAction.READ)])
                return account_filter
        if not acl_enabled:
            return And(
                [
                    account_filter,
                    Or([PathScope("uri", root, depth=-1) for root in visible_roots(ctx)]),
                ]
            )

        shared_acl_filter = And(
            [
                PathScope("uri", "viking://resources", depth=-1),
                acl_filter(ctx, AclAction.READ),
            ]
        )
        access_filters: List[FilterExpr] = [
            *(
                PathScope("uri", root, depth=-1)
                for root in visible_roots(ctx)
                if not is_acl_uri(root)
            ),
            shared_acl_filter,
        ]
        if ctx.role == Role.ADMIN:
            access_filters.append(PathScope("uri", "viking://resources", depth=-1))
        return And([account_filter, Or(access_filters)])

    async def _acl_enabled(self, ctx: RequestContext) -> bool:
        return self.acl_manager is not None and await self.acl_manager.is_enabled(ctx.account_id)

    @staticmethod
    def _merge_filters(*filters: Optional[FilterExpr | Dict[str, Any]]) -> Optional[FilterExpr]:
        return merge_filters(*filters)
