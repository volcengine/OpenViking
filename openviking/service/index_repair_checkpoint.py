# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Attempt-fenced references to protected, content-addressed repair artifacts."""

import hashlib
import json

from openviking.pyagfs.exceptions import AGFSNotFoundError
from openviking.service.index_repair_scheduler import RepairLeaseLost
from openviking.service.index_repair_store import RepairBlocked, RepairUpdate


def artifact_digest(value):
    return hashlib.sha256(
        json.dumps(value, sort_keys=True, ensure_ascii=False, allow_nan=False).encode()
    ).hexdigest()


class RepairCheckpoints:
    def __init__(self, *, fs, store, item, ctx, validate):
        self.fs, self.store, self.item, self.ctx = fs, store, item, ctx
        self.validate = validate
        self.values = dict(item.checkpoint)

    @property
    def root(self):
        incarnation = self.item.snapshot.get("repair_incarnation")
        if (
            not isinstance(incarnation, str)
            or len(incarnation) != 32
            or any(char not in "0123456789abcdef" for char in incarnation)
        ):
            raise RepairBlocked("artifact_incarnation_unavailable")
        return self.fs._uri_to_path(
            f"viking://_system/index_repair/{self.item.repair_id}/{incarnation}",
            ctx=self.ctx,
        )

    async def publish(self, key, reference):
        await self.validate()
        values = {**self.values, key: reference}
        if await self.store.checkpoint(self.item, values) is not RepairUpdate.APPLIED:
            raise RepairLeaseLost("Repair checkpoint was superseded")
        self.values = values

    async def read(self, key):
        await self.validate()
        reference = self.values.get(key)
        if not isinstance(reference, dict):
            return None
        digest = reference.get("digest", "")
        if (
            not isinstance(digest, str)
            or len(digest) != 64
            or any(char not in "0123456789abcdef" for char in digest)
        ):
            return None
        # Derive the path, never trust a stored path to escape the owner scope.
        path = f"{self.root}/{digest}.json"
        if reference.get("ref") != path:
            return None
        try:
            raw = await self.fs._async_agfs.read(path)
            value = json.loads(raw)
        except (AGFSNotFoundError, FileNotFoundError, ValueError):
            return None

        # The JSON envelope is hashed, so a partial write cannot be reused.
        if artifact_digest(value) != digest:
            return None
        await self.validate()
        return value

    async def write(self, key, value):
        await self.validate()
        digest = artifact_digest(value)
        path = f"{self.root}/{digest}.json"
        await self.fs._async_agfs.ensure_parent_dirs(path)
        await self.fs._async_agfs.write(
            path, json.dumps(value, sort_keys=True, ensure_ascii=False).encode()
        )
        # Read back before exposing the reference; no SQL transaction spans I/O.
        if artifact_digest(json.loads(await self.fs._async_agfs.read(path))) != digest:
            raise RuntimeError("Repair artifact persistence verification failed")
        await self.publish(key, {"ref": path, "digest": digest})

    async def cleanup(self):
        # This generation is private to one requirement. Source markers use
        # separate reference accounting and are never deleted here.
        await self.fs._async_agfs.rm(self.root, recursive=True)
