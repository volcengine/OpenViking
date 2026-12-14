# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""OVPack dense vector snapshot helpers."""

from __future__ import annotations

import os
import shutil
import struct
import tempfile
import zipfile
from collections.abc import Callable
from contextlib import suppress
from typing import Any

from openviking.core.namespace import (
    content_owner_context_for_uri,
    context_type_for_uri,
    is_session_uri,
    owner_fields_for_uri,
)
from openviking.server.identity import RequestContext
from openviking.server.skill_history import is_skill_history_uri
from openviking.storage.ovpack.format import (
    OVPACK_DENSE_PATH,
    OVPACK_IO_CHUNK_SIZE,
    get_ovpack_zip_path,
    internal_zip_path,
)
from openviking.storage.ovpack.manifest import manifest_dense_info, manifest_entry_target_uri
from openviking.storage.ovpack.validation import iter_index_records, record_dense_ref
from openviking.storage.vector_ids import vector_record_id
from openviking.storage.viking_vector_index_backend import VIKINGDB_CONTENT_MAX_SIZE
from openviking.utils.embedding_utils import materialize_record_content
from openviking.utils.time_utils import get_current_timestamp
from openviking_cli.exceptions import InvalidArgumentError
from openviking_cli.utils.logger import get_logger

logger = get_logger(__name__)

OVPACK_VECTOR_UPSERT_BATCH_SIZE = 10


def _index_meta_is_hybrid(index_meta: Any) -> bool:
    if not isinstance(index_meta, dict):
        return False
    vector_index = index_meta.get("VectorIndex")
    if not isinstance(vector_index, dict):
        return False
    index_type = str(vector_index.get("IndexType") or "").lower()
    return "hybrid" in index_type


async def dense_snapshot_unsupported_reason(
    vector_store,
    vector_config_resolver,
    ctx: RequestContext,
) -> str | None:
    """Return why dense vector snapshots are unsupported in the current runtime."""
    if vector_store is None:
        return None
    if vector_config_resolver is None:
        raise RuntimeError("OVPack requires a vector config resolver")
    settings = await vector_config_resolver.resolve(ctx.account_id)
    if settings.embedding.sparse or settings.embedding.hybrid or settings.vectordb.sparse_weight:
        return "current vector index type is hybrid"
    backend = await vector_store.get_account_backend(ctx.account_id)
    meta = await backend.get_collection_meta()
    if _index_meta_is_hybrid(meta):
        return "current vector index type is hybrid"
    return None


async def ensure_dense_snapshot_supported(
    vector_store,
    vector_config_resolver,
    ctx: RequestContext,
) -> None:
    reason = await dense_snapshot_unsupported_reason(
        vector_store,
        vector_config_resolver,
        ctx,
    )
    if reason:
        raise InvalidArgumentError(
            "ovpack vector snapshots only support pure dense vector indexes",
            details={"reason": reason},
        )


def embedding_snapshot_metadata(dimensions: int | None, embedding_cfg) -> dict[str, Any]:
    metadata: dict[str, Any] = {}
    model_cfg = embedding_cfg.hybrid or embedding_cfg.dense
    if model_cfg:
        metadata = {
            "provider": model_cfg._effective_provider(),
            "model": model_cfg._effective_model(),
            "input": model_cfg.input,
            "query_param": model_cfg.query_param,
            "document_param": model_cfg.document_param,
        }
        if dimensions is None:
            dimensions = model_cfg.get_effective_dimension()

    if dimensions is not None:
        metadata["dimensions"] = dimensions
    return {key: value for key, value in metadata.items() if value is not None}


def attach_dense_embedding_metadata(dense_info: dict[str, Any], embedding_cfg) -> dict[str, Any]:
    """Attach canonical embedding metadata to a finalized dense snapshot manifest entry."""
    return {
        **dense_info,
        "embedding": embedding_snapshot_metadata(dense_info["dimensions"], embedding_cfg),
    }


def current_embedding_metadata(embedding_cfg) -> dict[str, Any]:
    return embedding_snapshot_metadata(None, embedding_cfg)


def _embedding_metadata_compatible(
    package_embedding: Any,
    embedding_cfg,
) -> tuple[bool, str]:
    if not isinstance(package_embedding, dict):
        return False, "missing embedding metadata"

    current_embedding = current_embedding_metadata(embedding_cfg)
    if not current_embedding:
        return False, "current embedding metadata is unavailable"

    fields = ("provider", "model", "input", "query_param", "document_param", "dimensions")
    for field in fields:
        package_value = package_embedding.get(field)
        current_value = current_embedding.get(field)
        if package_value != current_value:
            return False, f"embedding {field} mismatch"
    return True, ""


def _embedding_snapshot_compatible(manifest: dict[str, Any], embedding_cfg) -> tuple[bool, str]:
    dense_info = manifest_dense_info(manifest)
    if dense_info is None:
        return False, "missing dense vector snapshot"
    return _embedding_metadata_compatible(dense_info.get("embedding"), embedding_cfg)


async def choose_vector_restore_action(
    manifest: dict[str, Any],
    *,
    dense_count: int,
    vector_store,
    vector_config_resolver,
    vector_mode: str,
    ctx: RequestContext,
    package_embedding: dict[str, Any] | None = None,
) -> str:
    if vector_mode == "recompute":
        return "recompute"

    if dense_count == 0:
        if vector_mode == "require":
            raise InvalidArgumentError(
                "ovpack package does not contain a dense vector snapshot",
                details={"vector_mode": vector_mode},
            )
        return "recompute"

    if not vector_store:
        if vector_mode == "require":
            raise InvalidArgumentError("Vector restore requires a writable vector store")
        return "recompute"

    unsupported_reason = await dense_snapshot_unsupported_reason(
        vector_store,
        vector_config_resolver,
        ctx,
    )
    if unsupported_reason:
        if vector_mode == "require":
            raise InvalidArgumentError(
                "ovpack dense vector snapshot cannot be restored into a sparse or hybrid index",
                details={"reason": unsupported_reason},
            )
        logger.debug(
            "Recomputing vectors because dense snapshot restore is unsupported: %s",
            type(unsupported_reason).__name__,
        )
        return "recompute"

    settings = await vector_config_resolver.resolve(ctx.account_id)
    if package_embedding is not None:
        compatible, reason = _embedding_metadata_compatible(package_embedding, settings.embedding)
    else:
        compatible, reason = _embedding_snapshot_compatible(manifest, settings.embedding)
    if not compatible:
        if vector_mode == "require":
            raise InvalidArgumentError(
                "ovpack dense vector snapshot is incompatible with current embedding config",
                details={"reason": reason},
            )
        logger.debug(
            "Recomputing vectors because snapshot is incompatible: %s", type(reason).__name__
        )
        return "recompute"

    return "restore"


def _read_snapshot_file_bytes(zf: zipfile.ZipFile, base_name: str, rel_path: str) -> bytes:
    info = zf.getinfo(get_ovpack_zip_path(base_name, rel_path))
    max_bytes = VIKINGDB_CONTENT_MAX_SIZE * 4
    with zf.open(info, "r") as stream:
        raw = stream.read(max_bytes)
    if info.file_size > max_bytes and raw:
        idx = len(raw) - 1
        while idx >= max(0, len(raw) - 4) and (raw[idx] & 0xC0) == 0x80:
            idx -= 1
        if idx >= 0 and raw[idx] >= 0xC0:
            expected = 2 if raw[idx] < 0xE0 else 3 if raw[idx] < 0xF0 else 4
            if len(raw) - idx < expected:
                return raw[:idx]
    return raw


async def _build_vector_snapshot_payload(
    target_uri: str,
    record: dict[str, Any],
    dense_vector: list[float],
    ctx: RequestContext,
    *,
    is_leaf: bool = False,
    use_content_field: bool = False,
    read_raw: Callable[[], bytes] | None = None,
    source_root_uri: str | None = None,
    target_root_uri: str | None = None,
) -> dict[str, Any]:
    level = int(record.get("level", 2))
    scalars = dict(record.get("scalars") or {})
    if source_root_uri and target_root_uri and "description" in scalars:
        from openviking.storage.vector_migration import rewrite_skill_description

        scalars["description"] = rewrite_skill_description(
            scalars["description"], source_root_uri, target_root_uri, target_uri
        )
    owner_fields = owner_fields_for_uri(target_uri)
    canonical_uri = owner_fields["uri"]
    timestamp = get_current_timestamp()
    payload = {
        **scalars,
        "id": vector_record_id(ctx.account_id, canonical_uri, level),
        "uri": canonical_uri,
        "context_type": context_type_for_uri(canonical_uri),
        "level": level,
        "created_at": timestamp,
        "updated_at": timestamp,
        "active_count": 0,
        "account_id": ctx.account_id,
        "owner_user_id": owner_fields.get("owner_user_id"),
        "vector": dense_vector,
    }
    if not payload.get("abstract"):
        payload["abstract"] = str(record.get("text") or "")
    if use_content_field:
        payload["content"] = await materialize_record_content(
            uri=canonical_uri,
            context_type=payload["context_type"],
            is_leaf=is_leaf,
            fallback=str(record.get("text") or payload["abstract"]),
            preloaded=payload.get("content"),
            read_raw=read_raw,
        )
    return payload


async def restore_vector_snapshot_from_zip(
    zf: zipfile.ZipFile,
    base_name: str,
    vector_store,
    root_uri: str,
    manifest: dict[str, Any],
    manifest_entries: dict[str, dict[str, Any]],
    ctx: RequestContext,
) -> None:
    """Stream dense vectors from an OVPack ZIP into the vector store in batches."""
    if manifest_dense_info(manifest) is None:
        return

    dense_zip_path = internal_zip_path(base_name, OVPACK_DENSE_PATH)
    fd, dense_temp_path = tempfile.mkstemp(prefix="ovpack_dense_", suffix=".f32")
    os.close(fd)
    uses_content_by_account: dict[str, bool] = {}
    batch: list[dict[str, Any]] = []
    try:
        with zf.open(dense_zip_path, "r") as src, open(dense_temp_path, "wb") as dst:
            shutil.copyfileobj(src, dst, length=OVPACK_IO_CHUNK_SIZE)

        with open(dense_temp_path, "rb") as dense_fp:
            for record in iter_index_records(zf, base_name, manifest_entries):
                dense = record_dense_ref(record)
                if dense is None:
                    continue
                rel_path = record.get("path")
                if not isinstance(rel_path, str):
                    continue
                manifest_entry = manifest_entries.get(rel_path)
                if manifest_entry is None:
                    continue
                target_uri = manifest_entry_target_uri(root_uri, rel_path, manifest_entry)
                if (
                    target_uri == "viking://user"
                    or is_session_uri(target_uri)
                    or is_skill_history_uri(target_uri)
                ):
                    continue
                dimensions = dense["dimensions"]
                dense_fp.seek(dense["offset"] * 4)
                raw = dense_fp.read(dimensions * 4)
                dense_vector = [float(value) for value in struct.unpack(f"<{dimensions}f", raw)]
                owner_ctx = content_owner_context_for_uri(target_uri, ctx)
                use_content_field = uses_content_by_account.get(owner_ctx.account_id)
                if use_content_field is None:
                    use_content_field = await vector_store.account_uses_content_field(
                        owner_ctx.account_id
                    )
                    uses_content_by_account[owner_ctx.account_id] = use_content_field
                batch.append(
                    await _build_vector_snapshot_payload(
                        target_uri,
                        record,
                        dense_vector,
                        owner_ctx,
                        is_leaf=int(record.get("level", 2)) == 2
                        and manifest_entry.get("kind") == "file",
                        use_content_field=use_content_field,
                        read_raw=lambda _p=rel_path: _read_snapshot_file_bytes(zf, base_name, _p),
                        source_root_uri=manifest.get("root", {}).get("uri"),
                        target_root_uri=root_uri,
                    )
                )
                if len(batch) >= OVPACK_VECTOR_UPSERT_BATCH_SIZE:
                    await vector_store.upsert_many(batch, ctx=ctx)
                    batch = []
            if batch:
                await vector_store.upsert_many(batch, ctx=ctx)
    finally:
        with suppress(FileNotFoundError):
            os.unlink(dense_temp_path)
