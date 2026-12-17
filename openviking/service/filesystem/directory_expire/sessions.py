# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Whole-session expiry using only session metadata and file timestamps."""

from __future__ import annotations

import json
from datetime import timezone
from typing import TYPE_CHECKING, Any, AsyncIterator, Optional

from openviking.core.namespace import canonical_session_root
from openviking.observability.log_safety import safe_uri_for_log
from openviking.service.filesystem.directory_expire.scopes import ScopeStats
from openviking.service.task.tracker import get_task_tracker
from openviking.session.archive_store import is_storage_not_found
from openviking.storage.errors import LockAcquisitionError
from openviking.storage.pathlock_transfer import PathLockGuard
from openviking.utils.time_utils import parse_iso_datetime
from openviking_cli.utils import get_logger

if TYPE_CHECKING:
    from openviking.server.identity import RequestContext
    from openviking.service.filesystem.service import FSService
    from openviking.service.session.service import SessionService
    from openviking.storage.viking_fs import VikingFS

logger = get_logger(__name__)

PAGE_SIZE = 256
_META_FILENAME = ".meta.json"
_MESSAGES_FILENAME = "messages.jsonl"
_META_ACTIVITY_FIELDS = (
    "last_message_at",
    "last_commit_at",
    "last_auto_commit_at",
    "last_idle_commit_accepted_at",
    "updated_at",
    "created_at",
)


def _timestamp_ms(value: Any) -> Optional[int]:
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        # Raw AGFS metadata may expose epoch seconds or milliseconds.
        value_f = float(value)
        if value_f < 0:
            return None
        if value_f < 100_000_000_000:
            value_f *= 1000
        return int(value_f)
    if not isinstance(value, str) or not value:
        return None
    try:
        parsed = parse_iso_datetime(value)
    except (TypeError, ValueError):
        return None
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)
    return int(parsed.timestamp() * 1000)


class SessionCleanup:
    """Expire whole session directories; archives are deleted with their session."""

    def __init__(
        self,
        fs: "FSService",
        viking_fs: "VikingFS",
        sessions: "SessionService",
        *,
        tracker: Any = None,
        page_size: int = PAGE_SIZE,
    ) -> None:
        if page_size <= 0:
            raise ValueError("page_size must be positive")
        self._fs = fs
        self._viking_fs = viking_fs
        self._sessions = sessions
        self._tracker = tracker
        self._page_size = page_size

    def _get_tracker(self) -> Any:
        return self._tracker if self._tracker is not None else get_task_tracker()

    async def clean(
        self,
        ctx: "RequestContext",
        cutoff_ms: int,
        stats: ScopeStats,
    ) -> None:
        session_root = canonical_session_root(ctx)
        # Deleting a session while paging the sessions root would shift offsets.
        # Resolve the visible session list first, then process that snapshot.
        entries: list[tuple[str, str, Any]] = []
        async for entry in self._iter_session_entries(session_root, ctx):
            entries.append(entry)

        for session_id, session_uri, entry_mod_time in entries:
            stats.scanned += 1
            try:
                activity = await self._last_activity_ms(session_uri, entry_mod_time, ctx)
                if activity is None or activity > cutoff_ms:
                    stats.skipped += 1
                    continue
                outcome = await self._delete_if_expired(
                    session_id, session_uri, entry_mod_time, ctx, cutoff_ms
                )
            except Exception as exc:
                stats.add_error(session_uri, str(exc) or type(exc).__name__)
                logger.info(
                    "Session expiry target failed uri=%s error_type=%s",
                    safe_uri_for_log(session_uri),
                    type(exc).__name__,
                )
                continue

            if outcome == "deleted":
                stats.deleted += 1
            elif outcome == "skipped":
                stats.skipped += 1

    async def _delete_if_expired(
        self,
        session_id: str,
        session_uri: str,
        entry_mod_time: Any,
        ctx: "RequestContext",
        cutoff_ms: int,
    ) -> str:
        path = self._viking_fs._uri_to_path(session_uri, ctx=ctx)
        agfs = self._viking_fs._async_agfs
        guard = PathLockGuard(agfs)
        try:
            try:
                await guard.acquire(lambda: agfs.pathlock_acquire_tree(path))
            except LockAcquisitionError:
                return "skipped"

            if await self._get_tracker().has_running(
                "session_commit",
                session_id,
                account_id=ctx.account_id,
                user_id=ctx.user.user_id,
            ):
                return "skipped"

            # Recheck under the tree lock: a message or archive may have landed
            # between the initial scan and this candidate becoming deletable.
            activity = await self._last_activity_ms(session_uri, entry_mod_time, ctx)
            if activity is None or activity > cutoff_ms:
                return "skipped"

            try:
                await self._sessions.delete(session_id, ctx, lease_ref=guard.lease)
            except Exception as exc:
                if is_storage_not_found(exc):
                    return "skipped"
                raise
            return "deleted"
        finally:
            await guard.close()

    async def _last_activity_ms(
        self,
        session_uri: str,
        entry_mod_time: Any,
        ctx: "RequestContext",
    ) -> Optional[int]:
        meta_found = True
        try:
            raw_meta = await self._viking_fs.read_file(f"{session_uri}/{_META_FILENAME}", ctx=ctx)
        except Exception as exc:
            if not is_storage_not_found(exc):
                raise
            meta_found = False

        if meta_found:
            try:
                meta = json.loads(raw_meta)
            except (TypeError, ValueError) as exc:
                raise ValueError("Session metadata is not valid JSON") from exc
            if not isinstance(meta, dict):
                raise ValueError("Session metadata is not an object")
            activity = [
                stamp
                for field_name in _META_ACTIVITY_FIELDS
                if (stamp := _timestamp_ms(meta.get(field_name))) is not None
            ]
            if activity:
                return max(activity)

        # A pre-meta session has no JSON summary. Touch only its live message
        # file, exactly as the retired directory TTL did, and fall back to the
        # directory timestamp when even that file is absent.
        try:
            stat = await self._viking_fs.stat_raw(f"{session_uri}/{_MESSAGES_FILENAME}", ctx=ctx)
        except Exception as exc:
            if not is_storage_not_found(exc):
                raise
            return _timestamp_ms(entry_mod_time)

        mod_time = (
            stat.get("modTime") or stat.get("ModTime") or stat.get("mtime") or stat.get("MTime")
        )
        if mod_time is None:
            return _timestamp_ms(entry_mod_time)
        return _timestamp_ms(mod_time)

    async def _iter_session_entries(
        self,
        session_root: str,
        ctx: "RequestContext",
    ) -> AsyncIterator[tuple[str, str, Any]]:
        offset = 0
        while True:
            try:
                page = await self._fs.ls(
                    session_root,
                    ctx=ctx,
                    recursive=False,
                    directories_only=True,
                    sort_by="name",
                    node_limit=self._page_size,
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
                uri = entry.get("uri")
                if not isinstance(uri, str) or not uri:
                    uri = f"{session_root.rstrip('/')}/{name}"
                yield name, uri, entry.get("modTime") or entry.get("mtime")

            if not page.has_more or not entries:
                return
            offset += len(entries)
