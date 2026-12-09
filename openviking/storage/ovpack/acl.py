# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Optional backup ACL snapshots, independent of embedding snapshots."""

from __future__ import annotations

from typing import Any

from openviking.storage.acl import AclMode, DirectAcl, EffectiveAcl, acl_ancestors, is_acl_uri
from openviking.storage.ovpack.format import join_uri
from openviking.storage.vector_ids import vector_record_id
from openviking_cli.exceptions import InvalidArgumentError


def normalize_acl_mode(value: str | None) -> str:
    if value is None:
        return "preserve"
    if value not in {"preserve", "restore"}:
        raise InvalidArgumentError("acl_mode must be preserve or restore")
    return value


async def snapshot_acl(manifest: dict[str, Any], store, ctx) -> None:
    manager = getattr(store, "acl_manager", None)
    enabled = manager is not None and await manager.is_enabled(ctx.account_id)
    manifest["acl"] = {"version": 1, "enabled": enabled}
    if not enabled:
        return
    entries = [
        entry for entry in manifest["entries"] if is_acl_uri(join_uri("viking://", entry["path"]))
    ]
    for offset in range(0, len(entries), 100):
        batch = entries[offset : offset + 100]
        effective = await manager.resolve_many(
            [join_uri("viking://", entry["path"]) for entry in batch], ctx
        )
        for entry in batch:
            acl = effective[join_uri("viking://", entry["path"])]
            entry["acl"] = {
                "mode": acl.mode.value,
                "entries": [grant.to_dict() for grant in acl.direct.entries],
            }


async def prepare_acl_restore(manifests, store, ctx) -> list[dict[str, Any]]:
    """Validate all parts before mutation and materialize inherited grants afresh."""
    manager = getattr(store, "acl_manager", None)
    if manager is None or not await manager.is_enabled(ctx.account_id):
        raise InvalidArgumentError("ACL restore requires ACL enabled in the target account")
    snapshots = {}
    kinds = {}
    for manifest in manifests:
        metadata = manifest.get("acl")
        if (
            not isinstance(metadata, dict)
            or set(metadata) != {"version", "enabled"}
            or type(metadata["version"]) is not int
            or metadata["version"] != 1
            or metadata["enabled"] is not True
        ):
            raise InvalidArgumentError("Backup has no enabled ACL snapshot to restore")
        for entry in manifest["entries"]:
            uri = join_uri("viking://", entry["path"])
            if not is_acl_uri(uri):
                continue
            raw = entry.get("acl")
            if (
                not isinstance(raw, dict)
                or set(raw) != {"mode", "entries"}
                or not isinstance(raw["mode"], str)
                or raw["mode"] not in {mode.value for mode in AclMode}
                or not isinstance(raw["entries"], list)
                or any(
                    not isinstance(grant, dict) or set(grant) != {"principal", "level"}
                    for grant in raw["entries"]
                )
            ):
                raise InvalidArgumentError("Invalid or missing backup ACL", details={"uri": uri})
            direct = DirectAcl.from_entries(raw["entries"])
            snapshot = (AclMode(raw["mode"]), direct)
            if uri in snapshots and snapshots[uri] != snapshot:
                raise InvalidArgumentError("Conflicting ACL snapshots across backup parts")
            snapshots[uri] = snapshot
            kinds[uri] = entry["kind"]
    await manager.validate_principals(
        (grant.principal for _, direct in snapshots.values() for grant in direct.entries), ctx
    )
    root = "viking://resources"
    root_acl = await manager.resolve(root, ctx)
    if root in snapshots and snapshots[root] != (root_acl.mode, root_acl.direct):
        raise InvalidArgumentError("Backup cannot change the fixed resources root ACL")
    effective = {root: root_acl}
    for uri in sorted(snapshots, key=lambda value: (value.count("/"), value)):
        if uri == root:
            continue
        ancestors = acl_ancestors(uri)
        if any(parent not in snapshots for parent in ancestors[1:-1]):
            raise InvalidArgumentError("Backup ACL snapshot is missing a parent directory")
        parent = effective[ancestors[-2]]
        mode, direct = snapshots[uri]
        effective[uri] = EffectiveAcl.from_permissions(
            direct, parent.permissions, mode=mode, parent_mode=parent.mode
        )
    backend = await store.get_account_backend(ctx.account_id)
    zero = [0.0] * backend.vector_dim
    return [
        {
            "id": vector_record_id(ctx.account_id, uri, 0 if kinds[uri] == "directory" else 2),
            "uri": uri,
            "account_id": ctx.account_id,
            "context_type": "resource",
            "level": 0 if kinds[uri] == "directory" else 2,
            "vector": zero,
            **acl.context_fields(),
        }
        for uri, acl in effective.items()
        if uri in snapshots and uri != root
    ]
