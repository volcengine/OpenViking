# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Account ownership and lifecycle of private directory transfer backups."""

from __future__ import annotations

import json
from base64 import b32encode
from dataclasses import dataclass
from hashlib import sha256
from typing import TYPE_CHECKING, Any
from uuid import uuid4

from openviking.pyagfs.async_client import fs_ctx_from_agfs_path
from openviking.server.error_mapping import is_not_found_error
from openviking.storage.errors import LockAcquisitionError
from openviking.storage.internal_names import TRANSFER_BACKUP_ROOT

if TYPE_CHECKING:
    from openviking.pyagfs.async_client import AsyncAGFSClient

_KEY_LENGTH = 5
_RESERVATION_ATTEMPTS = 8
_OWNER = "o"
_DATA = "d"


def _short_key(data: bytes) -> str:
    return b32encode(data).decode("ascii")[:_KEY_LENGTH].lower()


def transfer_backup_account_bucket(account_id: str) -> str:
    """Find the short bucket. The durable owner record disambiguates collisions."""
    return f"{TRANSFER_BACKUP_ROOT}/{_short_key(sha256(account_id.encode('utf-8')).digest())}"


async def _exists(agfs: AsyncAGFSClient, path: str) -> bool:
    try:
        await agfs.stat(path, bypass_cache=True)
    except Exception as exc:
        if is_not_found_error(exc):
            return False
        raise
    return True


@dataclass(frozen=True)
class TransferBackup:
    path: str
    operation_id: str
    lease: dict[str, Any]

    @property
    def data_path(self) -> str:
        return f"{self.path}/{_DATA}"

    def fs_ctx(self) -> dict[str, str]:
        return {**fs_ctx_from_agfs_path(self.path), "lease_ref": self.lease["lease_ref"]}

    async def write_owner(self, agfs: AsyncAGFSClient, account_id: str) -> None:
        owner = json.dumps({"account_id": account_id, "operation_id": self.operation_id})
        await agfs.write(f"{self.path}/{_OWNER}", owner.encode("utf-8"), fs_ctx=self.fs_ctx())


async def reserve_transfer_backup(
    agfs: AsyncAGFSClient, account_id: str, operation_id: str
) -> TransferBackup:
    """Reserve an unused job path under an independent, short tree-lock key."""
    bucket = transfer_backup_account_bucket(account_id)
    # At 968 bytes of S3 prefix the exact sidecar used for a tree lease fits:
    # prefix + slash + _system/tb/<bucket>/.exact.ovlock.<job>.<16 hex>
    # = 968 + 1 + 53 bytes. The object path and legacy tree marker are shorter.
    candidate = _short_key(bytes.fromhex(operation_id))
    for _ in range(_RESERVATION_ATTEMPTS):
        path = f"{bucket}/{candidate}"
        try:
            lease = await agfs.pathlock_acquire_tree(path)
        except LockAcquisitionError as exc:
            if exc.conflicting_owner is None:
                raise
            candidate = _short_key(uuid4().bytes)
            continue
        # A truncated key can refer to an older retained backup. Check while
        # holding the lease so a collision never overwrites that backup.
        try:
            if not await _exists(agfs, path):
                return TransferBackup(path, operation_id, lease)
        except BaseException:
            await agfs.pathlock_release(lease)
            raise
        await agfs.pathlock_release(lease)
        candidate = _short_key(uuid4().bytes)
    raise LockAcquisitionError("Could not reserve a directory transfer backup")


async def _remove_and_confirm(agfs: AsyncAGFSClient, path: str, fs_ctx: dict[str, str]) -> None:
    try:
        await agfs.rm(path, recursive=True, fs_ctx=fs_ctx)
    except Exception as exc:
        if not is_not_found_error(exc):
            raise
    if await _exists(agfs, path):
        raise RuntimeError("Transfer backup directory still exists after deletion")


async def remove_transfer_backup(agfs: AsyncAGFSClient, path: str, fs_ctx: dict[str, str]) -> None:
    # Keep the owner discoverable across partial deletion and retries.
    await _remove_and_confirm(agfs, f"{path}/{_DATA}", fs_ctx)
    await _remove_and_confirm(agfs, path, fs_ctx)


async def delete_account_transfer_backups(
    agfs: AsyncAGFSClient, account_id: str, lease: dict[str, Any]
) -> None:
    """Remove one account's backups under the bucket's cleanup lease."""
    bucket = transfer_backup_account_bucket(account_id)
    if not await _exists(agfs, bucket):
        return
    fs_ctx = {
        **fs_ctx_from_agfs_path(bucket),
        "lease_ref": lease["lease_ref"],
        "bypass_cache": "true",
    }
    for entry in await agfs.ls(bucket, fs_ctx=fs_ctx):
        if not entry["isDir"]:
            continue
        path = f"{bucket}/{entry['name']}"
        try:
            owner = json.loads(await agfs.cat(f"{path}/{_OWNER}", fs_ctx=fs_ctx))
        except Exception as exc:
            if not is_not_found_error(exc):
                raise
            # An abandoned reservation can exist before it reads account
            # data and writes its owner. A backup with data must have an owner.
            try:
                entries = await agfs.ls(f"{path}/{_DATA}", fs_ctx=fs_ctx)
            except Exception as ls_error:
                if not is_not_found_error(ls_error):
                    raise
            else:
                if entries:
                    raise RuntimeError("Transfer backup data has no owner") from exc
            continue
        if owner["account_id"] == account_id:
            await remove_transfer_backup(agfs, path, fs_ctx)
