# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Durable migration receipts, independent of the task tracker's retention window."""

from __future__ import annotations

import hashlib
import time
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from dataclasses import dataclass
from typing import Any

from openviking.core.identifiers import (
    validate_account_id,
    validate_identifier_part,
    validate_user_id,
)
from openviking.server.identity import RequestContext
from openviking.service.compile.targets import CompileStateStore
from openviking.service.task.tracker_concurrency import run_to_completion
from openviking.storage.pathlock_recovery import is_compile_lock_conflict

_MAX_ATTEMPTS = 3
_TERMINAL = {"completed", "needs_review"}
_UNVERIFIED_WRITE = "unverified_write"


class MigrationBlocked(RuntimeError):
    """Later migrations of this type must wait for this version."""


class MigrationBusy(MigrationBlocked):
    """Another worker owns this migration."""


class MigrationExhausted(MigrationBlocked):
    """No more automatic attempts are allowed for this migration."""


def migration_user_root(account_id: str, user_id: str) -> str:
    """Group all versions and peers for the same owner to support identity deletion."""
    if error := validate_account_id(account_id) or validate_user_id(user_id):
        raise ValueError(error)
    return f"/local/{account_id}/_system/memory_migrations/{user_id}"


@dataclass
class MigrationClaim:
    _store: MigrationStateStore
    _path: str
    _lease: dict[str, Any]
    _record: dict[str, Any]

    @property
    def attempts(self) -> int:
        return self._record["attempts"]

    def failure_details(self) -> dict[str, Any]:
        # A snapshot alone does not mean that the writer was allowed to start.
        if paths := self._record.get("pending_writes"):
            return {"review": paths, "review_reason": _UNVERIFIED_WRITE}
        return {"review": []}

    async def check_lease(self) -> None:
        """Check ownership again before applying a plan built during a long model call."""
        if await self._store._agfs.pathlock_refresh(self._lease) != "refreshed":
            raise MigrationBusy("Memory migration lease lost")

    async def before_write(self, task_id: str, snapshot_oid: str, paths: list[str]) -> None:
        # Persist the rollback point *before* touching user data. A crash after deletion
        # must not turn into an empty, apparently successful retry.
        record = {
            **self._record,
            "task_id": task_id,
            "snapshot_oid": snapshot_oid,
            "pending_writes": paths,
        }
        await self._store._records.write_json(self._path, record, self._lease)
        self._record = record

    async def finish(self, status: str = "completed", **details: Any) -> None:
        if status not in _TERMINAL and status != "failed":
            raise ValueError("Invalid memory migration outcome")
        if self._record["status"] != "running":
            raise RuntimeError("Memory migration already finished")

        async def publish() -> None:
            record = {**details, **self._record, "status": status, "finished_at": time.time()}
            pending = record.pop("pending_writes", None)
            if status == "failed" and pending:
                record.update(status="needs_review", **self.failure_details())
            await self._store._records.write_json(self._path, record, self._lease)
            self._record = record

        await run_to_completion(publish)


class MigrationStateStore:
    """Serialize only a single migration's receipt, never a user memory directory."""

    def __init__(self, viking_fs: Any):
        self._agfs = viking_fs._async_agfs
        self._records = CompileStateStore(self._agfs)

    @staticmethod
    def _path(ctx: RequestContext, target: str, migration_id: str) -> str:
        if error := validate_identifier_part(migration_id, "migration_id"):
            raise ValueError(error)
        # The canonical URI includes the user and, for project memories, the peer.
        scope = hashlib.sha256(target.rstrip("/").encode()).hexdigest()
        root = migration_user_root(ctx.account_id, ctx.user.user_id)
        return f"{root}/{scope}/{migration_id}.json"

    @staticmethod
    def _settled(saved: dict[str, Any] | None) -> bool:
        if not saved:
            return False
        if saved.get("review_reason") == _UNVERIFIED_WRITE:
            raise MigrationBlocked(saved["migration_id"])
        if saved["status"] == "failed" and saved["attempts"] >= _MAX_ATTEMPTS:
            raise MigrationExhausted(saved["migration_id"])
        return saved["status"] in _TERMINAL

    @asynccontextmanager
    async def claim(
        self, ctx: RequestContext, target: str, migration_id: str
    ) -> AsyncIterator[MigrationClaim | None]:
        """Return None for a settled migration. Abandoned attempts count towards the limit."""
        path = self._path(ctx, target, migration_id)
        if self._settled(await self._records.read_json(path)):
            yield None
            return

        # RAGFS refreshes owned leases until release or worker exit. Taking the
        # lease proves that a persisted "running" attempt is no longer active.
        try:
            lease = await self._agfs.pathlock_acquire_exact(path, timeout_secs=0.0)
        except Exception as exc:
            if is_compile_lock_conflict(exc):
                raise MigrationBusy(migration_id) from exc
            raise
        try:
            saved = await self._records.read_json(path)
            if self._settled(saved):
                yield None
                return
            if saved and saved.get("pending_writes"):
                await MigrationClaim(self, path, lease, saved).finish("failed")
                raise MigrationBlocked(migration_id)
            attempts = saved["attempts"] if saved is not None else 0
            if attempts >= _MAX_ATTEMPTS:
                raise MigrationExhausted(migration_id)
            record = {
                "migration_id": migration_id,
                "target": target.rstrip("/"),
                "status": "running",
                "attempts": attempts + 1,
                "started_at": time.time(),
            }
            await self._records.write_json(path, record, lease)
            claim = MigrationClaim(self, path, lease, record)
            try:
                yield claim
            finally:
                if claim._record["status"] == "running":
                    await claim.finish("failed")
        finally:
            await run_to_completion(lambda: self._agfs.pathlock_release(lease))
