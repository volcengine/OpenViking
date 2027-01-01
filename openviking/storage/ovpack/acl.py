# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Optional backup ACL snapshots, independent of embedding snapshots."""

from __future__ import annotations

from collections import OrderedDict
from typing import Any

from openviking.storage.acl import (
    _RESOURCES_ROOT_ACL,
    AclMode,
    DirectAcl,
    EffectiveAcl,
    acl_ancestors,
    is_acl_uri,
)
from openviking.storage.ovpack.format import join_uri
from openviking.storage.vector_ids import vector_record_id
from openviking_cli.exceptions import InvalidArgumentError


def normalize_acl_mode(value: str | None) -> str:
    if value is None:
        return "preserve"
    if value not in {"preserve", "restore"}:
        raise InvalidArgumentError("acl_mode must be preserve or restore")
    return value


class BackupAclSnapshot:
    """Reuse index reads and keep a bounded directory cache across backup parts."""

    def __init__(self, manager, ctx, enabled: bool, *, cache_limit: int = 4096) -> None:
        if cache_limit < 1:
            raise ValueError("ACL directory cache must have a positive limit")
        self.manager = manager
        self.ctx = ctx
        self.enabled = enabled
        self.cache_limit = cache_limit
        self._directories: OrderedDict[str, EffectiveAcl] = OrderedDict()

    @classmethod
    async def create(cls, store, ctx) -> BackupAclSnapshot:
        manager = getattr(store, "acl_manager", None)
        enabled = manager is not None and await manager.is_enabled(ctx.account_id)
        return cls(manager, ctx, enabled)

    @staticmethod
    def _snapshot(acl: EffectiveAcl) -> dict[str, Any]:
        return {
            "mode": acl.mode.value,
            "entries": [grant.to_dict() for grant in acl.direct.entries],
        }

    def _remember(self, uri: str, acl: EffectiveAcl) -> None:
        self._directories[uri] = acl
        self._directories.move_to_end(uri)
        while len(self._directories) > self.cache_limit:
            self._directories.popitem(last=False)

    async def _directory(self, uri: str) -> EffectiveAcl:
        cached = self._directories.get(uri)
        if cached is not None:
            self._directories.move_to_end(uri)
            return cached
        # Root resolution is fixed and performs no backend query. Only missing
        # or evicted ancestors need the existing batched ACL resolver.
        acl = await self.manager.resolve(uri, self.ctx)
        self._remember(uri, acl)
        return acl

    async def capture(self, entry: dict[str, Any], records: list[dict[str, Any]]) -> None:
        uri = entry["uri"]
        if uri == "viking://resources":
            acl = await self._directory(uri)
        else:
            stored = self.manager._effective_from_records(records)
            parent_uri = acl_ancestors(uri)[-2]
            if stored.enabled:
                acl = stored
                if parent_uri in self._directories:
                    self._directories.move_to_end(parent_uri)
            else:
                parent = await self._directory(parent_uri)
                acl = EffectiveAcl.from_permissions(
                    stored.direct, parent.permissions, mode=stored.mode, parent_mode=parent.mode
                )
            if entry.get("isDir"):
                self._remember(uri, acl)
        entry["acl"] = self._snapshot(acl)

    async def attach(self, manifest: dict[str, Any]) -> None:
        manifest["acl"] = {"version": 1, "enabled": self.enabled}
        if not self.enabled:
            return
        for entry in manifest["entries"]:
            uri = join_uri("viking://", entry["path"])
            if not is_acl_uri(uri) or "acl" in entry:
                continue
            if entry["kind"] != "directory":
                raise RuntimeError(f"Missing backup ACL for {uri}")
            # Multipart archives synthesize parents without reading their index.
            entry["acl"] = self._snapshot(await self._directory(uri))


def validate_acl_snapshots(manifests):
    """Validate the portable ACL graph without requiring target identities to exist."""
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
    root = "viking://resources"
    root_acl = _RESOURCES_ROOT_ACL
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
    return snapshots, kinds, effective


async def prepare_acl_restore(manifests, store, ctx) -> list[dict[str, Any]]:
    """Validate all parts before mutation and materialize inherited grants afresh."""
    manager = getattr(store, "acl_manager", None)
    if manager is None or not await manager.is_enabled(ctx.account_id):
        raise InvalidArgumentError("ACL restore requires ACL enabled in the target account")
    snapshots, kinds, effective = validate_acl_snapshots(manifests)
    await manager.validate_principals(
        (grant.principal for _, direct in snapshots.values() for grant in direct.entries), ctx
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
        # Plain inherited nodes need no authority record: the resolver can derive
        # their ACL from ancestors until semantic indexing materializes it. In
        # particular, hidden files and empty directories may never be indexed.
        if uri in snapshots
        and uri != "viking://resources"
        and (acl.mode == AclMode.RESTRICTED or not acl.direct.empty)
    ]
