# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Session title extraction and normalization helpers."""

from __future__ import annotations

import asyncio
import re
from typing import Any, List, Sequence

from openviking.message.part import TextPart
from openviking.prompts import render_prompt
from openviking.session.memory.utils.language import (
    resolve_output_language,
    strip_language_detection_noise,
)
from openviking.telemetry import bind_telemetry_stage
from openviking_cli.utils import get_logger

logger = get_logger(__name__)

_MAX_TITLE_CHARS = 80
_MAX_EXCERPT_CHARS = 2000
_MAX_MESSAGE_CHARS = 500
_MAX_EXCERPT_MESSAGES = 8
_MIN_USER_SIGNAL_CHARS = 4
_TITLE_GENERATION_TIMEOUT_SECONDS = 15.0
_TITLE_MAX_OUTPUT_TOKENS = 64

_NO_TITLE_SENTINELS = {"no_title", "none", "null", "n/a", "untitled"}
_SKIPPED_MESSAGE_KINDS = {"tool_transport", "checkpoint"}

# Strip common host/agent harness envelopes so injected setup blocks never
# become the extracted session title.
_HOST_ENVELOPE_BLOCK_RE = re.compile(
    r"<(?P<tag>system-reminder|environment_context|instructions|agents\.md|"
    r"local-command-[a-z0-9_-]+|command-name|command-args|user_context|"
    r"openviking[_-][a-z0-9_-]+)\b[^>]*>.*?</(?P=tag)>",
    re.IGNORECASE | re.DOTALL,
)
_TITLE_PREFIX_RE = re.compile(r"^(?:title|session\s*title|标题|会话标题)\s*[:：]\s*", re.IGNORECASE)
_LEADING_MARKDOWN_RE = re.compile(r"^(?:[#>*`-]+\s+)+")
_WHITESPACE_RE = re.compile(r"\s+")


def strip_title_noise(text: str) -> str:
    """Remove injected host wrappers and normalize whitespace for title extraction."""
    cleaned = _HOST_ENVELOPE_BLOCK_RE.sub(" ", str(text or ""))
    return _WHITESPACE_RE.sub(" ", cleaned).strip()


def normalize_session_title(raw: Any, *, max_chars: int = _MAX_TITLE_CHARS) -> str:
    """Normalize a raw title string into a clean single-line title or empty string."""
    if not isinstance(raw, str):
        return ""
    lines = [line.strip() for line in raw.replace("\r\n", "\n").split("\n") if line.strip()]
    if not lines:
        return ""
    candidate = _WHITESPACE_RE.sub(" ", lines[0]).strip()
    candidate = _LEADING_MARKDOWN_RE.sub("", candidate).strip()
    candidate = _TITLE_PREFIX_RE.sub("", candidate).strip()
    if len(candidate) >= 2 and candidate[0] == candidate[-1] and candidate[0] in {'"', "'", "`"}:
        candidate = candidate[1:-1].strip()
    if not candidate or candidate.lower() in _NO_TITLE_SENTINELS:
        return ""
    if len(candidate) > max_chars:
        candidate = candidate[:max_chars].rstrip()
    return candidate


def build_title_excerpt(messages: Sequence[Any]) -> tuple[str, str]:
    """Build a bounded natural-language conversation excerpt and detected language.

    Skips tool parts, context parts, and host-injected wrapper blocks. Returns
    ``("", "")`` when there is not enough substantive user content to derive a
    meaningful title.
    """
    excerpt_lines: List[str] = []
    user_signal_parts: List[str] = []
    total_chars = 0

    for msg in messages:
        role = getattr(msg, "role", "")
        if role not in ("user", "assistant"):
            continue
        if getattr(msg, "message_kind", None) in _SKIPPED_MESSAGE_KINDS:
            continue

        text_chunks: List[str] = []
        for part in getattr(msg, "parts", []) or []:
            if isinstance(part, TextPart) and part.text:
                cleaned = strip_title_noise(part.text)
                if cleaned:
                    text_chunks.append(cleaned)
        if not text_chunks:
            continue

        joined = _WHITESPACE_RE.sub(" ", " ".join(text_chunks)).strip()
        if not joined:
            continue
        if len(joined) > _MAX_MESSAGE_CHARS:
            joined = joined[:_MAX_MESSAGE_CHARS].rstrip() + "..."

        if role == "user":
            user_signal_parts.append(joined)

        line = f"{role}: {joined}"
        if total_chars + len(line) > _MAX_EXCERPT_CHARS:
            remaining = _MAX_EXCERPT_CHARS - total_chars
            if remaining < 32:
                break
            line = line[:remaining].rstrip() + "..."
        excerpt_lines.append(line)
        total_chars += len(line) + 1
        if len(excerpt_lines) >= _MAX_EXCERPT_MESSAGES:
            break

    user_signal = "".join(
        strip_language_detection_noise(part) for part in user_signal_parts
    ).strip()
    if len(_WHITESPACE_RE.sub("", user_signal)) < _MIN_USER_SIGNAL_CHARS:
        return "", ""

    try:
        language = resolve_output_language("\n".join(user_signal_parts))
    except Exception:
        language = "en"
    return "\n".join(excerpt_lines), language


async def extract_session_title(
    messages: Sequence[Any],
    vlm: Any,
    *,
    timeout_seconds: float = _TITLE_GENERATION_TIMEOUT_SECONDS,
) -> str:
    """Extract a short title from session messages; never raises on failure."""
    if vlm is None:
        return ""
    is_available = getattr(vlm, "is_available", None)
    if callable(is_available) and not is_available():
        return ""

    try:
        excerpt, output_language = build_title_excerpt(messages)
        if not excerpt:
            return ""
        prompt = render_prompt(
            "compression.session_title",
            {
                "messages": excerpt,
                "output_language": output_language or "en",
            },
        )
        with bind_telemetry_stage("session_title"):
            raw = await asyncio.wait_for(
                vlm.get_completion_async(
                    prompt=prompt,
                    max_tokens=_TITLE_MAX_OUTPUT_TOKENS,
                ),
                timeout=timeout_seconds,
            )
        return normalize_session_title(raw)
    except Exception as exc:
        logger.info(
            "session title extraction failed; continuing archive error_type=%s",
            type(exc).__name__,
            extra={"degraded": True, "error_type": type(exc).__name__},
        )
        return ""
