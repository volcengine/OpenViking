# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Cross-turn dedup ledger.

Recording served URIs on the server means every harness plugin inherits
cross-turn dedup for free, and the server knows which tier each URI was served
at. The ledger is bookkeeping: it is written raw so it never enters semantic
processing, and any failure degrades to "no dedup" rather than failing recall.
"""

from __future__ import annotations

import json
from typing import Any, Dict, Iterable, Optional, Set

from openviking.server.identity import RequestContext
from openviking_cli.exceptions import NotFoundError
from openviking_cli.utils.logger import get_logger

logger = get_logger(__name__)

LEDGER_FILENAME = ".recall_log.json"
LEDGER_VERSION = 1
MAX_LEDGER_URIS = 500
_WRITE_LOCK_TIMEOUT_SECONDS = 2.0


def _non_negative_int(value: Any) -> Optional[int]:
    if isinstance(value, bool):
        return None
    try:
        parsed = int(value)
    except (TypeError, ValueError, OverflowError):
        return None
    return parsed if parsed >= 0 else None


def _record_turn(record: Any) -> Optional[int]:
    """Turn a stored record was written at, or ``None`` when it is unusable.

    The ledger is a file on disk: a half-written or hand-edited record must
    degrade to "no dedup for that URI", never fail the request that reads it.
    """
    if not isinstance(record, dict):
        return None
    return _non_negative_int(record.get("turn", 0))


def _stored_entries(data: Any) -> Dict[str, Any]:
    if not isinstance(data, dict):
        return {}
    entries = data.get("entries")
    return entries if isinstance(entries, dict) else {}


def _persisted_turn(data: Any) -> Optional[int]:
    """Highest persisted recall turn across ``updated_turn`` and stored entries."""
    if not isinstance(data, dict):
        return None
    stored = _non_negative_int(data.get("updated_turn"))
    turns = [
        turn
        for turn in (
            stored,
            *(_record_turn(record) for record in _stored_entries(data).values()),
        )
        if turn is not None
    ]
    return max(turns) if turns else None


def _next_turn(data: Dict[str, Any]) -> int:
    """Advance the session recall clock by one from the persisted ledger."""
    return (_persisted_turn(data) or 0) + 1


class RecallLedger:
    """Recall-distance cooldown over URIs already served in this session."""

    def __init__(
        self,
        *,
        service: Any,
        ctx: RequestContext,
        session_uri: str,
        turn: int,
        dedup_turns: int,
        data: Optional[Dict[str, Any]] = None,
        status: str = "ok",
    ) -> None:
        self._service = service
        self._ctx = ctx
        self._uri = f"{session_uri.rstrip('/')}/{LEDGER_FILENAME}"
        self._turn = turn
        self._dedup_turns = max(0, int(dedup_turns))
        self._data = data or {}
        self.status = status

    @classmethod
    async def load(
        cls,
        *,
        service: Any,
        ctx: RequestContext,
        session: Any,
        dedup_turns: int,
    ) -> Optional["RecallLedger"]:
        """Load the ledger, or return ``None`` when dedup cannot apply."""
        if dedup_turns <= 0 or session is None:
            return None
        session_uri = str(getattr(session, "uri", "") or "")
        viking_fs = getattr(service, "viking_fs", None)
        if not session_uri or viking_fs is None:
            return None

        ledger = cls(
            service=service,
            ctx=ctx,
            session_uri=session_uri,
            turn=1,
            dedup_turns=dedup_turns,
        )
        try:
            raw = await viking_fs.read_file(ledger._uri, ctx=ctx)
            parsed = json.loads(raw) if raw else {}
            if not isinstance(parsed, dict):
                raise ValueError("recall ledger root must be a JSON object")
            ledger._data = parsed
            ledger._turn = _next_turn(parsed)
            ledger.status = "ok"
        except (FileNotFoundError, NotFoundError) as exc:
            logger.debug(
                "recall ledger unavailable; starting empty error_type=%s",
                type(exc).__name__,
                extra={"degraded": False, "error_type": type(exc).__name__},
            )
            ledger._data = {}
            ledger._turn = 1
            ledger.status = "new"
        except Exception as exc:
            logger.info(
                "recall ledger unavailable; continuing stateless error_type=%s",
                type(exc).__name__,
                extra={"degraded": True, "error_type": type(exc).__name__},
            )
            ledger._data = {}
            ledger._turn = 0
            ledger.status = "read_failed"
        return ledger

    @property
    def turn(self) -> int:
        return self._turn

    def _entries(self) -> Dict[str, Any]:
        return _stored_entries(self._data)

    def cooled_uris(self) -> Set[str]:
        """URIs served with content within the last ``dedup_turns`` recalls."""
        cooled: Set[str] = set()
        for uri, record in self._entries().items():
            served_turn = _record_turn(record)
            if served_turn is None or served_turn > self._turn:
                continue
            if record.get("detail") == "uri":
                # A bare URI carried no content, so the next recall is free to
                # serve it again — the entry lost to budget pressure, not to
                # the reader having already seen it.
                continue
            if self._turn - served_turn <= self._dedup_turns:
                cooled.add(str(uri))
        return cooled

    async def _read_latest(self, viking_fs: Any) -> Dict[str, Any]:
        try:
            raw = await viking_fs.read_file(self._uri, ctx=self._ctx)
        except (FileNotFoundError, NotFoundError):
            return {}
        if not raw:
            return {}
        parsed = json.loads(raw)
        if not isinstance(parsed, dict):
            raise ValueError("recall ledger root must be a JSON object")
        return parsed

    def _keeps_existing_cooldown(
        self,
        existing: Any,
        new_detail: str,
        write_turn: int,
    ) -> bool:
        if not isinstance(existing, dict) or new_detail != "uri":
            return False
        if existing.get("detail") in (None, "", "uri"):
            return False
        previous_turn = _record_turn(existing)
        return previous_turn is not None and 0 <= write_turn - previous_turn <= self._dedup_turns

    def _build_payload(
        self,
        latest: Dict[str, Any],
        served_items: list[tuple[str, str]],
    ) -> Optional[Dict[str, Any]]:
        latest_entries = _stored_entries(latest)
        latest_turn = _persisted_turn(latest)
        if not served_items:
            if not latest_entries:
                return None
            if latest_turn is not None and latest_turn >= self._turn:
                self._turn = latest_turn
                return None

        write_turn = max(self._turn, latest_turn or 0)
        self._turn = write_turn

        stored = dict(latest_entries)
        for uri, detail in served_items:
            existing = stored.get(uri)
            if self._keeps_existing_cooldown(existing, detail, write_turn):
                continue
            stored[uri] = {"turn": write_turn, "detail": detail}

        keep_from = write_turn - (self._dedup_turns * 4)
        turns = {uri: _record_turn(record) for uri, record in stored.items()}
        pruned = {
            uri: record
            for uri, record in stored.items()
            if (served_turn := turns[uri]) is not None and keep_from <= served_turn <= write_turn
        }
        if len(pruned) > MAX_LEDGER_URIS:
            ordered = sorted(pruned.items(), key=lambda item: turns[item[0]] or 0, reverse=True)
            pruned = dict(ordered[:MAX_LEDGER_URIS])

        return {
            "version": LEDGER_VERSION,
            "updated_turn": write_turn,
            "entries": pruned,
        }

    async def record(self, entries: Iterable[Any]) -> None:
        """Persist the recall clock and served URIs; failures are non-fatal."""
        if self.status == "read_failed":
            return
        viking_fs = getattr(self._service, "viking_fs", None)
        if viking_fs is None:
            return
        served_items = [
            (uri, getattr(entry, "detail", ""))
            for entry in entries
            if (uri := str(getattr(entry, "uri", "") or ""))
        ]
        if not served_items and not self._entries():
            return

        uri_to_path = getattr(viking_fs, "_uri_to_path", None)
        agfs = getattr(viking_fs, "_async_agfs", None)
        acquire = getattr(agfs, "pathlock_acquire_exact", None)
        release = getattr(agfs, "pathlock_release", None)

        lease: Optional[Dict[str, Any]] = None
        try:
            if callable(uri_to_path) and callable(acquire) and callable(release):
                path = uri_to_path(self._uri, ctx=self._ctx)
                lease = await acquire(path, timeout_secs=_WRITE_LOCK_TIMEOUT_SECONDS)
            try:
                latest = await self._read_latest(viking_fs)
                payload = self._build_payload(latest, served_items)
                if payload is None:
                    return
                write_kwargs: Dict[str, Any] = {
                    "uri": self._uri,
                    "content": json.dumps(payload, ensure_ascii=False),
                    "ctx": self._ctx,
                }
                if lease is not None:
                    write_kwargs["lease_ref"] = lease
                await viking_fs.write_file(**write_kwargs)
                self._data = payload
            finally:
                if lease is not None and callable(release):
                    await release(lease)
        except Exception as exc:
            logger.info(
                "recall ledger write failed; continuing without persisted dedup error_type=%s",
                type(exc).__name__,
                extra={"degraded": True, "error_type": type(exc).__name__},
            )
            self.status = "write_failed"
