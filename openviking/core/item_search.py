# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Item Search validation, encoding, and root declaration helpers."""

from __future__ import annotations

import json
import uuid
from typing import Any, Mapping, Sequence

from openviking.core.index_metadata import deserialize_index_metadata
from openviking.core.namespace import is_content_root_uri
from openviking.core.uri_validation import matches_content_kind
from openviking.storage.internal_names import is_storage_internal_name
from openviking.utils.path_safety import validate_safe_viking_uri_path
from openviking_cli.exceptions import (
    FailedPreconditionError,
    InvalidArgumentError,
    NotInitializedError,
    OpenVikingError,
)

ITEM_ATTRS_OMITTED = object()
ITEM_ROOT_FIELDS = ("account_id", "uri", "level", "item_uuids", "item_attrs", "description")


def original_bucket_uri(root_uri: str, filename: str) -> str:
    if not matches_content_kind(root_uri, "resource") or is_content_root_uri(
        root_uri, kind="resource"
    ):
        raise ValueError("An original requires a concrete resource root")
    if not filename or "/" in filename or not filename.isprintable():
        raise ValueError("An original requires a single safe filename")
    candidate = f"viking://buckets/{root_uri.removeprefix('viking://').rstrip('/')}/{filename}"
    if validate_safe_viking_uri_path(candidate) != candidate or any(
        p in {"", ".", ".."}
        or is_storage_internal_name(p)
        or (len(p) > 1 and p[0].isalpha() and p[1] == ":")
        for p in candidate.removeprefix("viking://").split("/")
    ):
        raise ValueError("Unsafe original file path")
    return candidate


def bucket_uri_description(uri: str) -> str:
    return json.dumps({"item_extra_info": {"bucket_uri": uri}}, ensure_ascii=False)


def item_bucket_uri(root: Mapping[str, Any], item_id: str) -> str | None:
    """Return the recorded original only for this Item and its matching bucket directory."""
    ids = root.get("item_uuids") or []
    if not ids or ids[0] != item_id:
        return None
    info = deserialize_index_metadata(root.get("description")).get("item_extra_info")
    candidate = info.get("bucket_uri") if isinstance(info, dict) else None
    if not isinstance(candidate, str) or not candidate.isprintable():
        return None
    try:
        expected = original_bucket_uri(root["uri"], candidate.rsplit("/", 1)[-1])
    except ValueError:
        return None
    return candidate if candidate == expected else None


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
    bucket_uri: str | None = None,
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
            previous = item_bucket_uri(existing, existing_ids[0]) if bucket_uri else None
            if previous and previous != bucket_uri:
                raise InvalidArgumentError("Cannot change an existing Item original filename")
            existing_attrs = existing.get("item_attrs") or []
            if normalized_attrs is not None and encode_item_attrs(normalized_attrs) != sorted(
                existing_attrs
            ):
                raise InvalidArgumentError("item_attrs cannot change after an Item is declared")
            return {
                "item_uuid": existing_ids[0],
                "uri": canonical_uri,
                "item_attrs": decode_item_attrs(existing_attrs),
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
