# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Item declaration and directory lifecycle operations."""

from __future__ import annotations

import uuid
from typing import Any, Mapping

from openviking.core.context import ContextLevel
from openviking.core.namespace_policy import is_system_uri
from openviking.storage.acl import AclAction
from openviking_cli.exceptions import (
    FailedPreconditionError,
    InvalidArgumentError,
    NotInitializedError,
    OpenVikingError,
)

ITEM_ATTRS_OMITTED = object()


def validate_item_attrs(item_attrs: Any) -> dict[str, str]:
    """Validate the public flat string map without exposing engine sentinels."""
    if not isinstance(item_attrs, dict):
        raise InvalidArgumentError("item_attrs must be a flat string-to-string object")
    for key, value in item_attrs.items():
        if not isinstance(key, str) or not isinstance(value, str):
            raise InvalidArgumentError("item_attrs must be a flat string-to-string object")
        if not key or "=" in key or "\0" in key or "\0" in value:
            raise InvalidArgumentError(
                "item_attrs keys must be non-empty strings without '=' or NUL"
            )
    return item_attrs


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
    item_attrs: Any = ITEM_ATTRS_OMITTED,
    is_dir: bool = True,
    existing_only: bool = False,
    new_skill: bool = False,
) -> dict[str, Any]:
    """Replay a root declaration, proposing a UUID only when creation is allowed."""
    normalized_attrs = validate_item_declaration(True, item_attrs, is_dir=is_dir)

    if is_system_uri(uri):
        raise InvalidArgumentError("Item declarations are not supported for the system namespace")
    # Fresh mkdir and resource roots already went through VikingFS.mkdir.
    if existing_only or new_skill:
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


async def rollback_item_creation(fs, uri: str, ctx, *, lease_ref) -> None:
    """Retire a local declaration before undoing its newly created directory."""
    await maintain_local_items(
        fs._get_vector_store(), {"op": "delete_subtree", "uri": uri, "failed_create": True}, ctx
    )
    await fs.remove_files(uri, ctx=ctx, lease_ref=lease_ref)


async def validate_resource_item_update(
    storage, uri: str, ctx, *, directory_uris: list[str], as_item: bool, is_dir: bool
) -> None:
    """Check a replacement before committing bytes under its resource lease."""
    request = {
        "op": "validate_resource_update",
        "uri": uri,
        "uris": directory_uris,
        "as_item": as_item,
        "node_type": "dir" if is_dir else "file",
    }
    if as_item:
        await storage.catalog_execute(request, ctx=ctx)
    else:
        await maintain_local_items(storage, request, ctx)


async def maintain_local_items(storage, request: dict[str, Any], ctx) -> dict[str, Any]:
    """Maintain declarations for backends that store them separately from vectors."""
    maintain = getattr(storage, "maintain_item_catalog", None)
    return await maintain(request, ctx=ctx) if maintain else {}


def restored_item_for_uri(uri: str, roots: dict[str, str]) -> tuple[str, str] | None:
    """Return the nearest explicit root restored by this package."""
    while roots and uri.startswith("viking://"):
        if uri in roots:
            return uri, roots[uri]
        uri = uri.rpartition("/")[0]
    return None


async def item_target_exists(agfs, path: str, *, is_dir: bool) -> bool:
    from openviking.server.error_mapping import is_not_found_error

    try:
        current = await agfs.stat(path, bypass_cache=True)
    except Exception as exc:
        if is_not_found_error(exc):
            return False
        raise
    return bool(current.get("isDir")) == is_dir


async def upsert_restored_item_member(
    fs, storage, ctx, record, expected_item, **kwargs
) -> str | None:
    """Fence a replay against removal/move of the member or its declared ancestor."""
    from openviking.service.task_tracker_concurrency import run_to_completion
    from openviking.storage.pathlock_transfer import PathLockGuard

    root, expected_uuid = expected_item
    agfs = fs._async_agfs
    path = fs._uri_to_path(record["uri"], ctx)

    is_dir = record["level"] != ContextLevel.DETAIL
    # Filesystem-backed lock metadata needs a parent. A late delivery for an
    # already removed subtree must not recreate it just to take the lease.
    if not await item_target_exists(agfs, path, is_dir=is_dir):
        return None
    guard = PathLockGuard(agfs)
    try:
        # L0 and L1 replay can update the same directory concurrently.
        await guard.acquire(lambda: agfs.pathlock_acquire_exact(path, timeout_secs=10.0))
        declaration = await maintain_local_items(storage, {"op": "declare_item", "uri": root}, ctx)
        if declaration.get("item_uuid") != expected_uuid or not await item_target_exists(
            agfs, path, is_dir=is_dir
        ):
            return None
        record_id = await run_to_completion(lambda: storage.upsert(record, ctx=ctx, **kwargs))
        if not record_id:
            raise RuntimeError("Vector database upsert returned no record ID")
        return record_id
    finally:
        await guard.close()
