# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Write retrieval hit counts back into ``active_count``.

``hotness_score`` reads ``active_count`` to classify cold / warm / hot, and
``GET /api/v1/stats/memories`` reports that distribution so operators can
decide what to archive. Nothing in the retrieval path ever incremented the
field: ingestion seeds it to ``0`` (``storage/ovpack/vectors.py``,
``storage/vector_migration.py``), and ``storage/index_action.py`` only declares
it *patchable*. Every record therefore stays at ``active_count == 0``, which
scores inside the warm band for any record written recently — so the same
symptom shows up twice: the distribution collapses to a single bucket, and the
API cannot tell "used every day" from "never used once".

This module closes that loop without putting a store write on the request path:

* hits are coalesced per ``(account, user, peer, uri)`` in a bounded buffer;
* one background timer flushes them through the same
  ``fetch_by_uri`` → ``get`` → ``upsert`` sequence ``update_search_tags``
  already uses, so the write shape is one the store already accepts;
* the flush runs on the event loop that served the retrieval
  (``asyncio.run_coroutine_threadsafe``), so no store client is touched from a
  foreign thread;
* every failure logs at debug level and drops the pending counts. Losing a
  counter increment is acceptable; failing a retrieval because a counter write
  failed is not.

Only records that already have a vector-index row are touched. A uri without a
row is skipped rather than created, so tracking can never resurrect a deleted
memory.
"""

from __future__ import annotations

import asyncio
import atexit
import threading
from typing import Any, Dict, Iterable, List, Optional, Tuple

from openviking.observability.log_safety import safe_uri_for_log
from openviking_cli.utils.logger import get_logger

logger = get_logger(__name__)

# How often pending counts are flushed to the store.
DEFAULT_FLUSH_INTERVAL_S: float = 10.0

# Upper bound on distinct uris held between flushes. Beyond it, the oldest
# pending entries are dropped rather than allowed to grow without limit: a
# burst of unique uris is not worth unbounded memory.
DEFAULT_MAX_PENDING_URIS: int = 2048

ContextKey = Tuple[str, str, str]


def _context_key(ctx: Any) -> ContextKey:
    """Group pending counts by the identity that may write the store."""
    user = getattr(ctx, "user", None)
    return (
        str(getattr(ctx, "account_id", "") or ""),
        str(getattr(user, "user_id", "") or ""),
        str(getattr(ctx, "actor_peer_id", "") or ""),
    )


class AccessTracker:
    """Coalesce retrieval hits and flush them into ``active_count``."""

    def __init__(
        self,
        store: Any,
        *,
        flush_interval_s: float = DEFAULT_FLUSH_INTERVAL_S,
        max_pending_uris: int = DEFAULT_MAX_PENDING_URIS,
    ) -> None:
        """Initialize the tracker.

        Args:
            store: The vector store manager used for the read/write round trip.
            flush_interval_s: Seconds between background flushes.
            max_pending_uris: Upper bound on distinct uris buffered between
                flushes.
        """
        self._store = store
        self._flush_interval_s = max(flush_interval_s, 0.1)
        self._max_pending_uris = max(max_pending_uris, 1)
        self._lock = threading.Lock()
        self._pending: Dict[ContextKey, Dict[str, int]] = {}
        self._contexts: Dict[ContextKey, Any] = {}
        self._timer: Optional[threading.Timer] = None
        self._loop: Optional[asyncio.AbstractEventLoop] = None
        self._pending_uris = 0
        self._dropped = 0

    # -- recording -------------------------------------------------------

    def record(self, matched: Iterable[Any], ctx: Any) -> None:
        """Record that ``matched`` contexts were served to a request.

        Called on the retrieval path, so it must stay non-blocking: it only
        touches an in-memory dict and arms a timer.

        Args:
            matched: Contexts returned to the caller (objects with ``uri``).
            ctx: Request context the retrieval ran under.
        """
        try:
            self._loop = asyncio.get_running_loop()
        except RuntimeError:
            # No loop means we are not on the retrieval path; nothing to track.
            return

        key = _context_key(ctx)
        added = 0
        with self._lock:
            bucket = self._pending.setdefault(key, {})
            for item in matched:
                uri = str(getattr(item, "uri", "") or "")
                if not uri:
                    continue
                if uri not in bucket and self._pending_uris >= self._max_pending_uris:
                    self._dropped += 1
                    continue
                if uri not in bucket:
                    self._pending_uris += 1
                bucket[uri] = bucket.get(uri, 0) + 1
                added += 1
            if added:
                self._contexts[key] = ctx
                self._arm_timer_locked()

    def _arm_timer_locked(self) -> None:
        if self._timer is not None:
            return
        timer = threading.Timer(self._flush_interval_s, self._on_timer)
        timer.daemon = True
        self._timer = timer
        timer.start()

    # -- flushing --------------------------------------------------------

    def _on_timer(self) -> None:
        """Timer callback: hand the batch to the serving loop."""
        with self._lock:
            self._timer = None
            batches = self._drain_locked()
        if not batches:
            return
        loop = self._loop
        if loop is None or loop.is_closed():
            logger.debug("access tracking dropped: serving loop is closed")
            return
        try:
            asyncio.run_coroutine_threadsafe(self._flush(batches), loop)
        except Exception as exc:  # noqa: BLE001
            logger.debug("access tracking flush not scheduled (%s)", type(exc).__name__)

    def _drain_locked(self) -> List[Tuple[Any, Dict[str, int]]]:
        """Take the pending batches and reset the buffer. Caller holds the lock."""
        batches: List[Tuple[Any, Dict[str, int]]] = []
        for key, bucket in self._pending.items():
            ctx = self._contexts.get(key)
            if ctx is not None and bucket:
                batches.append((ctx, dict(bucket)))
        if self._dropped:
            logger.debug("access tracking dropped %s uri(s) over buffer limit", self._dropped)
            self._dropped = 0
        self._pending.clear()
        self._contexts.clear()
        self._pending_uris = 0
        return batches

    async def _flush(self, batches: List[Tuple[Any, Dict[str, int]]]) -> None:
        """Apply pending increments. Never raises."""
        for ctx, bucket in batches:
            for uri, hits in bucket.items():
                try:
                    await self._bump(uri, hits, ctx)
                except Exception as exc:  # noqa: BLE001
                    logger.debug(
                        "access count bump skipped uri=%s error_type=%s",
                        safe_uri_for_log(uri),
                        type(exc).__name__,
                    )

    async def _bump(self, uri: str, hits: int, ctx: Any) -> None:
        """Add ``hits`` to one record's ``active_count``."""
        pointer = await self._store.fetch_by_uri(uri, ctx=ctx)
        if not pointer or not pointer.get("id"):
            return
        full = await self._store.get([str(pointer["id"])], ctx=ctx)
        if not full:
            return
        record = dict(full[0])
        record["active_count"] = int(record.get("active_count") or 0) + hits
        await self._store.upsert(record, ctx=ctx)

    # -- lifecycle -------------------------------------------------------

    def flush_now(self) -> int:
        """Cancel any armed timer and return how many batches are pending."""
        with self._lock:
            if self._timer is not None:
                self._timer.cancel()
                self._timer = None
            return len(self._drain_locked())

    async def flush(self) -> int:
        """Write pending counts now instead of waiting for the timer.

        Returns the number of batches applied. Used by tests and by callers that
        want a deterministic write point (for example before a stats read).
        """
        with self._lock:
            if self._timer is not None:
                self._timer.cancel()
                self._timer = None
            batches = self._drain_locked()
        if not batches:
            return 0
        await self._flush(batches)
        return len(batches)


_tracker: Optional[AccessTracker] = None
_tracker_lock = threading.Lock()


def get_access_tracker(store: Any) -> AccessTracker:
    """Return the process-wide tracker for ``store``, creating it if needed."""
    global _tracker
    if _tracker is None:
        with _tracker_lock:
            if _tracker is None:
                _tracker = AccessTracker(store)
    return _tracker


def reset_access_tracker() -> None:
    """Drop the singleton, cancelling any armed timer. Used by tests."""
    global _tracker
    with _tracker_lock:
        if _tracker is not None and _tracker._timer is not None:
            _tracker._timer.cancel()
            _tracker._timer = None
        _tracker = None


def record_access_hits(matched: Iterable[Any], *, ctx: Any, store: Any) -> None:
    """Record served contexts, if access tracking is enabled.

    Retrieval calls this after a result set is produced. The call is a no-op
    when ``retrieval.access_tracking_enabled`` is false, when the store is
    missing, or when there is no running event loop.
    """
    if store is None:
        return
    try:
        from openviking_cli.utils.config import get_openviking_config

        if not get_openviking_config().retrieval.access_tracking_enabled:
            return
    except Exception as exc:  # noqa: BLE001
        # A config read failing must not break retrieval; tracking is optional.
        logger.debug("access tracking disabled: config unavailable (%s)", type(exc).__name__)
        return
    get_access_tracker(store).record(matched, ctx)


atexit.register(reset_access_tracker)


__all__ = [
    "AccessTracker",
    "get_access_tracker",
    "record_access_hits",
    "reset_access_tracker",
]
