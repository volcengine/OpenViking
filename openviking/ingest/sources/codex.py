# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Codex (OpenAI Codex CLI) adapter.

Logs: ``~/.codex/sessions/YYYY/MM/DD/rollout-<ts>-<uuid>.jsonl`` (append-only JSONL).
Records: ``{timestamp, type, payload}``. Conversation turns are
``type=="response_item" & payload.type=="message"`` with ``payload.role`` and
``payload.content[].text`` (``input_text`` / ``output_text``). ``role=="developer"``/
``"system"`` are dropped. Session id / cwd / provider come from the first
``session_meta`` record (the model name is not reliably per-message).
"""

from __future__ import annotations

import json
import re
import threading
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

from openviking.ingest.models import Cursor, NormalizedMessage, SessionRef
from openviking.ingest.registry import register_source
from openviking.ingest.sources.base import DEFAULT_READ_LIMIT, JsonlLogSource

_UUID_RE = re.compile(
    r"[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}"
)

# Codex writes these host-provided blocks as `role=="user"` before its first
# `turn_context`. Match the complete wrapper at line boundaries, mirroring
# `examples/agent-hook-plugin/hosts/codex/decode.mjs`.
_STARTUP_BLOCK_PATTERNS: Tuple[re.Pattern[str], ...] = (
    re.compile(
        r"<recommended_plugins>\r?\n"
        r"Here is a list of plugins that are available but not installed\.[\s\S]*?"
        r"\r?\n</recommended_plugins>"
    ),
    re.compile(
        r"# AGENTS\.md instructions(?: for [^\r\n]+)?\r?\n\r?\n"
        r"<INSTRUCTIONS>\r?\n[\s\S]*?\r?\n</INSTRUCTIONS>"
    ),
    re.compile(
        r"<environment_context>\r?\n"
        r"\s*<cwd>[^\r\n]*</cwd>\r?\n"
        r"\s*<shell>[^\r\n]*</shell>\r?\n"
        r"\s*<current_date>[^\r\n]*</current_date>\r?\n"
        r"\s*<timezone>[^\r\n]*</timezone>[\s\S]*?"
        r"</environment_context>"
    ),
)


def _strip_startup_blocks(text: str) -> str:
    matches: List[Tuple[int, int]] = []
    for pattern in _STARTUP_BLOCK_PATTERNS:
        for match in pattern.finditer(text):
            start, end = match.span()
            if start > 0 and not text[:start].endswith("\n"):
                continue
            if end < len(text) and not text[end:].startswith(("\n", "\r\n")):
                continue
            matches.append((start, end))
    if not matches:
        return text
    matches.sort()
    parts: List[str] = []
    cursor = 0
    for start, end in matches:
        if start < cursor:
            continue
        parts.append(text[cursor:start])
        cursor = end
    parts.append(text[cursor:])
    return "".join(parts).strip()


def _session_id_for_file(meta_id: Optional[str], path: Path) -> str:
    """Session id for a single rollout file.

    Codex keeps ``session_meta.id`` unchanged when a session is forked/continued, but
    writes the continuation to a *new* file whose name carries an extra UUID
    (``rollout-<ts>-<base-uuid>_<fork-uuid>.jsonl``). Using the shared id as the cursor
    key makes two files fight over one byte offset, and because the cursor also stores
    the inode, every poll then looks like log rotation and re-reads the file from the
    top. Append the extra UUID so each file owns its own cursor.
    """
    base = meta_id or path.stem
    uuids = _UUID_RE.findall(path.stem)
    extras = [u for u in uuids if u != base]
    if len(uuids) >= 2 and extras:
        return f"{base}_{extras[-1]}"
    return base


def _join_content(content: Any, *, strip_startup: bool = False) -> str:
    if not isinstance(content, list):
        return ""
    chunks: List[str] = []
    for block in content:
        if isinstance(block, dict) and block.get("type") in ("input_text", "output_text"):
            text = block.get("text")
            if isinstance(text, str):
                if strip_startup and block.get("type") == "input_text":
                    text = _strip_startup_blocks(text)
                if text.strip():
                    chunks.append(text.strip())
    return "\n".join(chunks).strip()


@register_source("codex")
class CodexSource(JsonlLogSource):
    file_glob = "*/*/*/rollout-*.jsonl"

    def __init__(self, *args: Any, **kwargs: Any) -> None:
        super().__init__(*args, **kwargs)
        self._state = threading.local()

    def _is_before_first_turn(self) -> bool:
        return getattr(self._state, "before_first_turn", True)

    def default_paths(self) -> List[Path]:
        return [Path.home() / ".codex" / "sessions"]

    @staticmethod
    def _has_turn_context_before(path: Path, offset: int) -> bool:
        if offset <= 0:
            return False
        try:
            with open(path, "rb") as f:
                remaining = offset
                while remaining > 0:
                    raw = f.readline(remaining)
                    if not raw:
                        break
                    remaining -= len(raw)
                    stripped = raw.strip()
                    if not stripped or b"turn_context" not in stripped:
                        continue
                    try:
                        if json.loads(stripped).get("type") == "turn_context":
                            return True
                    except ValueError:
                        continue
        except OSError:
            pass
        return False

    def read_messages(
        self, ref: SessionRef, cursor: Optional[Cursor], limit: int = DEFAULT_READ_LIMIT
    ) -> Tuple[List[NormalizedMessage], Cursor]:
        path = Path(ref.locator)
        start = int((cursor.value if cursor else {}).get("offset", 0))
        stored_inode = (cursor.value if cursor else {}).get("inode")
        try:
            st = path.stat()
            if (stored_inode is not None and stored_inode != st.st_ino) or start > st.st_size:
                start = 0
        except OSError:
            start = 0

        prev = self._is_before_first_turn()
        self._state.before_first_turn = not self._has_turn_context_before(path, start)
        try:
            return super().read_messages(ref, cursor, limit=limit)
        finally:
            self._state.before_first_turn = prev

    def session_ref_for_file(self, path: Path) -> SessionRef:
        meta = self._peek_session_meta(path)
        return SessionRef(
            harness=self.name,
            native_session_id=_session_id_for_file(meta.get("id"), path),
            locator=str(path),
            started_at=meta.get("timestamp"),
            meta={"model": meta.get("model_provider"), "cwd": meta.get("cwd")},
        )

    @staticmethod
    def _peek_session_meta(path: Path) -> Dict[str, Any]:
        try:
            with open(path, "rb") as f:
                for raw in f:
                    raw = raw.strip()
                    if not raw:
                        continue
                    obj = json.loads(raw)
                    if obj.get("type") == "session_meta":
                        return obj.get("payload", {}) or {}
        except (OSError, ValueError):
            pass
        return {}

    def parse_line(self, obj: Dict[str, Any], ref: SessionRef) -> List[NormalizedMessage]:
        rec_type = obj.get("type")
        if rec_type == "turn_context":
            self._state.before_first_turn = False
            return []
        if rec_type != "response_item":
            return []
        payload = obj.get("payload") or {}
        if payload.get("type") != "message":
            return []
        role = payload.get("role")
        if role not in ("user", "assistant"):
            return []  # drop developer/system boilerplate
        text = _join_content(
            payload.get("content"),
            strip_startup=(role == "user" and self._is_before_first_turn()),
        )
        if not text:
            return []

        model = ref.meta.get("model")
        peer = (
            self.assistant_peer(model)
            if role == "assistant"
            else self.user_peer(cwd=ref.meta.get("cwd"))
        )
        return [
            NormalizedMessage(
                role=role,
                text=text,
                created_at=obj.get("timestamp"),
                peer_id=peer,
                meta={"model": model, "cwd": ref.meta.get("cwd")},
            )
        ]
