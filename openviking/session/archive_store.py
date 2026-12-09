# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Archive state and read helpers for OpenViking sessions.

A committed session archives older messages under
``<session_uri>/history/archive_NNN/``. Each archive directory carries its own
terminal marker (``.done`` / ``.failed.json``), an optional Working Memory
``.overview.md`` / ``.abstract.md`` sidecar, ``messages.jsonl`` raw content, and
``.meta.json`` bookkeeping.

``ArchiveStore`` centralizes every read-only derivation over that layout:
directory listing, terminal-state resolution, marker-driven state scanning,
coverage computation, and the individual sidecar readers. It holds no mutable
session state — only the filesystem handle, request context, and session URI —
so it can be composed by ``Session`` and exercised in isolation.
"""

import hashlib
import json
import re
import threading
from dataclasses import dataclass, field
from typing import Any, Dict, List, Literal, Optional
from weakref import WeakValueDictionary

from openviking.concurrency import AsyncSemaphore
from openviking.message import Message
from openviking.observability.log_safety import safe_uri_for_log
from openviking.pyagfs.exceptions import AGFSClientError, AGFSHTTPError, AGFSNotFoundError
from openviking.storage.abstract_overview import body_for_preview
from openviking.utils.tags import merge_search_tags, normalize_search_tags
from openviking.utils.token_estimation import estimate_text_tokens
from openviking_cli.exceptions import NotFoundError
from openviking_cli.utils import get_logger

logger = get_logger(__name__)

_LIST_PAGE = 1_000
_ARCHIVE_TAG_ROOT = re.compile(
    r"^(viking://user/[^/]+/sessions/[^/]+/history/archive_\d+)"
    r"(?:/(?:\.abstract\.md|\.overview\.md))?/?$"
)
_ARCHIVE_META_LOCKS: WeakValueDictionary = WeakValueDictionary()
_ARCHIVE_META_LOCKS_GUARD = threading.Lock()


def archive_tag_root(uri: str) -> Optional[str]:
    """The archive node whose root and summary sidecars share retrieval tags."""
    match = _ARCHIVE_TAG_ROOT.fullmatch(uri)
    return match.group(1) if match else None


def archive_metadata_lock(ctx: Any, archive_uri: str) -> AsyncSemaphore:
    """Coordinate summary, extraction and tag metadata writes across Session handles."""
    key = (ctx.account_id, archive_uri)
    with _ARCHIVE_META_LOCKS_GUARD:
        lock = _ARCHIVE_META_LOCKS.get(key)
        if lock is None:
            lock = AsyncSemaphore()
            _ARCHIVE_META_LOCKS[key] = lock
    return lock


async def _read_archive_metadata(
    viking_fs: Any, ctx: Any, archive_uri: str, *, strict: bool
) -> Dict[str, Any]:
    try:
        raw = await viking_fs.read_file(f"{archive_uri}/.meta.json", ctx=ctx)
        metadata = json.loads(raw)
        if not isinstance(metadata, dict):
            raise ValueError("Archive metadata must be an object")
        return metadata
    except Exception as exc:
        if strict and not is_storage_not_found(exc):
            raise
        return {}


async def merge_archive_metadata(
    viking_fs: Any,
    ctx: Any,
    archive_uri: str,
    updates: Any,
    *,
    strict: bool = False,
    lease_ref: Any = None,
) -> Dict[str, Any]:
    async with archive_metadata_lock(ctx, archive_uri):
        metadata = await _read_archive_metadata(viking_fs, ctx, archive_uri, strict=strict)
        metadata.update(updates(metadata) if callable(updates) else updates)
        await viking_fs.write_file(
            uri=f"{archive_uri}/.meta.json",
            content=json.dumps(metadata, ensure_ascii=False).encode("utf-8"),
            ctx=ctx,
            lease_ref=lease_ref,
        )
        return metadata


def _archive_tags(metadata: Dict[str, Any]) -> List[str]:
    tags = metadata.get("search_tags", [])
    if not isinstance(tags, list):
        raise ValueError("Archive search_tags must be a list")
    return normalize_search_tags(tags, discard_invalid=True)


async def read_archive_tags(viking_fs: Any, ctx: Any, archive_uri: str) -> List[str]:
    return _archive_tags(await _read_archive_metadata(viking_fs, ctx, archive_uri, strict=True))


async def update_archive_tags(
    viking_fs: Any,
    ctx: Any,
    archive_uri: str,
    tags: List[str],
    mode: str,
) -> None:
    def updates(metadata: Dict[str, Any]) -> Dict[str, Any]:
        existing = _archive_tags(metadata)
        return {
            "search_tags": merge_search_tags(existing, tags) if mode == "append" else list(tags)
        }

    await merge_archive_metadata(viking_fs, ctx, archive_uri, updates, strict=True)


class _ArchiveMessagesCorruptError(ValueError):
    """Raised when an archive messages file cannot be deserialized."""


def is_storage_not_found(exc: BaseException) -> bool:
    if isinstance(exc, AGFSClientError):
        return isinstance(exc, AGFSNotFoundError) or (
            isinstance(exc, AGFSHTTPError) and exc.status_code == 404
        )
    if isinstance(exc, (FileNotFoundError, NotFoundError)):
        nested = exc.__cause__ or exc.__context__
        return nested is None or is_storage_not_found(nested)
    return False


def extract_abstract_from_summary(summary: str) -> str:
    """Extract one-sentence overview from a structured summary."""
    if not summary:
        return ""

    match = re.search(r"^\*\*[^*]+\*\*:\s*(.+)$", summary, re.MULTILINE)
    if match:
        return match.group(1).strip()

    first_line = summary.split("\n")[0].strip()
    return first_line if first_line else ""


@dataclass
class ArchiveState:
    """Filesystem-derived state for one archive directory."""

    archive_id: str
    archive_uri: str
    index: int
    state: Literal["pending", "completed", "failed"]
    overview: str = ""
    done: Dict[str, Any] = field(default_factory=dict)
    failed: Dict[str, Any] = field(default_factory=dict)

    @property
    def coverage_start_index(self) -> int:
        raw = self.done.get("coverage_start_archive")
        if isinstance(raw, str):
            match = re.fullmatch(r"archive_(\d+)", raw)
            if match:
                return int(match.group(1))
        return self.index

    @property
    def coverage_end_index(self) -> int:
        raw = self.done.get("coverage_end_archive")
        if isinstance(raw, str):
            match = re.fullmatch(r"archive_(\d+)", raw)
            if match:
                return int(match.group(1))
        return self.index


class ArchiveStore:
    """Read-only view over a session's ``history/archive_NNN`` directories."""

    def __init__(self, viking_fs: Any, ctx: Any, session_uri: str):
        self._viking_fs = viking_fs
        self._ctx = ctx
        self._session_uri = session_uri

    # ------------------------------------------------------------------
    # Pure helpers (no I/O)
    # ------------------------------------------------------------------

    @staticmethod
    def normalize_done(done: Dict[str, Any]) -> Dict[str, Any]:
        """Read markers written before the WM switch was renamed."""
        normalized = dict(done)
        if "enable_working_memory" not in normalized and "working_memory_enabled" in normalized:
            normalized["enable_working_memory"] = normalized["working_memory_enabled"]
        normalized.pop("working_memory_enabled", None)
        return normalized

    @staticmethod
    def archive_index_from_uri(archive_uri: str) -> int:
        """Parse archive_NNN suffix into an integer index."""
        match = re.search(r"archive_(\d+)$", archive_uri.rstrip("/"))
        if not match:
            raise ValueError(f"Invalid archive URI: {archive_uri}")
        return int(match.group(1))

    @staticmethod
    def stable_deduplicate_messages(messages: List[Message]) -> List[Message]:
        """Stable-deduplicate crash/recovery overlaps by durable message id."""
        seen: set[str] = set()
        result: List[Message] = []
        for message in messages:
            if message.id in seen:
                continue
            seen.add(message.id)
            result.append(message)
        return result

    @staticmethod
    def covered_archive_ids(states: List[ArchiveState]) -> set[str]:
        """Return archives covered by an authoritative completion marker."""
        existing = {state.archive_id: state for state in states}
        covered: set[str] = set()
        for state in states:
            if state.state != "completed":
                continue
            start = max(
                1,
                min(state.coverage_start_index, state.coverage_end_index, state.index),
            )
            end = min(
                state.index,
                max(state.coverage_start_index, state.coverage_end_index),
            )
            for candidate in states:
                # A pending archive still has a live Phase 2 owner and is never
                # valid coverage input. Even malformed/manual range metadata
                # must not make its raw messages disappear.
                if start <= candidate.index <= end and candidate.state != "pending":
                    covered.add(candidate.archive_id)
            explicit = state.done.get("covered_failed_archives", [])
            if isinstance(explicit, list):
                covered.update(
                    archive_id
                    for archive_id in explicit
                    if isinstance(archive_id, str)
                    and archive_id in existing
                    and existing[archive_id].index <= state.index
                    and existing[archive_id].state == "failed"
                )
        return covered

    @staticmethod
    def merge_completed_memory_steps(
        target: Dict[str, set[str]],
        raw: Any,
    ) -> None:
        """Merge durable per-step message coverage from archive metadata."""
        if not isinstance(raw, dict):
            return
        for step, message_ids in raw.items():
            if not isinstance(step, str) or not step or not isinstance(message_ids, list):
                continue
            target.setdefault(step, set()).update(
                item for item in message_ids if isinstance(item, str) and item
            )

    @staticmethod
    def serialize_completed_memory_steps(
        completed: Dict[str, set[str]],
    ) -> Dict[str, List[str]]:
        return {step: sorted(message_ids) for step, message_ids in completed.items() if message_ids}

    # ------------------------------------------------------------------
    # Directory / marker reads
    # ------------------------------------------------------------------

    async def file_exists(self, archive_uri: str, file_name: str) -> bool:
        try:
            return await self._viking_fs.exists(f"{archive_uri}/{file_name}", ctx=self._ctx)
        except Exception:
            return False

    async def terminal_state(self, archive_uri: str) -> str:
        """Return ``completed``, ``failed``, or ``pending`` for one archive."""
        if not self._viking_fs:
            return "pending"
        for marker, state in ((".done", "completed"), (".failed.json", "failed")):
            try:
                if await self._viking_fs.exists(f"{archive_uri}/{marker}", ctx=self._ctx):
                    return state
            except Exception as exc:
                if is_storage_not_found(exc):
                    continue
                raise
        return "pending"

    async def list_refs(self) -> List[Dict[str, Any]]:
        """List archive refs sorted by archive index descending."""
        if not self._viking_fs:
            return []

        names: set[str] = set()
        offset = 0
        while True:
            try:
                page = await self._viking_fs.ls(
                    f"{self._session_uri}/history",
                    node_limit=_LIST_PAGE,
                    offset=offset,
                    ctx=self._ctx,
                )
            except Exception as exc:
                if is_storage_not_found(exc):
                    break
                raise
            before = len(names)
            names.update(item.get("name") if isinstance(item, dict) else item for item in page)
            if len(page) < _LIST_PAGE or len(names) == before:
                break
            offset += len(page)

        refs: List[Dict[str, Any]] = []
        for name in names:
            if not name or not name.startswith("archive_"):
                continue
            try:
                index = int(name.split("_")[1])
            except Exception:
                continue

            refs.append(
                {
                    "archive_id": name,
                    "archive_uri": f"{self._session_uri}/history/{name}",
                    "index": index,
                }
            )

        return sorted(refs, key=lambda item: item["index"], reverse=True)

    async def scan_states(self) -> List[ArchiveState]:
        """Derive every archive state exclusively from its directory markers."""
        states: List[ArchiveState] = []
        degraded_archives = 0
        refs = sorted(await self.list_refs(), key=lambda item: item["index"])
        for archive in refs:
            done_uri = f"{archive['archive_uri']}/.done"
            try:
                done_exists = await self._viking_fs.exists(done_uri, ctx=self._ctx)
            except Exception:
                done_exists = False
            done: Dict[str, Any] = {}
            if done_exists:
                try:
                    raw_done = await self._viking_fs.read_file(done_uri, ctx=self._ctx)
                    parsed_done = json.loads(raw_done or "{}")
                    if isinstance(parsed_done, dict):
                        done = self.normalize_done(parsed_done)
                except Exception as exc:
                    degraded_archives += 1
                    # Marker existence still means completion, but unreadable
                    # contents cannot extend coverage to earlier archives.
                    logger.debug(
                        "archive done marker unreadable uri=%s error_type=%s",
                        safe_uri_for_log(archive["archive_uri"]),
                        type(exc).__name__,
                        extra={"error_type": type(exc).__name__},
                    )

            if done_exists:
                # Only validate overview when Working Memory required one.
                # Otherwise leave overview empty here and let context assembly
                # lazy-load the newest terminal completed archive's overview.
                overview = ""
                if done.get("enable_working_memory") is True:
                    overview = await self.read_overview(archive["archive_uri"])
                    if not overview.strip():
                        degraded_archives += 1
                        # New markers distinguish an intentionally overview-less
                        # working_memory=false commit from a missing/corrupt
                        # required overview. The latter remains logically live and
                        # can be rolled forward by a later successful archive.
                        logger.debug(
                            "archive required overview unavailable uri=%s",
                            safe_uri_for_log(archive["archive_uri"]),
                        )
                        states.append(
                            ArchiveState(
                                archive_id=archive["archive_id"],
                                archive_uri=archive["archive_uri"],
                                index=archive["index"],
                                state="failed",
                                done=done,
                                failed={
                                    "stage": "archive_overview",
                                    "error": "required overview is missing or unreadable",
                                },
                            )
                        )
                        continue

                # working_memory=false legitimately writes .done without an
                # overview. Legacy markers lack the explicit flag, so retain
                # their established completed semantics for compatibility.
                states.append(
                    ArchiveState(
                        archive_id=archive["archive_id"],
                        archive_uri=archive["archive_uri"],
                        index=archive["index"],
                        state="completed",
                        overview=overview,
                        done=done,
                    )
                )
                continue

            failed: Dict[str, Any] = {}
            failed_uri = f"{archive['archive_uri']}/.failed.json"
            try:
                failed_exists = await self._viking_fs.exists(failed_uri, ctx=self._ctx)
            except Exception:
                failed_exists = False
            if failed_exists:
                try:
                    parsed_failed = json.loads(
                        await self._viking_fs.read_file(failed_uri, ctx=self._ctx) or "{}"
                    )
                    if isinstance(parsed_failed, dict):
                        failed = parsed_failed
                except Exception as exc:
                    degraded_archives += 1
                    logger.debug(
                        "archive failed marker unreadable uri=%s error_type=%s",
                        safe_uri_for_log(failed_uri),
                        type(exc).__name__,
                        extra={"error_type": type(exc).__name__},
                    )
            states.append(
                ArchiveState(
                    archive_id=archive["archive_id"],
                    archive_uri=archive["archive_uri"],
                    index=archive["index"],
                    state="failed" if failed_exists else "pending",
                    failed=failed,
                )
            )
        if degraded_archives:
            logger.info(
                "archive metadata scan degraded total=%d failed=%d",
                len(refs),
                degraded_archives,
                extra={"degraded": True, "total": len(refs), "failed": degraded_archives},
            )
        return states

    async def completed_refs(
        self,
        exclude_archive_uri: Optional[str] = None,
        before_archive_index: Optional[int] = None,
    ) -> List[Dict[str, Any]]:
        """Return completed archive refs sorted by archive index descending."""
        completed: List[Dict[str, Any]] = []
        exclude = exclude_archive_uri.rstrip("/") if exclude_archive_uri else None

        for state in reversed(await self.scan_states()):
            if exclude and state.archive_uri == exclude:
                continue
            if before_archive_index is not None and state.index >= before_archive_index:
                continue
            if state.state != "completed":
                continue
            completed.append(
                {
                    "archive_id": state.archive_id,
                    "archive_uri": state.archive_uri,
                    "index": state.index,
                    "context_reset": state.done.get("context_reset") is True,
                    "enable_working_memory": state.done.get("enable_working_memory"),
                }
            )

        return completed

    async def read_done(self, archive_uri: str) -> Dict[str, Any]:
        """Read completion metadata without changing the terminal boundary."""
        try:
            done = json.loads(
                await self._viking_fs.read_file(f"{archive_uri}/.done", ctx=self._ctx)
            )
        except Exception:
            return {}
        return self.normalize_done(done) if isinstance(done, dict) else {}

    async def is_context_reset_archive(self, archive_uri: str) -> bool:
        """Return True when the archive's ``.done`` marks a context reset boundary."""
        return (await self.read_done(archive_uri)).get("context_reset") is True

    # ------------------------------------------------------------------
    # Sidecar readers
    # ------------------------------------------------------------------

    async def read_overview(self, archive_uri: str) -> str:
        """Read archive overview text."""
        try:
            overview = await self._viking_fs.read_file(f"{archive_uri}/.overview.md", ctx=self._ctx)
        except Exception:
            return ""
        return body_for_preview(overview or "")

    async def read_abstract(self, archive_uri: str, overview: str = "") -> str:
        """Read archive abstract text, falling back to summary extraction."""
        try:
            abstract = await self._viking_fs.read_file(f"{archive_uri}/.abstract.md", ctx=self._ctx)
        except Exception:
            abstract = ""

        if abstract:
            return body_for_preview(abstract)

        if not overview:
            overview = await self.read_overview(archive_uri)
        return extract_abstract_from_summary(overview)

    async def read_overview_tokens(self, archive_uri: str, overview: str) -> int:
        """Read overview token estimate from archive metadata."""
        overview_tokens = estimate_text_tokens(overview)
        try:
            meta_content = await self._viking_fs.read_file(
                f"{archive_uri}/.meta.json", ctx=self._ctx
            )
            meta_tokens = int(json.loads(meta_content).get("overview_tokens", overview_tokens))
            overview_tokens = max(overview_tokens, meta_tokens)
        except Exception:
            pass
        return overview_tokens

    async def read_messages(self, archive_uri: str) -> List[Message]:
        """Read archived messages from one archive."""
        content = await self._viking_fs.read_file(f"{archive_uri}/messages.jsonl", ctx=self._ctx)

        messages: List[Message] = []
        for line in content.strip().split("\n"):
            if not line.strip():
                continue
            try:
                messages.append(Message.from_dict(json.loads(line)))
            except (json.JSONDecodeError, AttributeError, KeyError, TypeError, ValueError) as exc:
                raise _ArchiveMessagesCorruptError("invalid message record") from exc

        return messages

    async def messages_sha256(self, archive_uri: str) -> str:
        """Return the archive-time SHA-256 of ``messages.jsonl``.

        Archives written before the hash was persisted fall back to hashing the
        current bytes.
        """
        phase1 = (await self.read_meta(archive_uri)).get("phase1")
        persisted = phase1.get("messages_sha256") if isinstance(phase1, dict) else None
        if isinstance(persisted, str) and persisted:
            return persisted
        raw = await self._viking_fs.read_file(f"{archive_uri}/messages.jsonl", ctx=self._ctx)
        return hashlib.sha256(raw.encode("utf-8")).hexdigest()

    async def read_meta(self, archive_uri: str) -> Dict[str, Any]:
        try:
            content = await self._viking_fs.read_file(f"{archive_uri}/.meta.json", ctx=self._ctx)
            parsed = json.loads(content)
            return parsed if isinstance(parsed, dict) else {}
        except Exception:
            return {}

    # ------------------------------------------------------------------
    # Derived summaries
    # ------------------------------------------------------------------

    async def latest_completed_summary(
        self,
        exclude_archive_uri: Optional[str] = None,
        before_archive_index: Optional[int] = None,
    ) -> Optional[Dict[str, Any]]:
        """Return the newest readable completed archive summary."""
        for archive in await self.completed_refs(
            exclude_archive_uri,
            before_archive_index,
        ):
            if archive.get("context_reset"):
                break
            overview = await self.read_overview(archive["archive_uri"])
            if not overview:
                continue

            return {
                "archive_id": archive["archive_id"],
                "archive_uri": archive["archive_uri"],
                "overview": overview,
                "abstract": await self.read_abstract(archive["archive_uri"], overview),
                "overview_tokens": await self.read_overview_tokens(
                    archive["archive_uri"], overview
                ),
            }

        return None

    async def latest_completed_overview(
        self,
        exclude_archive_uri: Optional[str] = None,
        before_archive_index: Optional[int] = None,
    ) -> str:
        """Return the newest completed archive overview, skipping incomplete archives."""
        summary = await self.latest_completed_summary(
            exclude_archive_uri,
            before_archive_index,
        )
        return summary["overview"] if summary else ""

    async def uncovered_messages(
        self,
        states: Optional[List[ArchiveState]] = None,
    ) -> List[Message]:
        """Return pending/failed raw messages not covered by a completed archive.

        Kept as the RFC #3330 compatibility helper. Current context assembly
        and Phase 2 both skip failed archive raw messages.
        """
        states = states if states is not None else await self.scan_states()
        covered = self.covered_archive_ids(states)
        messages: List[Message] = []
        for state in states:
            if state.archive_id in covered or state.state == "completed":
                continue
            try:
                messages.extend(await self.read_messages(state.archive_uri))
            except Exception as exc:
                if not is_storage_not_found(exc):
                    raise
                logger.info(
                    "pending archive messages missing; skipping uri=%s",
                    safe_uri_for_log(state.archive_uri),
                )
        return self.stable_deduplicate_messages(messages)

    async def pending_messages(self) -> List[Message]:
        """Compatibility wrapper; uncovered includes pending and failed archives."""
        return await self.uncovered_messages()
