# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Item Search validation, encoding, and root declaration helpers."""

from __future__ import annotations

import json
import uuid
from typing import Any, Mapping, Sequence

from openviking.core.buckets import (
    bucket_file_uri,
    bucket_root_uri,
    is_safe_bucket_component,
    is_valid_bucket_file_uri,
    parse_bucket_uri,
)
from openviking.core.index_metadata import deserialize_index_metadata
from openviking.core.namespace import (
    NamespaceShapeError,
    classify_uri,
    resolve_uri,
)
from openviking_cli.exceptions import (
    FailedPreconditionError,
    InvalidArgumentError,
    NotInitializedError,
    OpenVikingError,
)

ITEM_ATTRS_OMITTED = object()
ITEM_ROOT_FIELDS = ("account_id", "uri", "level", "item_uuids", "item_attrs", "description")


def item_bucket_root(root_uri: str, item_uuid: str) -> str | None:
    """Return the UUID bucket root for a concrete resource Item root, else None."""
    if not isinstance(item_uuid, str) or item_uuid != item_uuid.strip():
        return None
    try:
        resolved = resolve_uri(root_uri)
        classification = classify_uri(root_uri)
        parts = classification.parts
        if resolved.scope == "resources" and len(parts) >= 2:
            return bucket_root_uri("items", bucket_id=item_uuid)
        if (
            resolved.scope == "user"
            and resolved.owner_user_id
            and classification.context_type == "resource"
            and classification.content_index is not None
            and len(parts) >= classification.content_index + 2
        ):
            return bucket_root_uri(
                "items", owner_user_id=resolved.owner_user_id, bucket_id=item_uuid
            )
    except (ValueError, NamespaceShapeError):
        return None
    return None


def item_bucket_file_uri(root_uri: str, item_uuid: str, relative_path: str) -> str:
    """Build a safe exact file URI inside the Item's UUID bucket."""
    bucket_root = item_bucket_root(root_uri, item_uuid)
    if bucket_root is None:
        raise ValueError("Item bucket storage requires a concrete resource root")
    return bucket_file_uri(bucket_root, relative_path)


def original_bucket_uri(root_uri: str, item_uuid: str, filename: str) -> str:
    """Return the initial exact file URI for one single-file original."""
    if not is_safe_bucket_component(filename):
        raise ValueError("An original requires a single safe filename")
    return item_bucket_file_uri(root_uri, item_uuid, filename)


def bucket_uris_description(bucket_uris: Sequence[str], *, original_uri: str | None = None) -> str:
    info: dict[str, Any] = {"bucket_uris": list(bucket_uris)}
    if isinstance(original_uri, str) and original_uri:
        info["original_uri"] = original_uri
    return json.dumps(
        {"item_extra_info": info},
        ensure_ascii=False,
        separators=(",", ":"),
    )


def _validated_bucket_file_uri(uri: Any, *, item_id: str, bucket_root: str) -> str | None:
    if not isinstance(uri, str):
        return None
    ref = parse_bucket_uri(uri)
    if (
        ref is None
        or ref.kind != "items"
        or ref.bucket_id != item_id
        or ref.bucket_root != bucket_root
    ):
        return None
    return uri if is_valid_bucket_file_uri(uri) else None


def _root_manifest_item_ids(root: Mapping[str, Any]) -> list[str]:
    ids = root.get("item_uuids")
    if not isinstance(ids, list):
        return []
    return [item_id for item_id in ids if isinstance(item_id, str) and item_id]


def _root_bucket_manifest(
    root: Mapping[str, Any], item_id: str
) -> tuple[str, dict[str, Any]] | None:
    ids = _root_manifest_item_ids(root)
    if item_id not in ids:
        return None
    root_uri = root.get("uri")
    if not isinstance(root_uri, str):
        return None
    bucket_root = item_bucket_root(root_uri, item_id)
    if bucket_root is None:
        return None
    info = deserialize_index_metadata(root.get("description")).get("item_extra_info")
    if not isinstance(info, dict):
        return None
    return bucket_root, info


def _validated_bucket_uris(info: Mapping[str, Any], *, item_id: str, bucket_root: str) -> list[str]:
    raw = info.get("bucket_uris")
    if not isinstance(raw, list):
        return []
    result: list[str] = []
    seen: set[str] = set()
    for uri in raw:
        validated = _validated_bucket_file_uri(uri, item_id=item_id, bucket_root=bucket_root)
        if validated is not None and validated not in seen:
            seen.add(validated)
            result.append(validated)
    return result


def item_bucket_manifest_from_root(
    root: Mapping[str, Any], item_id: str
) -> tuple[str, list[str], Any] | None:
    """Return ``(bucket_root, validated_uris, raw_original_uri)`` with one parse."""
    manifest = _root_bucket_manifest(root, item_id)
    if manifest is None:
        return None
    bucket_root, info = manifest
    return (
        bucket_root,
        _validated_bucket_uris(info, item_id=item_id, bucket_root=bucket_root),
        info.get("original_uri"),
    )


def item_bucket_manifest_for_root(
    root: Mapping[str, Any],
) -> tuple[str, str, list[str], Any] | None:
    """Return ``(item_id, bucket_root, validated_uris, raw_original_uri)`` for any root UUID.

    ``item_uuids`` is inherited in union mode, so the own UUID of a nested Item
    root may not be the first element.  Select the candidate whose manifest
    actually validates against the bucket paths.
    """
    ids = _root_manifest_item_ids(root)
    root_uri = root.get("uri")
    if not ids or not isinstance(root_uri, str):
        return None
    info = deserialize_index_metadata(root.get("description")).get("item_extra_info")
    if not isinstance(info, dict):
        return None
    fallback: tuple[str, str, list[str], Any] | None = None
    for item_id in ids:
        bucket_root = item_bucket_root(root_uri, item_id)
        if bucket_root is None:
            continue
        uris = _validated_bucket_uris(info, item_id=item_id, bucket_root=bucket_root)
        raw_original_uri = info.get("original_uri")
        if fallback is None:
            fallback = (item_id, bucket_root, uris, raw_original_uri)
        if uris or _validated_bucket_file_uri(
            raw_original_uri, item_id=item_id, bucket_root=bucket_root
        ) is not None:
            return item_id, bucket_root, uris, raw_original_uri
    return fallback


def primary_item_id_from_root(root: Mapping[str, Any]) -> str | None:
    """Return the root's own Item UUID, using its bucket manifest when present."""
    manifest = item_bucket_manifest_for_root(root)
    if manifest is not None:
        return manifest[0]
    ids = _root_manifest_item_ids(root)
    return ids[0] if ids else None


def bucket_uris_for_root(root: Mapping[str, Any]) -> list[str]:
    """Return validated bucket files registered on any UUID owned by this root."""
    manifest = item_bucket_manifest_for_root(root)
    return manifest[2] if manifest is not None else []


def bucket_uris_from_root(root: Mapping[str, Any], item_id: str) -> list[str]:
    """Return validated, ordered, deduplicated bucket file URIs registered on this root."""
    manifest = item_bucket_manifest_from_root(root, item_id)
    if manifest is None:
        return []
    return manifest[1]


def original_bucket_uri_from_root(root: Mapping[str, Any], item_id: str) -> str | None:
    """Return the validated original-file bucket URI registered on this root."""
    manifest = item_bucket_manifest_from_root(root, item_id)
    if manifest is None:
        return None
    bucket_root, bucket_uris, raw_original_uri = manifest
    validated = _validated_bucket_file_uri(
        raw_original_uri, item_id=item_id, bucket_root=bucket_root
    )
    if validated is None or validated not in bucket_uris:
        return None
    return validated


def item_extra_info_from_root(root: Mapping[str, Any], item_id: str) -> dict[str, Any] | None:
    bucket_uris = bucket_uris_from_root(root, item_id)
    return {"bucket_uris": bucket_uris} if bucket_uris else None


def validate_item_declaration(
    as_item: bool, item_attrs: Any = ITEM_ATTRS_OMITTED, *, is_dir: bool | None = None
) -> dict[str, str] | None:
    if type(as_item) is not bool:
        raise InvalidArgumentError("as_item must be a boolean")
    if as_item and is_dir is False:
        raise InvalidArgumentError("Item declarations require a directory root")
    if item_attrs is ITEM_ATTRS_OMITTED:
        return None
    if not as_item:
        raise InvalidArgumentError("item_attrs may only be provided when as_item=true")
    if not isinstance(item_attrs, dict) or any(
        not isinstance(k, str) or not isinstance(v, str) for k, v in item_attrs.items()
    ):
        raise InvalidArgumentError("item_attrs must be a flat string-to-string object")
    if any(not k or "=" in k or "\0" in k or "\0" in v for k, v in item_attrs.items()):
        raise InvalidArgumentError("item_attrs keys must be non-empty strings without '=' or NUL")
    return item_attrs


def validate_item_search_options(
    *,
    query: str = "",
    image_url: str | list[str] | None = None,
    mode: str = "list",
    read_content: bool = False,
    include_provenance: bool = False,
    events_time_decay_protection: str | None = None,
    extra_fields: Sequence[str] | None = None,
) -> None:
    if not query.strip() and not image_url:
        raise ValueError("Item Search requires a query or image_url")
    if mode != "list":
        raise ValueError("search_as_item requires mode='list'")
    if read_content:
        raise ValueError("read_content is not supported with search_as_item")
    if include_provenance:
        raise ValueError("include_provenance is not supported with search_as_item")
    if events_time_decay_protection is not None:
        raise ValueError("Item Search does not support event time decay")
    if extra_fields:
        raise ValueError("extra_fields is not supported with search_as_item")


def encode_item_attrs(item_attrs: Mapping[str, str]) -> list[str]:
    return [f"{k}={item_attrs[k]}" for k in sorted(item_attrs)]


def decode_item_attrs(item_attrs: Any) -> dict[str, str]:
    if not isinstance(item_attrs, list):
        return {}
    decoded: dict[str, str] = {}
    for entry in item_attrs:
        if isinstance(entry, str) and "=" in entry:
            key, value = entry.split("=", 1)
            if key:
                decoded[key] = value
    return decoded


async def declare_item(
    fs: Any,
    uri: str,
    ctx: Any,
    *,
    item_attrs: Any = ITEM_ATTRS_OMITTED,
    is_dir: bool = True,
    existing_only: bool = False,
) -> tuple[dict[str, Any], dict[str, Any] | None]:
    """Return ``(public_declaration, pending_root_for_indexing)``."""
    from openviking.core.namespace_policy import is_system_uri
    from openviking.storage.acl import AclAction

    normalized_attrs = validate_item_declaration(True, item_attrs, is_dir=is_dir)
    if is_system_uri(uri):
        raise InvalidArgumentError("Item declarations are not supported for the system namespace")
    if existing_only:
        await fs._ensure_access(uri, ctx, action=AclAction.WRITE)
    storage = fs._get_vector_store()
    if storage is None:
        raise NotInitializedError("Item storage")

    canonical_uri = uri.rstrip("/") or "viking://"
    try:
        existing = (await storage.get_item_roots(ctx, [canonical_uri])).get(canonical_uri) or {}
        existing_ids = existing.get("item_uuids") or []
        if existing_ids:
            existing_attrs = existing.get("item_attrs") or []
            if normalized_attrs is not None and encode_item_attrs(normalized_attrs) != sorted(
                existing_attrs
            ):
                raise InvalidArgumentError("item_attrs cannot change after an Item is declared")
            item_uuid = primary_item_id_from_root(existing) or existing_ids[0]
            return {
                "item_uuid": item_uuid,
                "uri": canonical_uri,
                "item_attrs": decode_item_attrs(existing_attrs),
                "bucket_uris": bucket_uris_from_root(existing, item_uuid),
                "original_uri": original_bucket_uri_from_root(existing, item_uuid),
            }, None

        if existing_only:
            raise FailedPreconditionError(
                "Existing ordinary resources cannot be promoted to Items; import into a new Item root"
            )

        item_uuid = str(uuid.uuid4())
        encoded_attrs = encode_item_attrs(normalized_attrs or {})
        return (
            {
                "item_uuid": item_uuid,
                "uri": canonical_uri,
                "item_attrs": dict(normalized_attrs or {}),
                "bucket_uris": [],
                "original_uri": None,
            },
            {
                "uri": canonical_uri,
                "item_uuids": [item_uuid],
                "item_attrs": encoded_attrs,
            },
        )
    except OpenVikingError as exc:
        exc.details = {**exc.details, "uri": uri, "stage": "item_declaration"}
        raise
    except Exception as exc:
        raise OpenVikingError(
            f"Item declaration failed for {uri}: {exc}",
            code="INTERNAL",
            details={"uri": uri, "stage": "item_declaration"},
        ) from exc


async def validate_resource_item_update(
    storage: Any, uri: str, ctx: Any, *, directory_uris: Sequence[str]
) -> None:
    if not directory_uris:
        return
    roots = await storage.get_item_roots(ctx, directory_uris)
    target = uri.rstrip("/")
    if any(p.rstrip("/") != target and row.get("item_uuids") for p, row in roots.items()):
        raise InvalidArgumentError(
            "Cannot replace a resource root containing independent child Items"
        )
