# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Calendar-directory expiry for the user temp bucket."""

from __future__ import annotations

import re
from datetime import date, datetime, timezone
from typing import TYPE_CHECKING, Any

from openviking.observability.log_safety import safe_uri_for_log
from openviking.server.error_mapping import is_not_found_error
from openviking.service.filesystem.directory_expire.scopes import ScopeStats
from openviking.storage.pathlock_transfer import PathLockGuard
from openviking.storage.viking_fs import LS_ALL_NODES
from openviking_cli.utils import get_logger

if TYPE_CHECKING:
    from openviking.server.identity import RequestContext

logger = get_logger(__name__)

_YEAR_RE = re.compile(r"^\d{4}$")
_MONTH_RE = re.compile(r"^\d{2}$")
_DAY_RE = re.compile(r"^\d{2}$")


class TempBucketCleanup:
    """Delete expired ``YYYY/MM/DD`` directories under a user's temp bucket."""

    def __init__(self, viking_fs: Any) -> None:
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
            logger.info("Temp bucket expiry cutoff is outside the supported date range")
            return
        root = f"viking://buckets/temp/{ctx.user.user_id}"
        try:
            await self._clean_root(root, ctx, cutoff_date, stats)
        except Exception as exc:
            stats.add_error(root, str(exc) or type(exc).__name__)
            logger.info(
                "Temp bucket expiry root failed uri=%s error_type=%s",
                safe_uri_for_log(root),
                type(exc).__name__,
            )

    async def _clean_root(
        self,
        root_uri: str,
        ctx: "RequestContext",
        cutoff_date: date,
        stats: ScopeStats,
    ) -> None:
        for year_name, year_uri in await self._child_dirs(root_uri, ctx):
            if not _YEAR_RE.fullmatch(year_name):
                continue
            year = int(year_name)
            if year < 1 or year > cutoff_date.year:
                continue
            for month_name, month_uri in await self._child_dirs(year_uri, ctx):
                if not _MONTH_RE.fullmatch(month_name):
                    continue
                month = int(month_name)
                if not 1 <= month <= 12:
                    continue
                if year == cutoff_date.year and month > cutoff_date.month:
                    continue
                for day_name, day_uri in await self._child_dirs(month_uri, ctx):
                    if not _DAY_RE.fullmatch(day_name):
                        continue
                    try:
                        day = date(year, month, int(day_name))
                    except ValueError:
                        continue
                    stats.scanned += 1
                    if day >= cutoff_date:
                        stats.skipped += 1
                        continue
                    guard = PathLockGuard(self._viking_fs._async_agfs)
                    try:
                        await guard.acquire(
                            lambda day_uri=day_uri: self._viking_fs._async_agfs.pathlock_acquire_tree(
                                self._viking_fs._uri_to_path(day_uri, ctx=ctx)
                            )
                        )
                        if await self._day_has_active_pack_task(day_uri, ctx):
                            stats.skipped += 1
                            continue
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
                                continue
                            stats.add_error(day_uri, str(exc) or type(exc).__name__)
                            logger.info(
                                "Temp bucket expiry target failed uri=%s error_type=%s",
                                safe_uri_for_log(day_uri),
                                type(exc).__name__,
                            )
                        else:
                            stats.deleted += 1
                    except Exception as exc:
                        stats.add_error(day_uri, str(exc) or type(exc).__name__)
                        logger.info(
                            "Temp bucket expiry lock failed uri=%s error_type=%s",
                            safe_uri_for_log(day_uri),
                            type(exc).__name__,
                        )
                    finally:
                        await guard.close()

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

        from openviking.service.task.tracker import get_task_tracker

        tracker = get_task_tracker()
        for reference in refs:
            if reference.get("isDir"):
                continue
            try:
                raw = await self._viking_fs.read(reference["uri"], ctx=ctx)
                user_id = raw.decode() if isinstance(raw, bytes) else str(raw)
                task = await tracker._store.get_durable_task(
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
