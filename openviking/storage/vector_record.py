# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Canonical vector record finalization and full-text content materialization.

Both ``TextEmbeddingHandler`` (normal ingestion, reindex, OVPack recompute) and
``restore_vector_snapshot_from_zip`` (OVPack dense snapshot restore) write
context records into the vector store. Keeping record ID derivation and
full-text ``content`` materialization here ensures both paths follow the same
schema contract.
"""

from __future__ import annotations

from collections.abc import Awaitable, Callable, Mapping
from typing import Any

from openviking.core.context import ContextType
from openviking.core.namespace import uri_leaf_name
from openviking.storage.vector_ids import vector_record_id
from openviking.storage.viking_vector_index_backend import VIKINGDB_CONTENT_MAX_SIZE
from openviking.utils.embedding_utils import (
    is_text_file_candidate,
    materialize_text_file_content,
)

CONTENT_MATERIALIZED_CONTEXT_TYPES = frozenset(
    {
        ContextType.RESOURCE.value,
        ContextType.SKILL.value,
    }
)

FileContentLoader = Callable[[str, str], Awaitable[str | bytes | None]]


async def materialize_vector_record_content(
    *,
    uri: str | None,
    context_type: str | None,
    is_leaf: bool,
    fallback_text: str,
    preloaded_content: str | None = None,
    load_file_content: FileContentLoader | None = None,
) -> str:
    """Resolve the bounded full-text ``content`` field for a vector record.

    Only leaf ``resource`` and ``skill`` text files materialize full file text;
    directories, memories, and non-text files fall back to ``fallback_text``.
    """
    if isinstance(preloaded_content, str):
        return preloaded_content[:VIKINGDB_CONTENT_MAX_SIZE]
    if (
        is_leaf
        and uri
        and context_type in CONTENT_MATERIALIZED_CONTEXT_TYPES
        and load_file_content is not None
    ):
        file_name = uri_leaf_name(uri)
        if is_text_file_candidate(file_name):
            raw = await load_file_content(uri, file_name)
            if raw is not None:
                materialized = materialize_text_file_content(file_name, raw)
                if materialized is not None:
                    return materialized
    return str(fallback_text or "")[:VIKINGDB_CONTENT_MAX_SIZE]


async def finalize_vector_record(
    record: Mapping[str, Any],
    *,
    account_id: str,
    is_leaf: bool,
    use_content_field: bool,
    fallback_content: str = "",
    record_id: str | None = None,
    load_file_content: FileContentLoader | None = None,
) -> dict[str, Any]:
    """Finalize canonical record ID and optional ``content`` before vector upsert."""
    payload = dict(record)
    preloaded = payload.pop("_materialized_content", None)
    if not isinstance(preloaded, str):
        existing_content = payload.get("content")
        preloaded = existing_content if isinstance(existing_content, str) else None

    uri = payload.get("uri")
    if record_id:
        payload["id"] = str(record_id)
    elif uri:
        payload["id"] = vector_record_id(account_id, uri, payload.get("level", 2))

    if use_content_field:
        payload["content"] = await materialize_vector_record_content(
            uri=uri,
            context_type=payload.get("context_type"),
            is_leaf=is_leaf,
            fallback_text=fallback_content,
            preloaded_content=preloaded,
            load_file_content=load_file_content,
        )
    return payload
