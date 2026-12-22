# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Calendar-directory expiry for user and peer event memories."""

from __future__ import annotations

from datetime import date, datetime, timezone
from typing import TYPE_CHECKING, AsyncIterator

from openviking.core.namespace import canonical_user_root
from openviking.server.error_mapping import is_not_found_error
from openviking.service.filesystem.directory_expire.scopes import (
    IterChildDirs,
    ScopeStats,
    async_iter_expired_calendar_days,
    prune_empty_ancestors,
    record_cleanup_failure,
)
from openviking.storage.viking_fs import LS_ALL_NODES

if TYPE_CHECKING:
    from openviking.server.identity import RequestContext
    from openviking.service.filesystem.service import FSService


PAGE_SIZE = 256
_SCOPE_LABEL = "Calendar"


class CalendarCleanup:
    """Delete expired ``YYYY/MM/DD`` directories under event-memory roots."""

    def __init__(self, fs: "FSService", *, page_size: int = PAGE_SIZE) -> None:
        if page_size <= 0:
            raise ValueError("page_size must be positive")
        self._fs = fs
        self._page_size = page_size

    async def collect_roots(self, ctx: "RequestContext") -> list[str]:
        """Return the caller's own events root plus one root per own peer."""

        user_root = canonical_user_root(ctx)
        roots = [f"{user_root}/memories/events"]

        async def _peer_child_dirs(uri: str, ctx: "RequestContext") -> AsyncIterator[tuple[str, str]]:
            async for item in self._iter_child_dirs(uri, ctx, single_page=True):
                yield item

        async for _, peers_uri in _peer_child_dirs(f"{user_root}/peers", ctx):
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
            return

        for root in await self.collect_roots(ctx):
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
        async for day_uri, _ in async_iter_expired_calendar_days(
            root_uri,
            ctx,
            cutoff_date,
            self._iter_child_dirs_paged,
            stats=stats,
        ):
            try:
                await self._fs.rm(day_uri, ctx=ctx, recursive=True)
            except Exception as exc:
                if is_not_found_error(exc):
                    stats.skipped += 1
                    continue
                record_cleanup_failure(
                    stats, day_uri, exc, scope_label=_SCOPE_LABEL, kind="target"
                )
            else:
                stats.deleted += 1
                await prune_empty_ancestors(
                    day_uri,
                    root_uri,
                    ctx,
                    list_child_dirs=self._list_child_dirs,
                    remove_directory=lambda u, c: self._fs.rm(u, ctx=c, recursive=True),
                )

    async def _list_child_dirs(
        self, uri: str, ctx: "RequestContext"
    ) -> list[tuple[str, str]]:
        """Collect paged child-dir generator into a list for pruning helpers."""
        return [item async for item in self._iter_child_dirs_paged(uri, ctx)]

    async def _iter_child_dirs_paged(
        self, uri: str, ctx: "RequestContext"
    ) -> AsyncIterator[tuple[str, str]]:
        """Page through child directories of one URI using the configured page size."""

        offset = 0
        while True:
            try:
                page = await self._fs.ls(
                    uri,
                    ctx=ctx,
                    recursive=False,
                    directories_only=True,
                    sort_by="name",
                    node_limit=self._page_size,
                    offset=offset,
                )
            except Exception as exc:
                if is_not_found_error(exc):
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

            if not page.has_more or not entries:
                return
            offset += len(entries)

    # ------------------------------------------------------------------
    # collect_roots helper — same paged semantics but single-page cap
    # ------------------------------------------------------------------

    async def _iter_child_dirs(
        self,
        uri: str,
        ctx: "RequestContext",
        *,
        single_page: bool = False,
    ) -> AsyncIterator[tuple[str, str]]:
        """Iterate child dirs; used by :meth:`collect_roots` and preserved for tests."""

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
                if is_not_found_error(exc):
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
