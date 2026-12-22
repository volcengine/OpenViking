# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Calendar-directory expiry for the user temp bucket."""

from __future__ import annotations

from datetime import date, datetime, timezone
from typing import TYPE_CHECKING, AsyncIterator, Any

from openviking.server.error_mapping import is_not_found_error
from openviking.service.filesystem.directory_expire.scopes import (
    ScopeStats,
    async_iter_expired_calendar_days,
    prune_empty_ancestors,
    record_cleanup_failure,
)
from openviking.service.task.tracker import get_task_tracker
from openviking.storage.pathlock_transfer import PathLockGuard
from openviking.storage.viking_fs import LS_ALL_NODES

if TYPE_CHECKING:
    from openviking.server.identity import RequestContext
    from openviking.storage.viking_fs import VikingFS

_SCOPE_LABEL = "Temp bucket"


class TempBucketCleanup:
    """Delete expired ``YYYY/MM/DD`` directories under a user's temp bucket."""

    def __init__(self, viking_fs: "VikingFS") -> None:
        self._viking_fs = viking_fs

    async def clean(
        self,
        ctx: "RequestContext",
        cutoff_ms: int,
        stats: ScopeStats,
    ) -> None:
        try:
            cutoff_date = datetime.fromtimestamp(cutoff_ms / 1000, tz=timezone.utc).date()
        except (OverflowError, OSError, ValueError):
            return
        root = f"viking://buckets/temp/{ctx.user.user_id}"
        try:
            await self._clean_root(root, ctx, cutoff_date, stats)
        except Exception as exc:
            record_cleanup_failure(
                stats, root, exc, scope_label=_SCOPE_LABEL, kind="root"
            )

    async def _clean_root(
        self,
        root_uri: str,
        ctx: "RequestContext",
        cutoff_date: date,
        stats: ScopeStats,
    ) -> None:
        async def _iter_child_dirs(uri: str, ctx: RequestContext) -> AsyncIterator[tuple[str, str]]:
            for name, child_uri in await self._child_dirs(uri, ctx):
                yield name, child_uri

        async for day_uri, _ in async_iter_expired_calendar_days(
            root_uri,
            ctx,
            cutoff_date,
            _iter_child_dirs,
            stats=stats,
        ):
            await self._delete_day_safely(day_uri, root_uri, ctx, stats)

    async def _delete_day_safely(
        self, day_uri: str, root_uri: str, ctx: "RequestContext", stats: ScopeStats
    ) -> None:
        guard = PathLockGuard(self._viking_fs.async_agfs)
        deleted = False
        try:
            await guard.acquire(
                lambda: self._viking_fs.pathlock_tree(day_uri, ctx=ctx)
            )
            if await self._day_has_active_pack_task(day_uri, ctx):
                stats.skipped += 1
                return
            try:
                await self._viking_fs.remove_files(
                    day_uri,
                    recursive=True,
                    ctx=ctx,
                    lease_ref=guard.lease,
                    auto_pathlock=False,
                )
            except Exception as exc:
                if is_not_found_error(exc):
                    stats.skipped += 1
                    return
                record_cleanup_failure(
                    stats, day_uri, exc, scope_label=_SCOPE_LABEL, kind="target"
                )
            else:
                stats.deleted += 1
                deleted = True
        except Exception as exc:
            record_cleanup_failure(
                stats, day_uri, exc, scope_label=_SCOPE_LABEL, kind="lock"
            )
        finally:
            await guard.close()

        if deleted:
            # Best-effort pruning of empty parent month/year directories.
            await prune_empty_ancestors(
                day_uri,
                root_uri,
                ctx,
                list_child_dirs=self._child_dirs,
                remove_directory=lambda u, c: self._viking_fs.remove_files(
                    u, recursive=True, ctx=c, auto_pathlock=False
                ),
            )

    async def _child_dirs(
        self, uri: str, ctx: "RequestContext"
    ) -> list[tuple[str, str]]:
        try:
            entries = await self._viking_fs.ls(
                uri,
                ctx=ctx,
                sort_by="name",
                node_limit=LS_ALL_NODES,
            )
        except Exception as exc:
            if is_not_found_error(exc):
                return []
            raise
        result: list[tuple[str, str]] = []
        for entry in entries:
            name = entry.get("name")
            if not isinstance(name, str) or name in {".", ".."}:
                continue
            if not entry.get("isDir", entry.get("is_dir", False)):
                continue
            entry_uri = entry.get("uri")
            if not isinstance(entry_uri, str) or not entry_uri:
                entry_uri = f"{uri.rstrip('/')}/{name}"
            result.append((name, entry_uri))
        return result

    async def _day_has_active_pack_task(
        self, day_uri: str, ctx: "RequestContext"
    ) -> bool:
        try:
            refs = await self._viking_fs.ls(
                f"{day_uri}/.ovpack-tasks",
                node_limit=LS_ALL_NODES,
                ctx=ctx,
            )
        except Exception as exc:
            if is_not_found_error(exc):
                return False
            raise

        tracker = get_task_tracker()
        for reference in refs:
            if reference.get("isDir"):
                continue
            try:
                raw = await self._viking_fs.read(reference["uri"], ctx=ctx)
                user_id = raw.decode() if isinstance(raw, bytes) else str(raw)
                task = await tracker.get_durable_task(
                    reference["name"],
                    account_id=ctx.account_id,
                    user_id=user_id,
                )
            except Exception:
                # If task ownership cannot be read, keep the day for safety.
                return True
            if (
                task is not None
                and task.is_active()
                and day_uri in (task.resource_id or "").split(",")
            ):
                return True
        return False
