# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Item declarations backed by the collection-owned Catalog engine."""

from __future__ import annotations

import uuid
from typing import Any, Mapping

from openviking.core.namespace_policy import is_system_uri
from openviking.storage.acl import AclAction
from openviking_cli.exceptions import (
    FailedPreconditionError,
    InvalidArgumentError,
    NotInitializedError,
    OpenVikingError,
    UnimplementedError,
)

ITEM_ATTRS_OMITTED = object()


def validate_item_attrs(item_attrs: Any) -> dict[str, str]:
    """Validate the public flat string map without exposing engine sentinels."""
    if not isinstance(item_attrs, dict):
        raise InvalidArgumentError("item_attrs must be a flat string-to-string object")
    normalized: dict[str, str] = {}
    for key, value in item_attrs.items():
        if not isinstance(key, str) or not isinstance(value, str):
            raise InvalidArgumentError("item_attrs must be a flat string-to-string object")
        if not key or "=" in key or "\0" in key or "\0" in value:
            raise InvalidArgumentError(
                "item_attrs keys must be non-empty strings without '=' or NUL"
            )
        normalized[key] = value
    return normalized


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
    return validate_item_attrs(item_attrs)


def encode_item_attrs(item_attrs: Mapping[str, str]) -> list[str]:
    """Convert the OV map into the engine's existing list<string> representation."""
    return [f"{key}={item_attrs[key]}" for key in sorted(item_attrs)]


def decode_item_attrs(item_attrs: Any) -> dict[str, str]:
    """Decode engine values and keep malformed internal placeholders out of OV."""
    decoded: dict[str, str] = {}
    if not isinstance(item_attrs, list):
        return decoded
    for entry in item_attrs:
        if not isinstance(entry, str) or "=" not in entry:
            continue
        key, value = entry.split("=", 1)
        if key:
            decoded[key] = value
    return decoded


async def declare_item(
    fs,
    uri: str,
    ctx,
    *,
    as_item: bool,
    item_attrs: Any = ITEM_ATTRS_OMITTED,
    is_dir: bool,
    existing_only: bool = False,
    new_skill: bool = False,
) -> dict[str, Any] | None:
    """Replay a root declaration, proposing a UUID only when creation is allowed."""
    normalized_attrs = validate_item_declaration(as_item, item_attrs, is_dir=is_dir)
    if not as_item:
        return None

    if is_system_uri(uri):
        raise InvalidArgumentError("Item declarations are not supported for the system namespace")
    await fs._ensure_access(uri, ctx, action=AclAction.WRITE)
    storage = fs._get_vector_store()
    if storage is None:
        raise NotInitializedError("Catalog storage")

    try:
        request: dict[str, Any] = {"op": "declare_item", "uri": uri}
        if not existing_only:
            request["item_uuids"] = [str(uuid.uuid4())]
        if new_skill:
            request["new_skill"] = True
        if normalized_attrs is not None:
            request["item_attrs"] = encode_item_attrs(normalized_attrs)
        result = await storage.catalog_execute(request, ctx=ctx)
        if existing_only and "item_uuid" not in result:
            raise FailedPreconditionError(
                "Existing ordinary resources cannot be promoted to Items; import into a new Item root"
            )
        declaration = {
            "item_uuid": result["item_uuid"],
            "uri": result["uri"],
            "item_attrs": decode_item_attrs(result.get("item_attrs")),
        }
        if result.get("index_with_root"):
            declaration["_item_root"] = {
                "uri": uri,
                "item_uuids": [result["item_uuid"]],
                "item_attrs": result.get("item_attrs") or [],
            }
        return declaration
    except OpenVikingError as exc:
        exc.details = {**exc.details, "uri": uri, "stage": "catalog_declaration"}
        raise
    except Exception as exc:
        raise OpenVikingError(
            f"Catalog declaration failed for {uri}: {exc}",
            code="INTERNAL",
            details={"uri": uri, "stage": "catalog_declaration"},
        ) from exc


async def validate_resource_item_update(
    storage,
    uri: str,
    ctx,
    *,
    as_item: bool,
    is_dir: bool | None = None,
    directory_uris: list[str] | None = None,
) -> None:
    """Check a replacement before committing bytes under its resource lease."""
    execute = getattr(storage, "catalog_execute", None)
    if execute is None:
        if as_item:
            raise UnimplementedError("Item declarations require Catalog support")
        return
    request: dict[str, Any] = {"op": "validate_resource_update", "uri": uri, "as_item": as_item}
    if is_dir is not None:
        request["node_type"] = "dir" if is_dir else "file"
    if directory_uris:
        request["uris"] = directory_uris
    try:
        await execute(request, ctx=ctx)
    except UnimplementedError:
        if as_item:
            raise


async def _catalog_lifecycle(fs, request: dict[str, Any], ctx) -> dict[str, Any]:
    execute = getattr(fs._get_vector_store(), "catalog_execute", None)
    if execute is not None:
        try:
            return await execute(request, ctx=ctx)
        except UnimplementedError:
            pass
    return {}


async def delete_catalog_subtree(fs, uri: str, ctx) -> None:
    if not is_system_uri(uri):
        await _catalog_lifecycle(fs, {"op": "delete_subtree", "uri": uri}, ctx)


async def move_catalog_subtree(fs, from_uri: str, to_uri: str, ctx) -> dict[str, Any] | None:
    if is_system_uri(from_uri) or is_system_uri(to_uri):
        return None
    result = await _catalog_lifecycle(
        fs, {"op": "move_subtree", "from_uri": from_uri, "to_uri": to_uri}, ctx
    )
    if not result.get("moved_nodes"):
        return None
    undo = result.get("undo")
    if not isinstance(undo, dict):
        raise RuntimeError("Catalog move did not return rollback state")
    return undo


async def restore_catalog_move(fs, undo: dict[str, Any], ctx) -> None:
    """Restore both source and pre-existing target metadata after a failed move."""
    storage = fs._get_vector_store()
    execute = getattr(storage, "catalog_execute", None)
    if execute is None:
        raise RuntimeError("Catalog rollback is unavailable")
    await execute({"op": "restore_move", "undo": undo}, ctx=ctx)
