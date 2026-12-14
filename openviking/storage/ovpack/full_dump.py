# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Internal, credential-free logical dump of every registered account.

The directory contains existing account/data OVPack bundles and a final inventory.
No HTTP, CLI or SDK contract is added. This is a maintenance operation: quiesce
writes for a consistent snapshot, and keep the dump immutable during restore.
Deployment configuration, authentication keys, watch control files and derived
relations are outside the portable OVPack contract. MCP connection documents and
account settings can contain secrets; protect the dump like the source storage.
"""

from __future__ import annotations

import asyncio
import json
import os
import shutil
import tempfile
import zipfile
from contextlib import AsyncExitStack
from dataclasses import asdict
from pathlib import Path

from openviking.config.scope import ConfigScope
from openviking.server.identity import RequestContext, Role
from openviking.service.task_tracker_concurrency import run_to_completion
from openviking.storage.ovpack.accounts import AccountRestore, capture_account_snapshot
from openviking.storage.ovpack.acl import validate_acl_snapshots
from openviking.storage.ovpack.domains import read_archive_account
from openviking.storage.ovpack.format import OVPACK_BACKUP_NAME, OVPACK_PART_KIND, sha256_file
from openviking.storage.ovpack.manifest import parse_bundle_manifest, read_manifest
from openviking.storage.ovpack.operations import (
    _local_dir_part_resolver,
    _prepared_bundle_parts,
    backup_ovpack_bundle,
)
from openviking.storage.ovpack.policy import OVPACK_SCOPES
from openviking_cli.exceptions import (
    FailedPreconditionError,
    InvalidArgumentError,
    PermissionDeniedError,
)
from openviking_cli.session.user_id import UserIdentifier

_MANIFEST = "full-dump.json"
_KIND = "openviking.full-dump"


async def _disk(function, *args, **kwargs):
    # In particular, cancellation must not delete an output while its worker is writing it.
    return await run_to_completion(lambda: asyncio.to_thread(function, *args, **kwargs))


def _read_json(path):
    try:
        return json.loads(Path(path).read_bytes())
    except (ValueError, UnicodeError) as exc:
        raise InvalidArgumentError(f"Invalid full dump JSON: {Path(path).name}") from exc


def _write_json(path, value):
    Path(path).write_text(json.dumps(value, ensure_ascii=False, sort_keys=True, indent=2))


def _inventory(root):
    result = {}
    for path in sorted(root.rglob("*")):
        if path.is_file():
            size, digest = sha256_file(str(path))
            result[path.relative_to(root).as_posix()] = {"size": size, "sha256": digest}
    return result


def _bundle_mounts(directory, bundle):
    """Missing mounted node files must not silently disappear from a full dump."""
    records = {}
    for part in bundle["parts"]:
        with zipfile.ZipFile(directory / part["filename"]) as archive:
            manifest = read_manifest(
                archive, bundle["root"]["name"], expected_kinds=(OVPACK_PART_KIND,)
            )
            for entry in manifest["entries"]:
                record = entry.get("live_context_mount")
                if record is not None:
                    records[record["node_uri"]] = record
    return records


def _validate_inventory(root, inventory):
    if not isinstance(inventory, dict):
        raise InvalidArgumentError("Invalid full dump inventory")
    for relative, expected in inventory.items():
        if (
            not isinstance(relative, str)
            or not relative
            or Path(relative).is_absolute()
            or any(part in {".", ".."} for part in relative.split("/"))
            or "\\" in relative
            or not isinstance(expected, dict)
            or set(expected) != {"size", "sha256"}
            or type(expected["size"]) is not int
            or expected["size"] < 0
            or not isinstance(expected["sha256"], str)
        ):
            raise InvalidArgumentError("Invalid full dump inventory entry")
        path = root / relative
        if not path.is_file() or root not in path.resolve().parents:
            raise InvalidArgumentError("Missing or unsafe full dump file")
        size, digest = sha256_file(str(path))
        if expected != {"size": size, "sha256": digest}:
            raise InvalidArgumentError(f"Full dump checksum mismatch: {relative}")


class FullDump:
    """Compose the configured PackService, config provider and shared MCP service.

    Example: ``await FullDump(pack, runtime_config, mcp).backup(path, root_ctx)``.
    Vector snapshots are included by default; explicitly disabling them requests
    a content dump whose semantic index is rebuilt on restore.
    Restore preserves target-only accounts/users/groups and existing API keys.
    It replaces each saved account's content scopes, settings and MCP documents.
    Provider writes are retryable, but are not one cross-provider transaction.
    """

    def __init__(self, pack, runtime_config, mcp):
        self.pack = pack
        self.config = runtime_config
        self.mcp = mcp

    def _require(self, ctx):
        if ctx.role != Role.ROOT:
            raise PermissionDeniedError("Full dump requires ROOT")
        if self.pack._account_manager is None or self.config is None or self.mcp is None:
            raise FailedPreconditionError("Full dump requires account, config and MCP providers")
        self.pack._ensure_initialized()
        if self.pack._mount_store is None:
            raise FailedPreconditionError("Full dump requires the shared live context mount store")
        if self.mcp._mount_store is not self.pack._mount_store:
            raise FailedPreconditionError(
                "Full dump requires MCP and pack to share the mount store"
            )

    @staticmethod
    def _context(account_id):
        return RequestContext(UserIdentifier(account_id, "dump"), Role.ROOT, bypass_acl=True)

    def _validate_settings(self, settings):
        self.config._validate_restore_settings(settings)

    async def _accounts(self):
        accounts, page = {}, 1
        while True:
            batch = await self.pack._account_manager.list_accounts(limit=100, page=page)
            for account in batch:
                account_id = account["account_id"]
                if account_id in accounts or account["status"] != "active":
                    raise FailedPreconditionError(
                        "Account registry changed or contains inactive accounts"
                    )
                accounts[account_id] = account
            if len(batch) < 100:
                return sorted(accounts)
            page += 1

    async def backup(
        self, to: str, ctx: RequestContext, *, include_vectors=True, max_part_size=None
    ):
        """Publish a complete directory only after every account bundle succeeds."""
        self._require(ctx)
        destination = Path(to).absolute()
        if destination.exists():
            raise InvalidArgumentError("Full dump destination already exists")
        await _disk(destination.parent.mkdir, parents=True, exist_ok=True)
        staging = Path(
            await _disk(tempfile.mkdtemp, prefix=f".{destination.name}-", dir=destination.parent)
        )
        try:
            account_ids = await self._accounts()
            records = []
            for account_id in account_ids:
                account_ctx = self._context(account_id)
                snapshot = await capture_account_snapshot(self.pack._account_manager, account_ctx)
                settings = await self.config.get_settings(ConfigScope.account(account_id))
                self._validate_settings(settings)
                async with self.mcp._lock(account_id):
                    mcps = {}
                    for owner in [None, *(user["user_id"] for user in snapshot["users"])]:
                        key = "agent" if owner is None else f"user/{owner}"
                        mcps[key] = await self.mcp._read_document(
                            self.mcp._registry_path(account_id, owner)
                        )
                account_dir = f"accounts/{account_id}"
                await backup_ovpack_bundle(
                    None,
                    account_ctx,
                    backup_type="account",
                    account_snapshot=snapshot,
                    max_part_size=max_part_size or self.pack.default_part_size_bytes,
                    output_dir=str(staging / account_dir / "account"),
                )
                async with self.pack._mount_store.lock(account_ctx):
                    mounts = await self.pack._mount_store.snapshot(account_ctx)
                data_bundle = await self.pack.backup_ovpack_bundle(
                    account_ctx,
                    include_vectors=include_vectors,
                    include_acl=True,
                    include_live_context=True,
                    max_part_size=max_part_size,
                    output_dir=str(staging / account_dir / "data"),
                )
                if {record.node_uri: asdict(record) for record in mounts} != await _disk(
                    _bundle_mounts, staging / account_dir / "data", data_bundle
                ):
                    raise FailedPreconditionError(
                        "Live context bindings changed or node files are missing during full dump"
                    )
                if snapshot != await capture_account_snapshot(
                    self.pack._account_manager, account_ctx
                ):
                    raise FailedPreconditionError("Account identities changed during full dump")
                records.append({"account_id": account_id, "settings": settings, "mcps": mcps})
            if account_ids != await self._accounts():
                raise FailedPreconditionError("Account registry changed during full dump")
            manifest = {
                "kind": _KIND,
                "version": 1,
                "accounts": records,
                "files": await _disk(_inventory, staging),
            }
            await _disk(_write_json, staging / _MANIFEST, manifest)
            await _disk(os.rename, staging, destination)
            return str(destination / _MANIFEST)
        finally:
            if staging.exists():
                await _disk(shutil.rmtree, staging)

    async def restore(self, source: str, ctx: RequestContext):
        """Validate every archive before creating identities or replacing any data."""
        self._require(ctx)
        self.pack._account_manager.require_writable()
        root = Path(source).resolve()
        if root.is_file():
            root = root.parent
        manifest = await _disk(_read_json, root / _MANIFEST)
        if (
            not isinstance(manifest, dict)
            or set(manifest) != {"kind", "version", "accounts", "files"}
            or manifest["kind"] != _KIND
            or type(manifest["version"]) is not int
            or manifest["version"] != 1
            or not isinstance(manifest["accounts"], list)
        ):
            raise InvalidArgumentError("Invalid full dump manifest")
        await _disk(_validate_inventory, root, manifest["files"])
        prepared, seen, required_files = [], set(), set()
        try:
            async with AsyncExitStack() as stack:
                for record in manifest["accounts"]:
                    if not isinstance(record, dict) or set(record) != {
                        "account_id",
                        "settings",
                        "mcps",
                    }:
                        raise InvalidArgumentError("Invalid full dump account")
                    account_id = record["account_id"]
                    try:
                        account_ctx = self._context(account_id)
                    except (ValueError, TypeError) as exc:
                        raise InvalidArgumentError("Invalid full dump account_id") from exc
                    if account_id in seen or not isinstance(record["settings"], dict):
                        raise InvalidArgumentError(
                            "Duplicate account or invalid full dump settings"
                        )
                    seen.add(account_id)
                    self._validate_settings(record["settings"])
                    bundles = {}
                    for domain in ("account", "data"):
                        relative = f"accounts/{account_id}/{domain}/manifest.json"
                        required_files.add(relative)
                        if relative not in manifest["files"]:
                            raise InvalidArgumentError("Full dump bundle is absent from inventory")
                        bundle = parse_bundle_manifest(
                            await _disk(Path(root / relative).read_bytes)
                        )
                        if (
                            bundle.get("type", "data") != domain
                            or bundle["root"]["name"] != OVPACK_BACKUP_NAME
                        ):
                            raise InvalidArgumentError("Unexpected full dump bundle domain")
                        if domain == "data" and bundle.get("scopes") != list(OVPACK_SCOPES):
                            raise InvalidArgumentError(
                                "Full dump data bundle must cover all scopes"
                            )
                        for part in bundle["parts"]:
                            part_path = f"accounts/{account_id}/{domain}/{part['filename']}"
                            required_files.add(part_path)
                            if part_path not in manifest["files"]:
                                raise InvalidArgumentError(
                                    "Full dump part is absent from inventory"
                                )
                        bundles[domain] = await stack.enter_async_context(
                            _prepared_bundle_parts(
                                bundle,
                                "viking://",
                                _local_dir_part_resolver(str((root / relative).parent), bundle),
                            )
                        )
                        if domain == "account":
                            paths, _, archives, _ = bundles[domain]
                            snapshot = await _disk(
                                read_archive_account,
                                [
                                    (paths[index], bundle["root"]["name"], part)
                                    for index, part, _, _ in archives
                                ],
                                expected=bundle.get("account"),
                            )
                    if snapshot["account_id"] != account_id:
                        raise InvalidArgumentError("Full dump account identity mismatch")
                    mcps = record["mcps"]
                    owners = {"agent", *(f"user/{user['user_id']}" for user in snapshot["users"])}
                    if (
                        not isinstance(mcps, dict)
                        or set(mcps) != owners
                        or any(
                            not isinstance(doc, dict) or not isinstance(doc.get("servers"), dict)
                            for doc in mcps.values()
                        )
                    ):
                        raise InvalidArgumentError("Invalid full dump MCP documents")
                    state = await self.pack._account_manager.export_account_state(account_id)
                    replay = AccountRestore(self.pack._account_manager, account_ctx, snapshot)
                    if state is not None:
                        await replay.preflight()
                    elif not any(user["role"] == Role.ADMIN for user in snapshot["users"]):
                        raise InvalidArgumentError(
                            "New full dump account requires an administrator"
                        )
                    data_archives = bundles["data"][2]
                    acl_flags = set()
                    for _, part, _, _ in data_archives:
                        metadata = part.get("acl")
                        if (
                            not isinstance(metadata, dict)
                            or set(metadata) != {"version", "enabled"}
                            or type(metadata["version"]) is not int
                            or metadata["version"] != 1
                            or type(metadata["enabled"]) is not bool
                        ):
                            raise InvalidArgumentError("Invalid full dump ACL metadata")
                        acl_flags.add(metadata["enabled"])
                    if len(acl_flags) != 1 or not acl_flags <= {True, False}:
                        raise InvalidArgumentError("Missing or inconsistent full dump ACL metadata")
                    if acl_flags == {True}:
                        if getattr(self.pack._vector_store, "acl_manager", None) is None:
                            raise FailedPreconditionError(
                                "Full dump ACL restore requires an ACL provider"
                            )
                        snapshots, _, _ = validate_acl_snapshots(
                            [part for _, part, _, _ in data_archives]
                        )
                        principals = {"user:*"}
                        principals.update(f"user:{user['user_id']}" for user in snapshot["users"])
                        principals.update(
                            f"group:{group['group_id']}" for group in snapshot["groups"]
                        )
                        if state is not None:
                            principals.update(f"user:{user}" for user in state["users"])
                            principals.update(f"group:{group}" for group in state["groups"])
                        if any(
                            grant.principal not in principals
                            for _, direct in snapshots.values()
                            for grant in direct.entries
                        ):
                            raise InvalidArgumentError(
                                "Full dump ACL principal does not exist in its account"
                            )
                    prepared.append(
                        (record, account_ctx, snapshot, replay, state is None, acl_flags == {True})
                    )
                if required_files != set(manifest["files"]):
                    raise InvalidArgumentError("Full dump inventory does not match its bundles")
                # All archive and configuration validation has completed before the first write.
                for record, account_ctx, snapshot, replay, create, acl_enabled in prepared:
                    account_id = account_ctx.account_id
                    if create:
                        admin = next(
                            user["user_id"]
                            for user in snapshot["users"]
                            if user["role"] == Role.ADMIN
                        )
                        # Use the provider's credential-free creation primitive.
                        await self.pack._account_manager._store.create_account(account_id, admin)
                    current_users = await replay.restore_identities()
                    await self.config._restore_account_settings(
                        account_id,
                        {
                            **record["settings"],
                            # Preserve the saved effective switch even across cluster defaults.
                            "acl": {"enabled": acl_enabled},
                        },
                    )
                    await self.pack.restore_ovpack_bundle(
                        str(root / f"accounts/{account_id}/data"),
                        account_ctx,
                        on_conflict="overwrite",
                        restore_live_context=True,
                        acl_mode="restore" if acl_enabled else "preserve",
                    )
                    async with self.mcp._lock(account_id):
                        for owner, document in record["mcps"].items():
                            user_id = None if owner == "agent" else owner[len("user/") :]
                            await self.mcp._write_document(
                                self.mcp._registry_path(account_id, user_id), document
                            )
                    await replay.restore_frozen_files(current_users)
        except zipfile.BadZipFile as exc:
            raise InvalidArgumentError("Invalid full dump OVPack ZIP") from exc
        return str(root / _MANIFEST)
