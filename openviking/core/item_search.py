# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Item Search validation, encoding, and root declaration helpers."""

from __future__ import annotations

import json
import uuid
from dataclasses import dataclass
from typing import Any, Literal, Mapping, Sequence

from openviking.core.identifiers import validate_user_id
from openviking.core.index_metadata import deserialize_index_metadata
from openviking.core.namespace import (
    NamespaceShapeError,
    resolve_uri,
    uri_parts,
)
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


@dataclass(frozen=True)
class ItemBucketUri:
    """Parsed exact file URI under an Item's UUID bucket."""

    kind: Literal["shared", "private"]
    item_uuid: str
    owner_user_id: str | None
    relative_path: str
    bucket_root: str


def _is_safe_bucket_component(part: str) -> bool:
    return (
        bool(part)
        and part not in {".", ".."}
        and part.isprintable()
        and "/" not in part
        and "\\" not in part
        and "\0" not in part
        and not is_storage_internal_name(part)
        and not (len(part) > 1 and part[0].isalpha() and part[1] == ":")
    )


def _validate_item_uuid(item_uuid: Any) -> str:
    if (
        not isinstance(item_uuid, str)
        or not item_uuid.strip()
        or item_uuid != item_uuid.strip()
        or not _is_safe_bucket_component(item_uuid)
    ):
        raise ValueError("Item UUID is not a safe path component")
    return item_uuid


def item_bucket_root(root_uri: str, item_uuid: str) -> str | None:
    """Return the UUID bucket root for a concrete resource Item root, else None."""
    try:
        item_uuid = _validate_item_uuid(item_uuid)
        resolved = resolve_uri(root_uri)
        parts = uri_parts(root_uri)
    except (ValueError, NamespaceShapeError):
        return None
    if resolved.scope == "resources" and len(parts) >= 2:
        return f"viking://buckets/items/{item_uuid}"
    if resolved.scope == "user" and resolved.owner_user_id:
        if len(parts) >= 4 and parts[2] == "resources":
            return f"viking://buckets/user/{resolved.owner_user_id}/items/{item_uuid}"
        if len(parts) >= 6 and parts[2] == "peers" and parts[4] == "resources":
            return f"viking://buckets/user/{resolved.owner_user_id}/items/{item_uuid}"
    return None


def item_bucket_file_uri(root_uri: str, item_uuid: str, relative_path: str) -> str:
    """Build a safe exact file URI inside the Item's UUID bucket."""
    bucket_root = item_bucket_root(root_uri, item_uuid)
    if bucket_root is None:
        raise ValueError("Item bucket storage requires a concrete resource root")
    if not isinstance(relative_path, str) or not relative_path:
        raise ValueError("Item bucket file path must not be empty")
    components = relative_path.split("/")
    if not all(_is_safe_bucket_component(part) for part in components):
        raise ValueError("Unsafe Item bucket file path")
    candidate = f"{bucket_root}/{relative_path}"
    if validate_safe_viking_uri_path(candidate) != candidate:
        raise ValueError("Unsafe Item bucket file path")
    return candidate


def original_bucket_uri(root_uri: str, item_uuid: str, filename: str) -> str:
    """Return the initial exact file URI for one single-file original."""
    if not isinstance(filename, str) or "/" in filename or "\\" in filename:
        raise ValueError("An original requires a single safe filename")
    return item_bucket_file_uri(root_uri, item_uuid, filename)


def parse_item_bucket_uri(uri: str) -> ItemBucketUri | None:
    """Parse an exact file URI under either UUID Item bucket namespace."""
    if not isinstance(uri, str) or "?" in uri:
        return None
    try:
        parts = uri_parts(uri)
    except ValueError:
        return None
    if len(parts) >= 4 and parts[:2] == ["buckets", "items"]:
        item_uuid = parts[2]
        relative = parts[3:]
        if not _is_safe_bucket_component(item_uuid) or not all(
            _is_safe_bucket_component(part) for part in relative
        ):
            return None
        return ItemBucketUri(
            kind="shared",
            item_uuid=item_uuid,
            owner_user_id=None,
            relative_path="/".join(relative),
            bucket_root=f"viking://buckets/items/{item_uuid}",
        )
    if len(parts) >= 6 and parts[:2] == ["buckets", "user"] and parts[3] == "items":
        owner_user_id = parts[2]
        item_uuid = parts[4]
        relative = parts[5:]
        if (
            validate_user_id(owner_user_id)
            or not _is_safe_bucket_component(item_uuid)
            or not all(_is_safe_bucket_component(part) for part in relative)
        ):
            return None
        return ItemBucketUri(
            kind="private",
            item_uuid=item_uuid,
            owner_user_id=owner_user_id,
            relative_path="/".join(relative),
            bucket_root=f"viking://buckets/user/{owner_user_id}/items/{item_uuid}",
        )
    return None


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
    if not isinstance(uri, str) or not uri.isprintable():
        return None
    ref = parse_item_bucket_uri(uri)
    if (
        ref is None
        or (ref.kind == "private" and ref.owner_user_id is None)
        or ref.item_uuid != item_id
        or ref.bucket_root != bucket_root
    ):
        return None
    try:
        if validate_safe_viking_uri_path(uri) != uri:
            return None
    except ValueError:
        return None
    return uri


def bucket_uris_from_root(root: Mapping[str, Any], item_id: str) -> list[str]:
    """Return validated, ordered, deduplicated bucket file URIs registered on this root."""
    ids = root.get("item_uuids") or []
    if not isinstance(ids, list) or not ids or ids[0] != item_id:
        return []
    root_uri = root.get("uri")
    if not isinstance(root_uri, str):
        return []
    bucket_root = item_bucket_root(root_uri, item_id)
    if bucket_root is None:
        return []
    info = deserialize_index_metadata(root.get("description")).get("item_extra_info")
    raw = info.get("bucket_uris") if isinstance(info, dict) else None
    if not isinstance(raw, list):
        return []
    result: list[str] = []
    for uri in raw:
        validated = _validated_bucket_file_uri(uri, item_id=item_id, bucket_root=bucket_root)
        if validated is not None and validated not in result:
            result.append(validated)
    return result


def original_bucket_uri_from_root(root: Mapping[str, Any], item_id: str) -> str | None:
    """Return the validated original-file bucket URI registered on this root."""
    ids = root.get("item_uuids") or []
    if not isinstance(ids, list) or not ids or ids[0] != item_id:
        return None
    root_uri = root.get("uri")
    if not isinstance(root_uri, str):
        return None
    bucket_root = item_bucket_root(root_uri, item_id)
    if bucket_root is None:
        return None
    info = deserialize_index_metadata(root.get("description")).get("item_extra_info")
    raw = info.get("original_uri") if isinstance(info, dict) else None
    validated = _validated_bucket_file_uri(raw, item_id=item_id, bucket_root=bucket_root)
    if validated is None or validated not in bucket_uris_from_root(root, item_id):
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
            return {
                "item_uuid": existing_ids[0],
                "uri": canonical_uri,
                "item_attrs": decode_item_attrs(existing_attrs),
                "bucket_uris": bucket_uris_from_root(existing, existing_ids[0]),
                "original_uri": original_bucket_uri_from_root(existing, existing_ids[0]),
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
