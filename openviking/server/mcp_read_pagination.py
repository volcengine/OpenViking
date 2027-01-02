# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Bounded, lossless, version-checked text pagination for the MCP ``read`` tool."""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import secrets
from dataclasses import dataclass
from typing import Any

from openviking.server.identity import RequestContext
from openviking.utils.token_estimation import estimate_text_tokens
from openviking_cli.exceptions import InvalidArgumentError, PermissionDeniedError

_CURSOR_VERSION = 1
_CURSOR_PREFIX = "v1"
_CURSOR_SIG_BYTES = 16
_PROCESS_CURSOR_SECRET = secrets.token_bytes(32)


@dataclass(frozen=True, slots=True)
class ReadCursor:
    """Validated continuation state decoded from an opaque MCP read cursor."""

    uri: str
    offset: int
    version: str
    raw: bool


def _b64url_encode(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def _b64url_decode(token: str) -> bytes:
    padding = "=" * (-len(token) % 4)
    return base64.urlsafe_b64decode(token + padding)


def compute_content_version(text: str) -> str:
    """Return an opaque version token derived from the exact authorized text."""
    digest = hashlib.sha256(text.encode("utf-8")).hexdigest()[:32]
    return f"sha256:{digest}"


def identity_scope_digest(ctx: RequestContext) -> str:
    """Bind a cursor to the caller's authorization-relevant identity and scope."""
    data_access = None
    if ctx.data_access is not None:
        data_access = {
            "owner_user_id": ctx.data_access.owner_user_id,
            "policy_hash": ctx.data_access.policy_hash,
            "request_root": ctx.data_access.request_root,
        }
    scope: dict[str, Any] = {
        "account_id": ctx.account_id,
        "user_id": ctx.user.user_id,
        "role": str(ctx.role),
        "group_ids": sorted(ctx.group_ids),
        "actor_peer_id": ctx.actor_peer_id,
        "from_oauth": ctx.from_oauth,
        "bypass_acl": ctx.bypass_acl,
        "data_access": data_access,
    }
    encoded = json.dumps(scope, ensure_ascii=False, separators=(",", ":"), sort_keys=True).encode(
        "utf-8"
    )
    return hashlib.sha256(encoded).hexdigest()[:32]


def encode_read_cursor(
    *,
    canonical_uri: str,
    offset: int,
    version: str,
    raw: bool,
    ctx: RequestContext,
    secret: bytes | None = None,
) -> str:
    """Encode and HMAC-sign a process-local, version-bound read cursor."""
    payload = {
        "v": _CURSOR_VERSION,
        "u": canonical_uri,
        "o": offset,
        "ver": version,
        "r": raw,
        "id": identity_scope_digest(ctx),
    }
    payload_bytes = json.dumps(
        payload, ensure_ascii=False, separators=(",", ":"), sort_keys=True
    ).encode("utf-8")
    key = _PROCESS_CURSOR_SECRET if secret is None else secret
    sig = hmac.new(key, payload_bytes, hashlib.sha256).digest()[:_CURSOR_SIG_BYTES]
    return f"{_CURSOR_PREFIX}.{_b64url_encode(payload_bytes)}.{_b64url_encode(sig)}"


def decode_read_cursor(
    cursor: str,
    *,
    canonical_uri: str,
    raw: bool,
    ctx: RequestContext,
    secret: bytes | None = None,
) -> ReadCursor:
    """Verify and decode a read cursor against the current request URI, mode, and caller."""
    if not isinstance(cursor, str) or not cursor.strip():
        raise InvalidArgumentError("cursor must be a non-empty string")
    parts = cursor.split(".")
    if len(parts) != 3 or parts[0] != _CURSOR_PREFIX:
        raise InvalidArgumentError(
            "Invalid or expired read cursor; restart the read without cursor."
        )
    try:
        payload_bytes = _b64url_decode(parts[1])
    except Exception as exc:
        raise InvalidArgumentError(
            "Invalid or expired read cursor; restart the read without cursor."
        ) from exc

    key = _PROCESS_CURSOR_SECRET if secret is None else secret
    expected_sig = _b64url_encode(
        hmac.new(key, payload_bytes, hashlib.sha256).digest()[:_CURSOR_SIG_BYTES]
    )
    if _b64url_encode(payload_bytes) != parts[1] or not hmac.compare_digest(parts[2], expected_sig):
        raise InvalidArgumentError(
            "Invalid or expired read cursor; restart the read without cursor."
        )

    try:
        payload = json.loads(payload_bytes.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise InvalidArgumentError(
            "Invalid or expired read cursor; restart the read without cursor."
        ) from exc

    if (
        not isinstance(payload, dict)
        or payload.get("v") != _CURSOR_VERSION
        or not isinstance(payload.get("u"), str)
        or not isinstance(payload.get("ver"), str)
        or not payload.get("ver")
        or not isinstance(payload.get("r"), bool)
        or not isinstance(payload.get("id"), str)
        or isinstance(payload.get("o"), bool)
        or not isinstance(payload.get("o"), int)
        or payload["o"] < 0
    ):
        raise InvalidArgumentError(
            "Invalid or expired read cursor; restart the read without cursor."
        )

    if not hmac.compare_digest(payload["id"], identity_scope_digest(ctx)):
        raise PermissionDeniedError(
            "Read cursor does not match the current caller identity or scope.",
            resource=canonical_uri,
        )

    if payload["u"] != canonical_uri:
        raise InvalidArgumentError(
            "Read cursor does not match the requested URI; restart the read without cursor."
        )

    if payload["r"] != raw:
        raise InvalidArgumentError(
            "Read cursor does not match the requested raw mode; restart the read without cursor."
        )

    return ReadCursor(
        uri=payload["u"],
        offset=payload["o"],
        version=payload["ver"],
        raw=payload["r"],
    )


def _serialize_page(
    *,
    canonical_uri: str,
    content: str,
    version: str,
    next_cursor: str | None,
) -> str:
    return json.dumps(
        {
            "uri": canonical_uri,
            "content": content,
            "version": version,
            "has_more": next_cursor is not None,
            "next_cursor": next_cursor,
        },
        ensure_ascii=False,
        separators=(",", ":"),
    )


def build_bounded_read_page(
    *,
    canonical_uri: str,
    text: str,
    max_tokens: int,
    offset: int,
    version: str,
    raw: bool,
    ctx: RequestContext,
    secret: bytes | None = None,
) -> str:
    """Return one serialized JSON page fitting ``estimate_text_tokens(page) <= max_tokens``."""
    if isinstance(max_tokens, bool) or not isinstance(max_tokens, int) or max_tokens < 1:
        raise InvalidArgumentError("max_tokens must be a positive integer")

    total_len = len(text)
    if offset < 0 or offset > total_len:
        raise InvalidArgumentError(
            "Read cursor offset is out of range; restart the read without cursor."
        )

    # Empty file (or exact EOF): return the terminal page if metadata fits.
    if offset == total_len:
        eof_page = _serialize_page(
            canonical_uri=canonical_uri,
            content="",
            version=version,
            next_cursor=None,
        )
        needed = estimate_text_tokens(eof_page)
        if needed > max_tokens:
            raise InvalidArgumentError(
                f"max_tokens={max_tokens} is too small to fit page metadata "
                f"(minimum required: {needed} tokens)."
            )
        return eof_page

    # Every code point contributes at least 1 quarter-token unit, so a slice longer
    # than max_tokens * 4 can never fit after JSON serialization.
    max_chars = max_tokens * 4
    remaining = total_len - offset

    if remaining <= max_chars:
        eof_page = _serialize_page(
            canonical_uri=canonical_uri,
            content=text[offset:],
            version=version,
            next_cursor=None,
        )
        if estimate_text_tokens(eof_page) <= max_tokens:
            return eof_page

    def _page_at(end: int) -> str:
        next_cursor = encode_read_cursor(
            canonical_uri=canonical_uri,
            offset=end,
            version=version,
            raw=raw,
            ctx=ctx,
            secret=secret,
        )
        return _serialize_page(
            canonical_uri=canonical_uri,
            content=text[offset:end],
            version=version,
            next_cursor=next_cursor,
        )

    # Ensure at least one Unicode code point can advance within the budget.
    first_page = _page_at(offset + 1)
    min_needed = estimate_text_tokens(first_page)
    if min_needed > max_tokens:
        raise InvalidArgumentError(
            f"max_tokens={max_tokens} is too small to fit page metadata and source text "
            f"(minimum required: {min_needed} tokens)."
        )

    lo = offset + 1
    hi = min(total_len - 1, offset + max_chars)
    best_page = first_page

    while lo <= hi:
        mid = (lo + hi) // 2
        candidate = _page_at(mid)
        if estimate_text_tokens(candidate) <= max_tokens:
            best_page = candidate
            lo = mid + 1
        else:
            hi = mid - 1

    return best_page
