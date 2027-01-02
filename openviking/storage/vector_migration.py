# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Helpers for transferring vector records when content is copied or moved."""

from __future__ import annotations

from collections.abc import Mapping
from typing import Any, Literal

from openviking.core.buckets import parse_bucket_uri
from openviking.core.index_metadata import (
    FILE_INFO_KEY,
    FileInfo,
    build_internal_metadata,
    deserialize_index_metadata,
    merge_index_metadata,
    read_record_metadata,
)
from openviking.core.item_search import item_bucket_root
from openviking.core.namespace import (
    context_type_for_uri,
    owner_fields_for_uri,
    owner_space_for_uri,
)
from openviking.server.identity import RequestContext
from openviking.storage.abstract_overview import (
    rewrite_abstract_overview_for_transfer,
    rewrite_viking_uri_references,
)
from openviking.storage.acl import ACL_CONTEXT_FIELDS
from openviking.storage.vector_ids import vector_record_id
from openviking_cli.utils.uri import VikingURI


def _normalize_uri(uri: str) -> str:
    return VikingURI(uri).uri.rstrip("/")


def _vector_record_id(account_id: str, uri: str, level: Any) -> str:
    return vector_record_id(account_id, uri, level)


def uri_in_transfer_scope(uri: str, scope_uri: str, *, recursive: bool) -> bool:
    """Return whether *uri* belongs to a file or recursive directory transfer."""
    scope_uri = _normalize_uri(scope_uri)
    return (
        uri == scope_uri
        or uri.startswith(scope_uri + "#")
        or (recursive and uri.startswith(scope_uri + "/"))
    )


def rewrite_transfer_uri(uri: str, source_uri: str, target_uri: str) -> str:
    """Rewrite a URI from one transfer scope to another without prefix leakage."""
    source_uri = _normalize_uri(source_uri)
    target_uri = _normalize_uri(target_uri)
    if uri == source_uri:
        return target_uri
    if uri.startswith(source_uri + "/") or uri.startswith(source_uri + "#"):
        return target_uri + uri[len(source_uri) :]
    return uri


def _rewrite_item_bucket_manifest(
    payload: dict[str, Any],
    *,
    mode: Literal["copy", "move"],
    rewritten_uri: str,
    item_uuids: Any,
) -> dict[str, Any]:
    """Keep or strip the Item root's bucket manifest across copy/move."""
    raw_description = payload.get("description")
    if isinstance(raw_description, Mapping):
        if "item_extra_info" not in raw_description:
            return payload
    elif not isinstance(raw_description, str) or "item_extra_info" not in raw_description:
        return payload
    metadata = deserialize_index_metadata(raw_description)
    info = metadata.get("item_extra_info")
    if not isinstance(info, dict) or ("bucket_uris" not in info and "original_uri" not in info):
        return payload
    if mode == "move":
        bucket_uris = info.get("bucket_uris")
        original_uri = info.get("original_uri")
        if isinstance(bucket_uris, list) and bucket_uris:
            candidates = (
                [uid for uid in item_uuids if isinstance(uid, str) and uid]
                if isinstance(item_uuids, list)
                else []
            )
            if not candidates:
                raise ValueError("Item bucket manifest requires an Item UUID")
            for item_uuid in candidates:
                expected_root = item_bucket_root(rewritten_uri, item_uuid)
                if expected_root is None:
                    continue
                valid = True
                for uri in bucket_uris:
                    ref = parse_bucket_uri(uri) if isinstance(uri, str) else None
                    if (
                        ref is None
                        or ref.kind != "items"
                        or ref.bucket_id != item_uuid
                        or ref.bucket_root != expected_root
                    ):
                        valid = False
                        break
                if not valid:
                    continue
                if original_uri is not None:
                    ref = (
                        parse_bucket_uri(original_uri)
                        if isinstance(original_uri, str)
                        else None
                    )
                    if (
                        ref is None
                        or ref.kind != "items"
                        or ref.bucket_id != item_uuid
                        or ref.bucket_root != expected_root
                        or original_uri not in bucket_uris
                    ):
                        continue
                return payload
            if item_bucket_root(rewritten_uri, candidates[0]) is None:
                raise ValueError("Item with bucket files must move to a resource directory")
            if original_uri is not None:
                raise ValueError(
                    "Cannot move an Item with an invalid original bucket reference"
                )
            raise ValueError(
                "Cannot move an Item with bucket files across shared/private or owner scopes"
            )
        elif original_uri is not None:
            raise ValueError("Item original bucket reference requires bucket_uris")
        return payload

    updated_metadata = dict(metadata)
    updated_info = dict(info)
    updated_info.pop("bucket_uris", None)
    updated_info.pop("original_uri", None)
    if updated_info:
        updated_metadata["item_extra_info"] = updated_info
    else:
        updated_metadata.pop("item_extra_info", None)
    result = dict(payload)
    if updated_metadata:
        import json

        result["description"] = json.dumps(
            updated_metadata, ensure_ascii=False, separators=(",", ":")
        )
    else:
        result.pop("description", None)
    return result


def rewrite_vector_record(
    record: dict[str, Any],
    *,
    source_uri: str,
    target_uri: str,
    ctx: RequestContext,
    mode: Literal["copy", "move"],
    timestamp: Any,
) -> dict[str, Any]:
    """Build a target vector record while retaining its existing vector payload."""
    if mode not in {"copy", "move"}:
        raise ValueError(f"Unsupported vector transfer mode: {mode}")
    record_uri = record.get("uri")
    if not isinstance(record_uri, str):
        raise ValueError("Vector record is missing a string URI")

    rewritten_uri = rewrite_transfer_uri(record_uri, source_uri, target_uri)
    payload = {
        key: value
        for key, value in record.items()
        if key != "_score" and key not in ACL_CONTEXT_FIELDS
    }
    owner_fields = owner_fields_for_uri(rewritten_uri)
    payload.update(
        {
            "id": _vector_record_id(ctx.account_id, rewritten_uri, record.get("level", 2)),
            "uri": rewritten_uri,
            "account_id": ctx.account_id,
            "owner_user_id": owner_fields.get("owner_user_id"),
            "owner_space": owner_space_for_uri(rewritten_uri),
            "context_type": context_type_for_uri(rewritten_uri),
        }
    )
    actor_user_id = ctx.user.user_id if ctx and ctx.user else None
    if mode == "copy":
        # Item declarations have unique identities and are omitted when copying content.
        payload.pop("item_uuids", None)
        payload.pop("item_attrs", None)
        payload.update(
            {
                "created_at": timestamp,
                "updated_at": timestamp,
                "active_count": 0,
            }
        )
        if actor_user_id:
            existing_meta = read_record_metadata(payload)
            existing_fi = existing_meta.get(FILE_INFO_KEY)
            existing_size = (
                FileInfo.model_validate(existing_fi).size if isinstance(existing_fi, dict) else None
            )
            existing_meta[FILE_INFO_KEY] = FileInfo(
                size=existing_size, created_by=actor_user_id, updated_by=actor_user_id
            ).model_dump(exclude_none=True)
            payload["metadata"] = existing_meta
    elif actor_user_id:
        payload["metadata"] = merge_index_metadata(
            read_record_metadata(payload),
            build_internal_metadata(updated_by=actor_user_id),
        )
    try:
        level = int(record.get("level", 2))
    except (TypeError, ValueError):
        level = 2
    if level == 0:
        payload = _rewrite_item_bucket_manifest(
            payload,
            mode=mode,
            rewritten_uri=rewritten_uri,
            item_uuids=payload.get("item_uuids"),
        )
    if level in {0, 1}:
        abstract = payload.get("abstract")
        if isinstance(abstract, str):
            payload["abstract"] = rewrite_viking_uri_references(
                abstract,
                source_uri,
                target_uri,
            )
        content = payload.get("content")
        if isinstance(content, (str, bytes)):
            payload["content"] = rewrite_abstract_overview_for_transfer(
                content,
                level=level,
                source_dir_uri=record_uri,
                target_dir_uri=rewritten_uri,
                source_scope_uri=source_uri,
                target_scope_uri=target_uri,
            )
    return payload
