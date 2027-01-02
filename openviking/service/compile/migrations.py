# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Run versioned memory upgrades on first use of a user or peer scope."""

from __future__ import annotations

import asyncio
import contextvars
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Protocol

from openviking.core.namespace import canonical_user_root
from openviking.server.identity import RequestContext
from openviking.service.compile.memory_migrations import registered_migrations
from openviking.service.compile.migration_state import (
    MigrationBlocked,
    MigrationClaim,
    MigrationStateStore,
)
from openviking.session.memory.dataclass import ResolvedOperations
from openviking.session.memory.tools import (
    discardable_memory_directory_file,
    memory_directory_entries,
)
from openviking.session.memory.utils.memory_file_utils import MemoryFileUtils
from openviking_cli.exceptions import NotFoundError
from openviking_cli.utils import get_logger

if TYPE_CHECKING:
    from openviking.service.compile.memory import MemoryCompileRunner

logger = get_logger(__name__)


class MemoryMigration(Protocol):
    migration_id: str
    memory_type: str

    async def plan(self, run: MigrationRun, *, fs, target, ctx, schema, vlm) -> None:
        """Read legacy data and populate a bounded plan. Never write directly."""
        ...


@dataclass
class MigrationRun:
    migration: MemoryMigration
    claim: MigrationClaim
    operations: ResolvedOperations = field(
        default_factory=lambda: ResolvedOperations(
            upsert_operations=[], delete_file_contents=[], errors=[]
        )
    )
    # Raw input (None for an absent destination) and expected plain text after writing.
    before: dict[str, str | None] = field(default_factory=dict)
    after: dict[str, str | None] = field(default_factory=dict)
    review: list[str] = field(default_factory=list)
    snapshot_oid: str | None = None
    task_id: str = ""

    def task_details(self, *, failed: bool = False) -> dict:
        details = {
            "migration_id": self.migration.migration_id,
            "snapshot_oid": self.snapshot_oid,
            "review": self.review,
        }
        if failed:
            details.update(self.claim.failure_details())
        elif self.review:
            details["review_reason"] = "unresolved_items"
        return details

    async def verify_snapshot(self, fs, ctx, oid: str) -> None:
        # .ovgitignore can exclude a card even when commit returns a valid OID.
        # Check only originals the plan will replace or remove. Unrelated ignored
        # files in this directory do not prevent a migration.
        for uri, original in self.before.items():
            if original is None:
                continue
            if await fs.show(oid, path=uri, ctx=ctx) != original.encode("utf-8"):
                raise RuntimeError("Memory migration snapshot does not match its inputs")
        self.snapshot_oid = oid

    async def verify(self, fs, ctx, *, written: bool) -> None:
        await self.claim.check_lease()
        values = self.after if written else self.before
        for uri, expected in values.items():
            try:
                # A different worker can update a file without invalidating our
                # process-local text cache. Verify the storage bytes under lease.
                raw = (await fs.read_file_bytes(uri, ctx=ctx)).decode("utf-8")
            except (NotFoundError, FileNotFoundError):
                actual = None
            else:
                actual = (
                    MemoryFileUtils.read(raw, uri=uri).plain_content().strip() if written else raw
                )
            if actual != expected:
                raise RuntimeError(
                    "Migration verification failed" if written else "Migration inputs changed"
                )

    async def prune_empty(self, fs, ctx, target, schema):
        """Drop retired source directories only if no user asset remains under the tree lock."""
        from openviking.storage.queuefs.semantic_ops.directory_refresh import (
            enqueue_directory_refresh,
        )

        parents = {uri.rpartition("/")[0] for uri, content in self.after.items() if content is None}
        parents.discard(target)
        if not parents:
            return
        await self.claim.check_lease()
        lease = await fs._async_agfs.pathlock_acquire_tree(
            fs._uri_to_path(target, ctx=ctx), timeout_secs=10.0
        )
        removed = False
        try:
            for parent in sorted(parents):
                try:
                    entries = await memory_directory_entries(fs, parent, ctx)
                except (NotFoundError, FileNotFoundError):
                    continue
                for name, is_dir in entries.items():
                    if is_dir or not await discardable_memory_directory_file(
                        fs, f"{parent}/{name}", name, schema, ctx
                    ):
                        break
                else:
                    await fs.rm(parent, recursive=True, ctx=ctx, lease_ref=lease)
                    removed = True
        finally:
            await fs._async_agfs.pathlock_release(lease)
        if removed:
            await enqueue_directory_refresh(target, 1, ctx=ctx)

    def validate(self) -> None:
        ops = self.operations
        writes = [uri for op in ops.upsert_operations for uri in op.uris]
        deletes = [card.uri for card in ops.delete_file_contents]
        # A URI change causes a delete in the writer. Require the original
        # in the plan so even an implicit rename cannot bypass the snapshot.
        sources = {
            op.old_memory_file_content.uri
            for op in ops.upsert_operations
            if op.old_memory_file_content
        }
        if (
            ops.errors
            or ops.directory_merges
            or ops.resolved_links
            or len(set(writes + deletes)) != len(writes + deletes)
            or set(writes) != {uri for uri, value in self.after.items() if value is not None}
            or set(deletes) != {uri for uri, value in self.after.items() if value is None}
            or self.before.keys() != self.after.keys()
            or any(self.before.get(uri) is None for uri in sources.union(deletes))
            or not set(ops.delete_replacements).issubset(deletes)
            or not set(ops.delete_replacements.values()).issubset(writes)
        ):
            raise ValueError("Incomplete or conflicting memory migration plan")


class MemoryMigrationManager:
    """Dispatch on the service loop, detached from commit worker threads and task contexts."""

    def __init__(self, runner: MemoryCompileRunner, migrations=None):
        self._runner = runner
        self._migrations = registered_migrations() if migrations is None else migrations
        self._loop = asyncio.get_running_loop()
        self._pending: set[asyncio.Task] = set()
        self._closed = False

    def schedule(
        self,
        ctx: RequestContext,
        *,
        self_enabled: bool,
        peer_ids: set[str],
        memory_types: set[str] | None,
    ) -> None:
        if self._closed or not self._migrations:
            return
        root = canonical_user_root(ctx)
        roots = [root] if self_enabled else []
        roots.extend(f"{root}/peers/{peer}" for peer in sorted(peer_ids))
        for scope in roots:
            self._loop.call_soon_threadsafe(
                self._start, ctx, scope, memory_types, context=contextvars.Context()
            )

    def _start(self, ctx, scope, memory_types):
        if self._closed:
            return
        task = self._loop.create_task(self._upgrade(ctx, scope, memory_types))
        self._pending.add(task)
        task.add_done_callback(self._pending.discard)

    async def _upgrade(self, ctx, scope, memory_types):
        blocked = set()
        for migration in self._migrations:
            if migration.memory_type in blocked:
                continue
            if memory_types is not None and migration.memory_type not in memory_types:
                continue
            target = f"{scope}/memories/{migration.memory_type}"
            try:
                fs = self._runner._fs._ensure_initialized()
                store = MigrationStateStore(fs)
                async with store.claim(ctx, target, migration.migration_id) as claim:
                    if claim is None:
                        continue
                    run = MigrationRun(migration, claim)
                    await self._runner.run_migration(target, ctx, run)
            except MigrationBlocked:
                blocked.add(migration.memory_type)
            except Exception as exc:
                logger.warning(
                    "Memory migration deferred id=%s error=%s",
                    migration.migration_id,
                    type(exc).__name__,
                )
                blocked.add(migration.memory_type)

    async def close(self):
        self._closed = True
        tasks = list(self._pending)
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
