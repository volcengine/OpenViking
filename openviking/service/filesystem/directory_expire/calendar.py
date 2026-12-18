# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Calendar-directory expiry for user and peer event memories."""

from __future__ import annotations

import re
from datetime import date, datetime, timezone
from typing import TYPE_CHECKING, AsyncIterator

from openviking.core.namespace import canonical_user_root
from openviking.observability.log_safety import safe_uri_for_log
from openviking.service.filesystem.directory_expire.scopes import ScopeStats
from openviking.session.archive_store import is_storage_not_found
from openviking.storage.viking_fs import LS_ALL_NODES
from openviking_cli.utils import get_logger

if TYPE_CHECKING:
    from openviking.server.identity import RequestContext
    from openviking.service.filesystem.service import FSService

logger = get_logger(__name__)

PAGE_SIZE = 256
_YEAR_RE = re.compile(r"^\d{4}$")
_MONTH_RE = re.compile(r"^\d{2}$")
_DAY_RE = re.compile(r"^\d{2}$")


class CalendarCleanup:
    """Delete expired ``YYYY/MM/DD`` directories under event-memory Roots."""

    def __init__(self, fs: "FSService", *, page_size: int = PAGE_SIZE) -> None:
        if page_size <= 0:
            raise ValueError("page_size must be positive")
        self._fs = fs
        self._page_size = page_size

    async def collect_roots(self, ctx: "RequestContext") -> list[str]:
        """Return the caller's own events root plus one root per own peer."""

        user_root = canonical_user_root(ctx)
        roots = [f"{user_root}/memories/events"]
        async for _, peers_uri in self._iter_child_dirs(
            f"{user_root}/peers", ctx, single_page=True
        ):
            roots.append(f"{peers_uri}/memories/events")
        return roots

    async def clean(
        self,
        ctx: "RequestContext",
        cutoff_ms: int,
        stats: ScopeStats,
    ) -> None:
        try:
            cutoff_date = datetime.fromtimestamp(cutoff_ms / 1000, tz=timezone.utc).date()
        except (OverflowError, OSError, ValueError):
            # A very large older_than can produce a cutoff before the
            # representable calendar range; no real day directory can be older.
            logger.info("Calendar expiry cutoff is outside the supported date range")
            return
        for root in await self.collect_roots(ctx):
            try:
                await self._clean_root(root, ctx, cutoff_date, stats)
            except Exception as exc:
                stats.add_error(root, str(exc) or type(exc).__name__)
                logger.info(
                    "Calendar expiry root failed uri=%s error_type=%s",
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
        async for year_name, year_uri in self._iter_child_dirs(root_uri, ctx):
            if not _YEAR_RE.fullmatch(year_name):
                continue
            year = int(year_name)
            if year < 1 or year > cutoff_date.year:
                continue

            async for month_name, month_uri in self._iter_child_dirs(year_uri, ctx):
                if not _MONTH_RE.fullmatch(month_name):
                    continue
                month = int(month_name)
                if not 1 <= month <= 12:
                    continue
                if year == cutoff_date.year and month > cutoff_date.month:
                    continue

                # Deleting days while paging the month would shift offsets. Resolve
                # this small page first, then remove only the expired day targets.
                expired_days: list[str] = []
                async for day_name, day_uri in self._iter_child_dirs(month_uri, ctx):
                    if not _DAY_RE.fullmatch(day_name):
                        continue
                    try:
                        day = date(year, month, int(day_name))
                    except ValueError:
                        continue
                    stats.scanned += 1
                    # A day directory is a whole-day unit. The cutoff day may
                    # still contain records newer than the exact cutoff
                    # timestamp, so only strictly earlier days are fully old.
                    if day < cutoff_date:
                        expired_days.append(day_uri)
                    else:
                        stats.skipped += 1

                for day_uri in expired_days:
                    try:
                        await self._fs.rm(day_uri, ctx=ctx, recursive=True)
                    except Exception as exc:
                        if is_storage_not_found(exc):
                            stats.skipped += 1
                            continue
                        stats.add_error(day_uri, str(exc) or type(exc).__name__)
                        logger.info(
                            "Calendar expiry target failed uri=%s error_type=%s",
                            safe_uri_for_log(day_uri),
                            type(exc).__name__,
                        )
                    else:
                        stats.deleted += 1

    async def _iter_child_dirs(
        self,
        uri: str,
        ctx: "RequestContext",
        *,
        single_page: bool = False,
    ) -> AsyncIterator[tuple[str, str]]:
        offset = 0
        while True:
            try:
                page = await self._fs.ls(
                    uri,
                    ctx=ctx,
                    recursive=False,
                    directories_only=True,
                    sort_by="name",
                    node_limit=LS_ALL_NODES if single_page else self._page_size,
                    offset=offset,
                )
            except Exception as exc:
                if is_storage_not_found(exc):
                    return
                raise

            entries = page.entries
            for entry in entries:
                name = entry.get("name")
                if not isinstance(name, str) or name in {".", ".."}:
                    continue
                if not entry.get("isDir", entry.get("is_dir", False)):
                    continue
                entry_uri = entry.get("uri")
                if not isinstance(entry_uri, str) or not entry_uri:
                    entry_uri = f"{uri.rstrip('/')}/{name}"
                yield name, entry_uri

            if single_page or not page.has_more or not entries:
                return
            offset += len(entries)
