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
from openviking.service.task.domain import ACTIVE_TASK_STATUSES
from openviking.service.task.tracker import get_task_tracker
from openviking.session.archive_store import is_storage_not_found
from openviking.storage.errors import LockAcquisitionError
from openviking.storage.pathlock_transfer import PathLockGuard
from openviking.storage.viking_fs import LS_ALL_NODES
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
        # Sessions are listed in one pass. page_size now bounds how many
        # session tree locks and active-task snapshots are processed together.
        self._batch_size = page_size

    def _get_tracker(self) -> Any:
        return self._tracker if self._tracker is not None else get_task_tracker()

    async def clean(
        self,
        ctx: "RequestContext",
        cutoff_ms: int,
        stats: ScopeStats,
    ) -> None:
        session_root = canonical_session_root(ctx)
        candidates: list[tuple[str, str, Any]] = []
        async for session_id, session_uri, entry_mod_time in self._iter_session_entries(
            session_root, ctx
        ):
            stats.scanned += 1
            try:
                activity = await self._last_activity_ms(session_uri, entry_mod_time, ctx)
            except Exception as exc:
                self._record_error(stats, session_uri, exc)
                continue
            if activity is None or activity > cutoff_ms:
                stats.skipped += 1
                continue
            candidates.append((session_id, session_uri, entry_mod_time))

        for start in range(0, len(candidates), self._batch_size):
            await self._clean_batch(
                candidates[start : start + self._batch_size],
                ctx,
                cutoff_ms,
                stats,
            )

    async def _clean_batch(
        self,
        candidates: list[tuple[str, str, Any]],
        ctx: "RequestContext",
        cutoff_ms: int,
        stats: ScopeStats,
    ) -> None:
        agfs = self._viking_fs._async_agfs
        locked: list[tuple[str, str, Any, PathLockGuard]] = []
        try:
            for session_id, session_uri, entry_mod_time in candidates:
                path = self._viking_fs._uri_to_path(session_uri, ctx=ctx)
                guard = PathLockGuard(agfs)
                try:
                    await guard.acquire(lambda path=path: agfs.pathlock_acquire_tree(path))
                except LockAcquisitionError:
                    await guard.close()
                    stats.skipped += 1
                    continue
                except BaseException:
                    await guard.close()
                    raise
                locked.append((session_id, session_uri, entry_mod_time, guard))

            if not locked:
                return

            try:
                active_session_ids = await self._active_session_commit_ids(ctx)
            except Exception as exc:
                for _, session_uri, _, _ in locked:
                    self._record_error(stats, session_uri, exc)
                return

            for session_id, session_uri, entry_mod_time, guard in locked:
                try:
                    if active_session_ids is not None:
                        if session_id in active_session_ids:
                            stats.skipped += 1
                            continue
                    elif await self._get_tracker().has_running(
                        "session_commit",
                        session_id,
                        account_id=ctx.account_id,
                        user_id=ctx.user.user_id,
                    ):
                        stats.skipped += 1
                        continue

                    # Recheck under the tree lock: a message or archive may have
                    # landed between the initial scan and this batch's locks.
                    activity = await self._last_activity_ms(session_uri, entry_mod_time, ctx)
                    if activity is None or activity > cutoff_ms:
                        stats.skipped += 1
                        continue

                    try:
                        await self._sessions.delete(session_id, ctx, lease_ref=guard.lease)
                    except Exception as exc:
                        if is_storage_not_found(exc):
                            stats.skipped += 1
                            continue
                        raise
                    stats.deleted += 1
                except Exception as exc:
                    self._record_error(stats, session_uri, exc)
                finally:
                    await guard.close()
        finally:
            for _, _, _, guard in locked:
                await guard.close()

    async def _active_session_commit_ids(self, ctx: "RequestContext") -> Optional[set[str]]:
        tracker = self._get_tracker()
        list_tasks = getattr(tracker, "list_tasks", None)
        if not callable(list_tasks):
            # Lightweight/legacy trackers expose only per-resource has_running().
            return None
        tasks = await list_tasks(
            "session_commit",
            limit=None,
            account_id=ctx.account_id,
            user_id=ctx.user.user_id,
        )
        return {
            task.resource_id
            for task in tasks
            if task.resource_id and task.status in ACTIVE_TASK_STATUSES
        }

    @staticmethod
    def _record_error(stats: ScopeStats, session_uri: str, exc: Exception) -> None:
        stats.add_error(session_uri, str(exc) or type(exc).__name__)
        logger.info(
            "Session expiry target failed uri=%s error_type=%s",
            safe_uri_for_log(session_uri),
            type(exc).__name__,
        )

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
        try:
            page = await self._fs.ls(
                session_root,
                ctx=ctx,
                recursive=False,
                directories_only=True,
                sort_by="name",
                node_limit=LS_ALL_NODES,
                offset=0,
            )
        except Exception as exc:
            if is_storage_not_found(exc):
                return
            raise

        for entry in page.entries:
            name = entry.get("name")
            if not isinstance(name, str) or name in {".", ".."}:
                continue
            if not entry.get("isDir", entry.get("is_dir", False)):
                continue
            uri = entry.get("uri")
            if not isinstance(uri, str) or not uri:
                uri = f"{session_root.rstrip('/')}/{name}"
            yield name, uri, entry.get("modTime") or entry.get("mtime")
