# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""
Collection schema definitions for OpenViking.

Provides centralized schema definitions and factory functions for creating collections,
similar to how init_viking_fs encapsulates VikingFS initialization.
"""

import asyncio
import hashlib
import json
import logging
import threading
import time
from contextlib import asynccontextmanager, nullcontext
from dataclasses import dataclass
from typing import Any, Dict, List, Optional

from openviking.core.context import ContextType
from openviking.models.embedder.base import embed_compat
from openviking.models.model_error import UNKNOWN_BRIEF, ModelErrorKind, brief_for, model_error_kind
from openviking.observability.log_safety import safe_log_fields, safe_uri_for_log
from openviking.server.error_mapping import map_upstream_model_error
from openviking.server.identity import RequestContext, Role
from openviking.service.task_domain import make_work_error, resolve_work_errors_code
from openviking.service.task_tracker_concurrency import run_to_completion
from openviking.service.task_work_index import get_task_context
from openviking.storage.acl import (
    ACL_GRANT_FIELDS,
    ACL_MODE_FIELD,
    DIRECTORY_ACL_LOCK_TIMEOUT_SECS,
    EMPTY_ACL_GRANT,
    AclMode,
    is_acl_uri,
)
from openviking.storage.errors import (
    CollectionNotFoundError,
    EmbeddingConfigurationError,
    EmbeddingRebuildRequiredError,
)
from openviking.storage.index_action import FieldPatch, IndexAction
from openviking.storage.queuefs.embedding_msg import (
    EmbeddingMsg,
    IncompleteInitialRecordError,
    missing_initial_record_fields,
)
from openviking.storage.queuefs.named_queue import DequeueHandlerBase
from openviking.storage.queuefs.process_result import ProcessOutcome, ProcessResult
from openviking.storage.vector_ids import vector_record_id
from openviking.storage.viking_vector_index_backend import (
    UpsertOptions,
    VikingVectorIndexBackend,
    normalize_upsert_options,
)
from openviking.telemetry import bind_ingestion_source_type, bind_telemetry, resolve_telemetry
from openviking.utils.circuit_breaker import CircuitBreakerOpen
from openviking.utils.log_correlation import log_correlation
from openviking.utils.model_aimd import ModelCallDeferred
from openviking.utils.tags import merge_search_tags
from openviking.utils.time_utils import get_current_timestamp
from openviking_cli.session.user_id import UserIdentifier
from openviking_cli.utils import get_logger
from openviking_cli.utils.config.open_viking_config import OpenVikingConfig

logger = get_logger(__name__)
EMBEDDING_META_MARKER = "\n\n[openviking.embedding]\n"

_EMBEDDING_COMPATIBILITY_KEYS = ("provider", "model", "dimension", "model_identity")


@dataclass
class RequestQueueStats:
    processed: int = 0
    requeue_count: int = 0
    error_count: int = 0


class CollectionSchemas:
    """
    Centralized collection schema definitions.
    """

    @staticmethod
    def context_collection(
        name: str, vector_dim: int, description: Optional[str] = None
    ) -> Dict[str, Any]:
        """
        Get the schema for the unified context collection.

        Args:
            name: Collection name
            vector_dim: Dimension of the dense vector field

        Returns:
            Schema definition for the context collection
        """
        fields = [
            {"FieldName": "id", "FieldType": "string", "IsPrimaryKey": True},
            {"FieldName": "uri", "FieldType": "path"},
            # type 字段：当前版本未使用，保留用于未来扩展
            # 预留用于表示资源的具体类型，如 "file", "directory", "image", "video", "repository" 等
            {"FieldName": "type", "FieldType": "string"},
            # context_type 字段：区分上下文的大类
            # 枚举值："resource"（资源，默认）, "memory"（记忆）, "skill"（技能）
            # 推导规则：
            #   - URI 位于 user skills 目录下 → "skill"
            #   - URI 包含 "memories" → "memory"
            #   - 其他情况 → "resource"
            {"FieldName": "context_type", "FieldType": "string"},
            {"FieldName": "vector", "FieldType": "vector", "Dim": vector_dim},
            {"FieldName": "sparse_vector", "FieldType": "sparse_vector"},
            {"FieldName": "created_at", "FieldType": "date_time"},
            {"FieldName": "updated_at", "FieldType": "date_time"},
            {"FieldName": "active_count", "FieldType": "int64"},
        ]
        fields.extend(
            [
                # level 字段：区分 L0/L1/L2 层级
                # 枚举值：
                #   - 0 = L0（abstract，摘要）
                #   - 1 = L1（overview，概览）
                #   - 2 = L2（detail/content，详情/内容，默认）
                # URI 命名规则：
                #   - level=0: {目录}/.abstract.md
                #   - level=1: {目录}/.overview.md
                #   - level=2: {文件路径}
                {"FieldName": "level", "FieldType": "int64"},
                {"FieldName": "name", "FieldType": "string"},
                {"FieldName": "description", "FieldType": "string"},
                {"FieldName": "tags", "FieldType": "string"},
                {"FieldName": "search_tags", "FieldType": "list<string>"},
                {"FieldName": "abstract", "FieldType": "string"},
                {"FieldName": "content", "FieldType": "text"},
                # md5 of the final stored file bytes for this record's URI. Used by
                # incremental diff to skip re-processing unchanged files. Older
                # records may lack it; callers must treat missing/empty as "unknown"
                # and fall back to reading file bytes.
                {"FieldName": "md5", "FieldType": "string", "DefaultValue": ""},
                {"FieldName": "account_id", "FieldType": "string"},
                {"FieldName": "owner_user_id", "FieldType": "string"},
                {
                    "FieldName": ACL_MODE_FIELD,
                    "FieldType": "string",
                    "DefaultValue": AclMode.NONE.value,
                },
                *[
                    {
                        "FieldName": field,
                        "FieldType": "list<string>",
                        "DefaultValue": [EMPTY_ACL_GRANT],
                    }
                    for field in ACL_GRANT_FIELDS
                ],
            ]
        )
        scalar_index = [
            "uri",
            "type",
            "context_type",
            "created_at",
            "updated_at",
            "active_count",
        ]
        scalar_index.extend(
            [
                "level",
                "name",
                "tags",
                "search_tags",
                "account_id",
                "owner_user_id",
                ACL_MODE_FIELD,
                *ACL_GRANT_FIELDS,
            ]
        )
        return {
            "CollectionName": name,
            "Description": description or "Unified context collection",
            "Fields": fields,
            "ScalarIndex": scalar_index,
            "FullText": [
                {
                    "Field": "content",
                    "Analyzer": {"Tokenizer": "standard", "StopWordsFilters": ["symbol"]},
                },
            ],
        }


def _get_active_embedding_model_config(config: "OpenVikingConfig") -> Any:
    embedding_cfg = config.embedding
    if embedding_cfg.hybrid is not None:
        return embedding_cfg.hybrid
    if embedding_cfg.dense is not None:
        return embedding_cfg.dense
    if embedding_cfg.sparse is not None:
        return embedding_cfg.sparse
    raise ValueError("No active embedding model configuration found")


def _build_embedding_metadata(config: "OpenVikingConfig") -> Dict[str, Any]:
    model_cfg = _get_active_embedding_model_config(config)
    # When credentials are configured, the first credential drives the actual
    # provider/model used at request time (see EmbeddingConfig._effective_*),
    # so the metadata signature must reflect the credential rather than the
    # parent's possibly-default provider/model. Otherwise a credential-only
    # OpenAI config would still be signed as ``provider=volcengine`` (the parent
    # default), masking real vector-space changes.
    first_cred = None
    creds = getattr(model_cfg, "credentials", None) or []
    if creds:
        first_cred = creds[0]
    cred_provider = getattr(first_cred, "provider", None) if first_cred else None
    cred_model = getattr(first_cred, "model", None) if first_cred else None
    provider = (
        cred_provider
        or getattr(model_cfg, "provider", None)
        or getattr(model_cfg, "backend", None)
        or ""
    ).lower()
    model = cred_model or getattr(model_cfg, "model", None) or ""
    dimension = config.embedding.dimension
    model_path = getattr(model_cfg, "model_path", None)
    model_identity = model

    if provider == "local":
        try:
            from openviking.models.embedder.local_embedders import get_local_model_identity

            resolved_identity = get_local_model_identity(model, model_path=model_path)
            model_identity = str(hashlib.sha256(resolved_identity.encode("utf-8")).hexdigest())
        except Exception:
            model_identity = model

    return {
        "provider": provider,
        "model": model,
        "dimension": dimension,
        "model_identity": model_identity,
    }


def _embedding_metadata_compatible(
    existing_meta: Optional[Dict[str, Any]],
    current_meta: Dict[str, Any],
) -> bool:
    if existing_meta is None:
        return False
    return all(
        existing_meta.get(key) == current_meta.get(key) for key in _EMBEDDING_COMPATIBILITY_KEYS
    )


def _collection_has_content_fulltext(meta: Dict[str, Any]) -> bool:
    fields = meta.get("Fields", [])
    has_content = any(
        f.get("FieldName") == "content" and f.get("FieldType") == "text" for f in fields
    )
    fulltext = meta.get("FullText") or []
    if isinstance(fulltext, str):
        try:
            fulltext = json.loads(fulltext)
        except json.JSONDecodeError:
            fulltext = []
    has_content_fulltext = any(
        isinstance(ft, dict) and ft.get("Field") == "content" for ft in fulltext
    )
    return has_content and has_content_fulltext


def _encode_collection_description(
    base_description: str,
    embedding_meta: Dict[str, Any],
) -> str:
    description = (base_description or "Unified context collection").strip()
    meta_json = json.dumps(embedding_meta, sort_keys=True, ensure_ascii=False)
    return f"{description}{EMBEDDING_META_MARKER}{meta_json}"


def _decode_collection_description(
    description: Optional[str],
) -> tuple[str, Optional[Dict[str, Any]]]:
    text = description or ""
    if EMBEDDING_META_MARKER not in text:
        return text, None

    base, meta_json = text.split(EMBEDDING_META_MARKER, 1)
    try:
        payload = json.loads(meta_json.strip())
    except json.JSONDecodeError as _log_error:
        logger.info(
            "Failed to parse collection embedding metadata from description error_type=%s",
            type(_log_error).__name__,
        )
        return text, None
    return base.strip(), payload if isinstance(payload, dict) else None


async def init_context_collection(storage) -> bool:
    """
    Initialize the context collection with proper schema.

    Args:
        storage: Storage interface instance

    Returns:
        True if collection was created, False if already exists
    """
    from openviking_cli.utils.config import get_openviking_config

    config = get_openviking_config()
    name = config.storage.vectordb.name
    vector_dim = config.embedding.dimension
    if not name:
        raise ValueError("Vector DB collection name is required")
    collection_name = name
    embedding_meta = _build_embedding_metadata(config)
    vectordb_cfg = config.storage.vectordb
    uses_volcengine_data_plane = bool(
        vectordb_cfg.backend == "volcengine"
        and getattr(getattr(vectordb_cfg, "volcengine", None), "api_key", None)
    )
    if uses_volcengine_data_plane:
        logger.info(
            "Skip collection bootstrap for volcengine data-plane backend; collection/index/schema must be pre-created out of band"
        )
        return False
    schema = CollectionSchemas.context_collection(
        collection_name,
        vector_dim,
        description=_encode_collection_description("Unified context collection", embedding_meta),
    )
    created = await storage.create_collection(collection_name, schema)
    if created:
        return True

    existing_meta = None
    if hasattr(storage, "get_collection_meta"):
        existing_meta = await storage.get_collection_meta()

    if not existing_meta:
        raise EmbeddingConfigurationError(
            "Existing collection metadata is unavailable; cannot validate embedding compatibility"
        )

    actual_dimension = next(
        (
            field.get("Dim")
            for field in existing_meta.get("Fields", [])
            if field.get("FieldName") == "vector"
        ),
        None,
    )
    if actual_dimension is not None and actual_dimension != vector_dim:
        raise EmbeddingRebuildRequiredError(
            f"Existing collection dimension {actual_dimension} differs from {vector_dim}"
        )

    expected_fields = {field.get("FieldName") for field in schema["Fields"]}
    existing_fields = {field.get("FieldName") for field in existing_meta.get("Fields", [])}
    missing_fields = sorted(expected_fields - existing_fields)
    expected_scalar_indexes = set(schema["ScalarIndex"])
    existing_scalar_indexes = set(existing_meta.get("ScalarIndex", []))
    missing_scalar_indexes = sorted(expected_scalar_indexes - existing_scalar_indexes)

    async def _update_local_schema() -> None:
        if vectordb_cfg.backend not in {"local", "cuvs"} or "Fields" not in existing_meta:
            return
        if not missing_fields and not missing_scalar_indexes:
            return
        if not hasattr(storage, "update_collection_schema"):
            raise EmbeddingConfigurationError(
                "Local context collection does not support automatic schema updates"
            )
        await storage.update_collection_schema(schema["Fields"], schema["ScalarIndex"])

    base_description, existing_embedding_meta = _decode_collection_description(
        existing_meta.get("Description")
    )

    # Schema compatibility check: actual collection schema controls whether
    # VikingDB full-text grep can be used. Missing content/FullText should only
    # disable the vikingdb grep path, not block server startup.
    if (
        "Fields" in existing_meta or "FullText" in existing_meta
    ) and not _collection_has_content_fulltext(existing_meta):
        logger.info(
            "Collection schema does not support VikingDB full-text grep Missing 'content' field or FullText config. grep engine=auto will fall back to fs. Recreate the collection to enable vikingdb-based grep."
        )

    if _embedding_metadata_compatible(existing_embedding_meta, embedding_meta):
        await _update_local_schema()
        return False

    existing_count = await storage.count() if hasattr(storage, "count") else 0
    if existing_embedding_meta is None and existing_count == 0:
        if hasattr(storage, "update_collection_description"):
            await storage.update_collection_description(
                _encode_collection_description(
                    base_description or "Unified context collection",
                    embedding_meta,
                )
            )
            await _update_local_schema()
            return False

    if existing_embedding_meta is None:
        logger.info(
            "Existing collection has %s vector(s) but no embedding metadata (created by an older version). Backfilling with current config and continuing.",
            existing_count,
        )
        if hasattr(storage, "update_collection_description"):
            await storage.update_collection_description(
                _encode_collection_description(
                    base_description or "Unified context collection",
                    embedding_meta,
                )
            )
        await _update_local_schema()
        return False

    if existing_count == 0 and hasattr(storage, "update_collection_description"):
        await storage.update_collection_description(
            _encode_collection_description(
                base_description or "Unified context collection",
                embedding_meta,
            )
        )
        await _update_local_schema()
        return False

    # Embedding metadata differs from current config and the collection is
    # non-empty. Decide whether the user has explicitly opted in to keep the
    # existing vectors despite the metadata drift.
    existing_dimension = (
        existing_embedding_meta.get("dimension") if existing_embedding_meta else None
    )
    current_dimension = embedding_meta.get("dimension")
    dimension_changed = (
        existing_dimension is not None
        and current_dimension is not None
        and existing_dimension != current_dimension
    )

    allow_override = bool(getattr(config.embedding, "allow_metadata_override", False))
    if (
        allow_override
        and not dimension_changed
        and hasattr(storage, "update_collection_description")
    ):
        logger.info(
            "Embedding metadata changed; overriding metadata with existing vectors retained degraded=true"
        )
        await storage.update_collection_description(
            _encode_collection_description(
                base_description or "Unified context collection",
                embedding_meta,
            )
        )
        await _update_local_schema()
        return False

    if dimension_changed:
        raise EmbeddingRebuildRequiredError(
            "Existing collection embedding dimension "
            f"({existing_dimension}) does not match current configuration "
            f"({current_dimension}). Vectors are incompatible; rebuild is required."
        )

    raise EmbeddingRebuildRequiredError(
        "Existing collection embedding metadata does not match current configuration. "
        "Rebuild is required before using the current embedding model, or set "
        "embedding.allow_metadata_override=true to keep existing vectors when "
        "only provider/model changed (dimension must remain the same)."
    )


class TextEmbeddingHandler(DequeueHandlerBase):
    """
    Text embedding handler that converts text messages to embedding vectors
    and writes results to vector database.

    This handler processes EmbeddingMsg objects where message is a string,
    converts the text to embedding vectors using the configured embedder,
    and writes the complete data including vector to the vector database.

    Supports both dense and sparse embeddings based on configuration.
    """

    _request_stats_lock = threading.Lock()
    _request_stats_by_telemetry_id: Dict[str, RequestQueueStats] = {}
    _request_stats_order: List[str] = []
    _max_cached_stats = 1024

    def __init__(
        self, vikingdb: VikingVectorIndexBackend, embedding_provider=None, *, model_window=None
    ):
        """Initialize the text embedding handler.

        Args:
            vikingdb: VikingVectorIndexBackend instance for writing to vector database
        """
        self._vikingdb = vikingdb
        self._embedding_provider = embedding_provider
        self._model_window = model_window
        self._breaker_open_last_log_at: Dict[str, float] = {}
        self._breaker_open_log_interval = 30.0

    def _log_breaker_open_reenqueue_summary(self, account_id: str) -> None:
        """Log a throttled summary when an open breaker causes re-enqueueing."""
        now = time.monotonic()
        last = self._breaker_open_last_log_at.get(account_id)
        if last is None or now - last >= self._breaker_open_log_interval:
            logger.info(
                "Embedding circuit breaker is open; re-enqueueing messages",
                extra=safe_log_fields({"account_id": account_id}),
            )
            self._breaker_open_last_log_at[account_id] = now

    @classmethod
    def _merge_request_stats(
        cls,
        telemetry_id: str,
        processed: int = 0,
        requeue_count: int = 0,
        error_count: int = 0,
    ) -> None:
        if not telemetry_id:
            return
        with cls._request_stats_lock:
            stats = cls._request_stats_by_telemetry_id.setdefault(telemetry_id, RequestQueueStats())
            stats.processed += processed
            stats.requeue_count += requeue_count
            stats.error_count += error_count
            cls._request_stats_order.append(telemetry_id)
            if len(cls._request_stats_order) > cls._max_cached_stats:
                old_telemetry_id = cls._request_stats_order.pop(0)
                if (
                    old_telemetry_id != telemetry_id
                    and old_telemetry_id in cls._request_stats_by_telemetry_id
                ):
                    cls._request_stats_by_telemetry_id.pop(old_telemetry_id, None)

    @classmethod
    def consume_request_stats(cls, telemetry_id: str) -> Optional[RequestQueueStats]:
        if not telemetry_id:
            return None
        with cls._request_stats_lock:
            return cls._request_stats_by_telemetry_id.pop(telemetry_id, None)

    @staticmethod
    def _embedding_msg_log_context(embedding_msg: Optional[EmbeddingMsg]) -> str:
        """Return the URI-safe context retained in public error messages."""
        if embedding_msg is None:
            return "uri=<unknown>"

        context_data = embedding_msg.context_data or {}
        return f"uri={context_data.get('uri') or '<unknown>'}"

    @classmethod
    def _embedding_delivery_log_context(cls, embedding_msg: Optional[EmbeddingMsg]) -> str:
        """Return request/message IDs plus the safe embedding URI for logs."""
        if embedding_msg is None:
            return f"{log_correlation()} {cls._embedding_msg_log_context(None)}"
        return (
            f"{log_correlation(telemetry_id=embedding_msg.telemetry_id, message_id=embedding_msg.id)} "
            f"uri={safe_uri_for_log(cls._embedding_uri(embedding_msg) or '')}"
        )

    @classmethod
    def _embedding_error_msg(
        cls,
        embedding_msg: Optional[EmbeddingMsg],
        message: str,
    ) -> str:
        return f"{message} ({cls._embedding_msg_log_context(embedding_msg)})"

    @classmethod
    def _log_embedding_error(
        cls,
        level: int,
        message: str,
        embedding_msg: Optional[EmbeddingMsg],
    ) -> None:
        """Log safe failure metadata while retaining public error text in the result."""
        logger.log(
            level,
            "Embedding work failed context=%s error_code=EMBEDDING_WORK_FAILED",
            cls._embedding_delivery_log_context(embedding_msg),
        )

    @staticmethod
    def _embedding_uri(embedding_msg: Optional[EmbeddingMsg]) -> Optional[str]:
        if embedding_msg is None:
            return None
        uri = (embedding_msg.context_data or {}).get("uri")
        return uri if isinstance(uri, str) and uri else None

    @classmethod
    def _embedding_failed(
        cls,
        embedding_msg: Optional[EmbeddingMsg],
        message: str,
        *,
        kind: Optional[ModelErrorKind] = None,
        error: Optional[Exception] = None,
    ) -> ProcessResult:
        """Fail with one structured per-resource error (uri + user brief + code).

        Model failures keep their kind-specific brief and canonical API error
        code; every non-model/internal failure gets the generic brief with no
        code so callers fall back to ``PROCESSING_ERROR``.
        """
        err_brief = (brief_for(kind.value) if kind is not None else None) or UNKNOWN_BRIEF
        mapped = map_upstream_model_error(error) if error is not None else None
        code = mapped.code if mapped is not None else None
        if code is None and isinstance(error, CircuitBreakerOpen):
            code = "UNAVAILABLE"
        detail = make_work_error(
            message=message,
            uri=cls._embedding_uri(embedding_msg),
            err_brief=err_brief,
            code=code,
        )
        return ProcessResult.failed(message, errors=(detail,))

    @staticmethod
    async def _materialize_content(
        embedding_msg: EmbeddingMsg,
        ctx: RequestContext,
    ) -> str:
        from openviking.utils.embedding_utils import materialize_record_content

        inserted_data = embedding_msg.context_data
        return await materialize_record_content(
            uri=inserted_data.get("uri"),
            context_type=inserted_data.get("context_type"),
            is_leaf=bool(inserted_data.get("is_leaf")),
            fallback=(
                embedding_msg.message
                if isinstance(embedding_msg.message, str)
                else inserted_data.get("abstract", "")
            ),
            preloaded=inserted_data.pop("_materialized_content", None),
            ctx=ctx,
        )

    async def _apply_non_embedding_operation(
        self,
        embedding_msg: EmbeddingMsg,
        ctx: RequestContext,
    ) -> Dict[str, Any]:
        if embedding_msg.action is IndexAction.DELETE:
            deleted_count = await self._vikingdb.strict_delete(
                embedding_msg.record_ids,
                ctx=ctx,
            )
            return {"deleted_count": deleted_count}

        record_id = embedding_msg.record_ids[0]
        field_patch = embedding_msg.field_patch
        assert field_patch is not None
        # UPDATE_FIELDS is a read-modify-write patch.  The exact read happens at
        # execution time so append semantics use the latest stored tags rather
        # than the inventory snapshot that produced the durable plan.
        existing_records = await self._vikingdb.get_strict([record_id], ctx=ctx)
        if existing_records:
            existing = dict(existing_records[0])
            resolved = field_patch.resolve(existing)
            changed_fields = {
                field: resolved.get(field)
                for field in field_patch.values
                if resolved.get(field) != existing.get(field)
            }
            if not changed_fields:
                return {"id": record_id, "status": "skipped"}
            changed_fields["updated_at"] = get_current_timestamp()
            updated_record = {**existing, **changed_fields, "id": record_id}
            written_id = await self._vikingdb.upsert(updated_record, ctx=ctx)
            if not written_id:
                raise RuntimeError(f"failed to update vector record: {record_id}")
            return {"id": record_id, **changed_fields}

        initial_record = field_patch.apply({**field_patch.seed_fields, "id": record_id})
        missing_fields = missing_initial_record_fields(initial_record)
        if missing_fields:
            raise IncompleteInitialRecordError(record_id, missing_fields)
        created_id = await self._vikingdb.upsert(initial_record, ctx=ctx)
        if not created_id:
            raise RuntimeError(f"failed to create missing vector record: {record_id}")
        return {"id": record_id, "status": "created"}

    async def try_admit(self, data):
        try:
            message = EmbeddingMsg.from_dict(json.loads(data["data"]))
        except Exception:
            return None
        if (
            not message._model_retry_serial_key
            or message.action not in {IndexAction.UPSERT, IndexAction.MERGE}
            or not isinstance(message.message, (str, list))
        ):
            return None
        prepare = getattr(self._embedding_provider, "try_admit", None)
        if prepare is None:
            return None
        try:
            result = await prepare(
                message.context_data["account_id"], message.failure_requeue_count
            )
        except Exception as exc:
            from openviking.storage.queuefs.model_requeue import is_permanent_queue_error

            if is_permanent_queue_error(exc):
                raise
            result = False
        if result is False:
            from openviking.service.task_domain import TERMINAL_TASK_STATUSES, WorkState
            from openviking.service.task_tracker import get_task_tracker
            from openviking.service.task_work_index import extract_task_metadata

            metadata = extract_task_metadata(data)
            if metadata is not None:
                tracker = get_task_tracker()
                owner = {"account_id": metadata.account_id, "user_id": metadata.user_id}
                task = await tracker.get(metadata.task_id, **owner)
                if (
                    task is None
                    or task.status in TERMINAL_TASK_STATUSES
                    or task.status.value == "cancelling"
                ):
                    return None
                states = await tracker.get_work_states(
                    metadata.task_id, [metadata.work_id], **owner
                )
                if states.get(metadata.work_id) in {
                    WorkState.DONE,
                    WorkState.FAILED,
                    WorkState.CANCELLED,
                }:
                    return None
        return result

    async def on_dequeue(self, data: Optional[Dict[str, Any]]) -> ProcessResult:
        """Process dequeued message and add embedding vector(s)."""
        if not data:
            return ProcessResult.success()

        import json

        try:
            payload = json.loads(data["data"])
            message = EmbeddingMsg.from_dict(payload)
        except Exception as exc:
            return self._embedding_failed(None, f"Invalid embedding message: {exc}")
        from openviking.utils.embedding_admission import (
            bind_embedding_admission,
            current_embedding_admission,
            embedding_admission_prepared,
        )

        admission = current_embedding_admission.get()
        if not embedding_admission_prepared.get():
            try:
                admission = await self.try_admit(data)
            except Exception as exc:
                return self._embedding_failed(
                    message, str(exc), error=exc, kind=model_error_kind(exc)
                )
            if admission is False:
                return ProcessResult.retry(retry_settlement=True)
            with bind_embedding_admission(admission):
                return await self.on_dequeue(data)
        adaptive = (
            (admission is not None or self._model_window is not None)
            and bool(message._model_retry_serial_key)
            and message.action in {IndexAction.UPSERT, IndexAction.MERGE}
        )
        if adaptive and self._vikingdb.has_queue_manager:
            from openviking.storage.queuefs.model_requeue import has_model_replacement

            replacement = await has_model_replacement(self._vikingdb.embedding_queue, message)
            if replacement:
                return ProcessResult.requeued(retry_settlement=True, replacement_exists=True)
            adaptive = replacement is not None
        return await self._apply_message(message, delivery=data, adaptive=adaptive)

    async def write_embedding(self, message: EmbeddingMsg) -> bool:
        """Apply a vector mutation in the caller, including any model call."""
        result = await self._apply_message(message)
        if result.outcome is not ProcessOutcome.SUCCESS:
            from openviking_cli.exceptions import OpenVikingError

            code = resolve_work_errors_code(result.errors, default="PROCESSING_ERROR")
            raise OpenVikingError(
                result.error or f"Inline embedding ended with {result.outcome.value}",
                code=code,
                details={"errors": list(result.errors or ())},
            )
        return True

    async def _upsert_directory_refresh(
        self, data: Dict[str, Any], ctx: RequestContext, options: UpsertOptions
    ) -> str:
        from openviking.storage.viking_fs import get_viking_fs

        fs = get_viking_fs()

        @asynccontextmanager
        async def commit_guard():
            # SetACL takes a tree lock. Only the latest ACL lookup and commit
            # need serialization; payload and SQL preparation precede this lease.
            lease = await fs._async_agfs.pathlock_acquire_exact(
                fs._uri_to_path(data["uri"], ctx=ctx),
                timeout_secs=DIRECTORY_ACL_LOCK_TIMEOUT_SECS,
            )
            try:
                yield
            finally:
                await fs._async_agfs.pathlock_release(lease)

        if options.partial_update or options.acl_update is not None:
            # Explicit ACL updates may also converge descendant records. Preserve
            # their existing lock scope rather than treating them as refresh-only.
            async with commit_guard():
                return await self._vikingdb.upsert(data, ctx=ctx, options=options)

        return await self._vikingdb.upsert(
            data, ctx=ctx, options=options, _commit_guard=commit_guard
        )

    async def _apply_message(
        self, embedding_msg: EmbeddingMsg, *, delivery=None, adaptive=False
    ) -> ProcessResult:
        queue_stats_id = embedding_msg.telemetry_id if delivery is not None else ""
        request_failed_message: Optional[str] = None
        execute_started_at: float | None = None
        queue_wait_ms = 0.0
        execute_status = "ok"
        try:
            execute_started_at = time.perf_counter()
            if delivery is not None and embedding_msg.queue_enqueued_at > 0:
                queue_wait_ms = max((time.time() - embedding_msg.queue_enqueued_at) * 1000.0, 0.0)
            inserted_data = dict(embedding_msg.context_data)
            inserted_data.pop("_write_source", None)  # Ignore sources in already queued messages.
            inserted_data.pop("_write_lease", None)  # Ignore leases in already queued messages.
            logger.debug(
                "Processing embedding message: %s action=%s",
                self._embedding_delivery_log_context(embedding_msg),
                embedding_msg.action.value,
            )
            account_id = inserted_data.get("account_id")
            if not isinstance(account_id, str) or not account_id.strip():
                raise ValueError("Embedding message requires account_id")
            context_user = inserted_data.get("user") or {}
            user_id = context_user.get("user_id") or inserted_data.get("owner_user_id") or "default"
            user = UserIdentifier(account_id=account_id, user_id=user_id)
            ctx = RequestContext(user=user, role=Role.USER, bypass_acl=True)
            collector = resolve_telemetry(embedding_msg.telemetry_id)
            telemetry_ctx = bind_telemetry(collector) if collector is not None else nullcontext()

            with telemetry_ctx:
                if self._vikingdb.is_closing:
                    if delivery is None:
                        raise RuntimeError("Vector store is closing")
                    logger.debug("Skip embedding dequeue during shutdown")
                    self._merge_request_stats(queue_stats_id, processed=1)
                    return ProcessResult.success()

                if embedding_msg.action is IndexAction.NONE:
                    self._merge_request_stats(queue_stats_id, processed=1)
                    logger.debug(
                        "Skipping no-op embedding message: %s", type(embedding_msg.id).__name__
                    )
                    return ProcessResult.success()

                if embedding_msg.action not in {IndexAction.UPSERT, IndexAction.MERGE}:
                    result = await self._apply_non_embedding_operation(embedding_msg, ctx)
                    self._merge_request_stats(queue_stats_id, processed=1)
                    return ProcessResult.success(result)

                if not isinstance(embedding_msg.message, (str, list)):
                    logger.debug(
                        "Skipping unsupported message type: %s",
                        type(embedding_msg.message).__name__,
                    )
                    self._merge_request_stats(queue_stats_id, processed=1)
                    return ProcessResult.success(delivery)

                # Circuit breaker: if API is known-broken, re-enqueue and wait
                provider = self._embedding_provider
                if provider is None:
                    raise RuntimeError("Account embedding provider is not initialized")
                from openviking.utils.embedding_admission import current_embedding_admission

                admission = current_embedding_admission.get() if delivery is not None else None
                embedder = admission if admission is not None else provider.bind(account_id)

                # Generate embedding vector(s)
                if embedder:
                    attempt = None
                    try:
                        import time as _time

                        _embed_t0 = _time.monotonic()
                        from openviking.observability.reporting.facts import bind_embedding_purpose
                        from openviking.observability.reporting.token_sources import (
                            bind_dashboard_token_source_type,
                        )

                        invoke = embed_compat
                        if adaptive or admission is not None:
                            from functools import partial

                            attempt = (
                                admission.attempt
                                if admission is not None
                                else self._model_window.attempt(embedding_msg.failure_requeue_count)
                            )
                            attempt.floor_failures = embedding_msg._model_floor_failures
                            invoke = partial(attempt.call, embed_compat)
                        purpose = embedding_msg.context_data.get("context_type", "unknown")
                        with (
                            bind_ingestion_source_type(embedding_msg.source_type),
                            bind_embedding_purpose(purpose),
                            bind_dashboard_token_source_type(embedding_msg.dashboard_source_type),
                        ):
                            result = await invoke(
                                embedder,
                                embedding_msg.message,
                                is_query=False,
                            )
                        self._breaker_open_last_log_at.pop(account_id, None)
                        _embed_elapsed = _time.monotonic() - _embed_t0
                        try:
                            from openviking.metrics.datasources import EmbeddingEventDataSource

                            EmbeddingEventDataSource.record_success(
                                latency_seconds=float(_embed_elapsed),
                                account_id=embedding_msg.context_data.get("account_id"),
                            )
                        except Exception:
                            pass
                    except CircuitBreakerOpen as embed_err:
                        if delivery is not None and self._vikingdb.has_queue_manager:
                            self._log_breaker_open_reenqueue_summary(account_id)
                            execute_status = "requeued"
                            wait = getattr(embed_err, "retry_after", 0)
                            if wait > 0:
                                await asyncio.sleep(wait)
                            self._merge_request_stats(queue_stats_id, requeue_count=1)
                            if adaptive:
                                return ProcessResult.retry(retry_settlement=True)
                            await self._reenqueue_embedding_msg(embedding_msg)
                            return ProcessResult.requeued()
                        execute_status = "error"
                        logger.error(
                            "Embedding retry unavailable; failing work context=%s",
                            self._embedding_delivery_log_context(embedding_msg),
                        )
                        request_failed_message = self._embedding_error_msg(
                            embedding_msg, "Embedding provider circuit breaker is open"
                        )
                        return self._embedding_failed(
                            embedding_msg,
                            request_failed_message,
                            kind=model_error_kind(embed_err),
                            error=embed_err,
                        )
                    except ModelCallDeferred:
                        execute_status = "deferred"
                        return ProcessResult.retry(retry_settlement=True)
                    except Exception as embed_err:
                        from openviking.utils.model_aimd import ModelRateLimited

                        if (
                            isinstance(embed_err, ModelRateLimited)
                            and self._vikingdb.has_queue_manager
                        ):
                            if attempt is not None:
                                embedding_msg._model_floor_failures = attempt.floor_failures
                            from openviking.storage.queuefs.model_requeue import (
                                model_delivery_id,
                                retry_queue_io,
                            )

                            if embedding_msg.failure_requeue_count < await provider.max_retries(
                                account_id
                            ):
                                embedding_msg.failure_requeue_count += 1
                                context = get_task_context()
                                if context and context.work_id:
                                    embedding_msg._task_work_id = context.work_id
                                queue = self._vikingdb.embedding_queue
                                delivery_id = model_delivery_id(
                                    queue.name,
                                    embedding_msg.id,
                                    embedding_msg.failure_requeue_count,
                                )
                                from uuid import UUID

                                predecessor = UUID(delivery["id"]) if delivery.get("id") else None
                                await retry_queue_io(
                                    lambda: queue.enqueue(
                                        embedding_msg,
                                        delivery_id=delivery_id,
                                        retry_of=predecessor,
                                    )
                                )
                                execute_status = "requeued"
                                self._merge_request_stats(queue_stats_id, requeue_count=1)
                                return ProcessResult.requeued(retry_settlement=True)
                        error_msg = self._embedding_error_msg(
                            embedding_msg,
                            f"Failed to generate embedding: {embed_err}",
                        )
                        kind = model_error_kind(embed_err)
                        try:
                            from openviking.metrics.datasources import EmbeddingEventDataSource

                            EmbeddingEventDataSource.record_error(
                                error_code=kind.value if kind is not None else "unknown",
                                account_id=embedding_msg.context_data.get("account_id"),
                            )
                        except Exception:
                            pass

                        execute_status = "error"
                        self._merge_request_stats(queue_stats_id, error_count=1)
                        log_level = (
                            logging.INFO
                            if kind
                            in {
                                ModelErrorKind.INPUT_TOO_LARGE,
                                ModelErrorKind.INVALID_REQUEST,
                                ModelErrorKind.CONTENT_SAFETY,
                            }
                            else logging.ERROR
                        )
                        self._log_embedding_error(log_level, error_msg, embedding_msg)
                        request_failed_message = error_msg
                        return self._embedding_failed(
                            embedding_msg, error_msg, kind=kind, error=embed_err
                        )

                    # Add dense vector
                    if result.dense_vector:
                        inserted_data["vector"] = result.dense_vector

                    # Add sparse vector if present
                    if result.sparse_vector:
                        inserted_data["sparse_vector"] = result.sparse_vector
                        logger.debug(
                            "Generated sparse vector with %s terms", len(result.sparse_vector)
                        )
                else:
                    error_msg = self._embedding_error_msg(
                        embedding_msg,
                        "Embedder not initialized, skipping vector generation",
                    )
                    self._log_embedding_error(logging.ERROR, error_msg, embedding_msg)
                    try:
                        from openviking.metrics.datasources import EmbeddingEventDataSource

                        EmbeddingEventDataSource.record_error(error_code="not_initialized")
                    except Exception:
                        pass
                    self._merge_request_stats(queue_stats_id, error_count=1)
                    execute_status = "error"
                    request_failed_message = error_msg
                    return self._embedding_failed(embedding_msg, error_msg)

                # Write to vector database
                try:
                    raw_upsert_options = inserted_data.pop("_upsert_options", {})
                    extracted_memory_type = raw_upsert_options.pop("extracted_memory_type", None)
                    # Reuse the actual vector-store ID when a semantic plan
                    # rebuilds an existing same-level record. Only genuinely new
                    # records derive an ID locally from (account, uri, level).
                    existing_record_id = inserted_data.pop("_upsert_record_id", None)
                    uri = inserted_data.get("uri")
                    if existing_record_id:
                        inserted_data["id"] = str(existing_record_id)
                    elif uri:
                        inserted_data["id"] = vector_record_id(
                            account_id, uri, inserted_data.get("level", 2)
                        )

                    if await self._vikingdb.account_uses_content_field(account_id):
                        inserted_data["content"] = await self._materialize_content(
                            embedding_msg,
                            ctx,
                        )
                    inserted_data.pop("_materialized_content", None)
                    if embedding_msg.action is IndexAction.MERGE:
                        field_patch = embedding_msg.field_patch
                        merge_fields = dict(field_patch.values) if field_patch is not None else {}
                        merge_modes = dict(field_patch.modes) if field_patch is not None else {}
                        # Legacy MERGE producers encoded tag intent in context_data
                        # plus _upsert_options. Normalize them to the explicit patch
                        # protocol before the exact read.
                        if "search_tags" in inserted_data and "search_tags" not in merge_fields:
                            merge_fields["search_tags"] = inserted_data.pop("search_tags")
                            merge_modes["search_tags"] = str(
                                raw_upsert_options.get("search_tag_mode", "replace")
                            )
                        existing_records = await self._vikingdb.get_strict(
                            [inserted_data["id"]], ctx=ctx
                        )
                        base = (
                            dict(existing_records[0])
                            if existing_records
                            else dict(field_patch.seed_fields)
                            if field_patch is not None
                            else {}
                        )
                        if inserted_data.get("item_uuids") and base.get("item_uuids"):
                            # Preserve an already-persisted Item declaration during L0 merges.
                            inserted_data.pop("item_uuids")
                            inserted_data.pop("item_attrs", None)
                        # Fresh content/model outputs win over the stored record;
                        # scalar patches are then interpreted against that latest
                        # exact-get result.
                        inserted_data = FieldPatch(merge_fields, merge_modes).apply(
                            {**base, **inserted_data}
                        )
                        if extracted_memory_type:
                            inserted_data["search_tags"] = merge_search_tags(
                                inserted_data.get("search_tags"),
                                [f"memory_type={extracted_memory_type}"],
                            )
                        if not existing_records:
                            missing_fields = missing_initial_record_fields(inserted_data)
                            if missing_fields:
                                raise RuntimeError(
                                    "merge could not create missing vector record: "
                                    f"record_id={inserted_data.get('id')} "
                                    f"missing_fields={missing_fields}"
                                )
                    upsert_options = normalize_upsert_options(
                        {**raw_upsert_options, "partial_update": False}
                    )
                    # Standalone directory refreshes have no caller-owned write lease.
                    task = get_task_context()
                    if (
                        delivery is not None
                        and task is not None
                        and task.task_type == "semantic_refresh"
                        and inserted_data.get("is_leaf") is False
                        and uri
                        and is_acl_uri(uri)
                    ):
                        result = await run_to_completion(
                            lambda: self._upsert_directory_refresh(
                                inserted_data, ctx, upsert_options
                            )
                        )
                    elif inserted_data.get("context_type") == ContextType.SKILL.value:
                        # Cancelling the waiter cannot stop a threaded DB write.
                        # Keep this task active until that write has settled.
                        result = await run_to_completion(
                            lambda: self._vikingdb.upsert(
                                inserted_data, ctx=ctx, options=upsert_options
                            )
                        )
                    else:
                        result = await self._vikingdb.upsert(
                            inserted_data, ctx=ctx, options=upsert_options
                        )
                    record_id = result
                    if not record_id:
                        raise RuntimeError("Vector database upsert returned no record ID")
                    logger.debug(
                        "Successfully wrote embedding: %s",
                        self._embedding_delivery_log_context(embedding_msg),
                    )
                except CollectionNotFoundError as db_err:
                    # During shutdown, queue workers may finish one dequeued item.
                    if delivery is not None and self._vikingdb.is_closing:
                        logger.debug(
                            "Skip embedding write during shutdown: %s", type(db_err).__name__
                        )
                        self._merge_request_stats(queue_stats_id, processed=1)
                        return ProcessResult.success()
                    error_msg = self._embedding_error_msg(
                        embedding_msg,
                        f"Failed to write to vector database: {db_err}",
                    )
                    self._log_embedding_error(logging.ERROR, error_msg, embedding_msg)

                    self._merge_request_stats(queue_stats_id, error_count=1)
                    execute_status = "error"
                    request_failed_message = error_msg
                    return self._embedding_failed(embedding_msg, error_msg)
                except Exception as db_err:
                    if delivery is not None and self._vikingdb.is_closing:
                        logger.debug(
                            "Skip embedding write during shutdown: %s", type(db_err).__name__
                        )
                        self._merge_request_stats(queue_stats_id, processed=1)
                        return ProcessResult.success()
                    error_msg = self._embedding_error_msg(
                        embedding_msg,
                        f"Failed to write to vector database: {db_err}",
                    )
                    self._log_embedding_error(logging.ERROR, error_msg, embedding_msg)
                    self._merge_request_stats(queue_stats_id, error_count=1)
                    execute_status = "error"
                    request_failed_message = error_msg
                    return self._embedding_failed(embedding_msg, error_msg)

                self._merge_request_stats(queue_stats_id, processed=1)
                from openviking.observability.reporting.facts import (
                    report_initialized_directory_summary,
                )

                report_initialized_directory_summary(embedding_msg, ctx)
                return ProcessResult.success({"vector_written": True})

        except asyncio.CancelledError:
            raise
        except Exception as e:
            error_msg = self._embedding_error_msg(
                embedding_msg,
                f"Error processing embedding message: {e}",
            )
            logger.error(
                "Embedding work failed error_code=EMBEDDING_WORK_FAILED error_type=%s context=%s",
                type(e).__name__,
                self._embedding_delivery_log_context(embedding_msg),
            )

            if embedding_msg is not None:
                self._merge_request_stats(queue_stats_id, error_count=1)
                execute_status = "error"
                request_failed_message = error_msg
            return self._embedding_failed(
                embedding_msg, error_msg, kind=model_error_kind(e), error=e
            )
        finally:
            if embedding_msg is not None and execute_started_at is not None:
                from openviking.metrics.datasources.resource import ResourceIngestionEventDataSource

                if delivery is not None:
                    ResourceIngestionEventDataSource.record_stage(
                        stage="embedding_queue_wait",
                        status=execute_status,
                        duration_seconds=queue_wait_ms / 1000.0,
                        account_id=embedding_msg.context_data.get("account_id"),
                    )
                ResourceIngestionEventDataSource.record_stage(
                    stage="embedding_execute",
                    status=execute_status,
                    duration_seconds=(time.perf_counter() - execute_started_at),
                    account_id=embedding_msg.context_data.get("account_id"),
                )

    async def on_cancelled(self, data: Optional[Dict[str, Any]]) -> ProcessResult:
        """Settle request-scoped waiting when a queued embedding is cancelled."""
        try:
            if data:
                payload = data.get("data", data)
                if isinstance(payload, str):
                    payload = json.loads(payload)
                EmbeddingMsg.from_dict(payload)
        except (KeyError, TypeError, ValueError) as exc:
            return ProcessResult.failed(str(exc))

        return ProcessResult.cancelled()

    async def _reenqueue_embedding_msg(self, msg: EmbeddingMsg) -> None:
        if msg.context_data.get("context_type") == ContextType.SKILL.value:
            await run_to_completion(lambda: self._vikingdb.enqueue_embedding_msg(msg))
        else:
            await self._vikingdb.enqueue_embedding_msg(msg)
