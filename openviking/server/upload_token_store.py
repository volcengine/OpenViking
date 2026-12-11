# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""In-memory store for short-lived upload tokens used by the MCP progressive upload flow.

Issued by the MCP ``add_resource`` tool when a caller passes a local-file path; consumed by
``POST /api/v1/resources/temp_upload`` when the request carries a ``?token=`` instead of an
API key. Tokens are 10-character base62 strings indexed in a process-local dict — no signing
key, no on-disk state, no replay-set bookkeeping. ``dict.pop`` doubles as the
consume-and-burn primitive.

The token carries the identity bound at issue time (account/user/role and OAuth origin),
the caller's actor peer scope (``actor_peer_id``), and the business params
(``to``/``parent``/``reason``/``parse_mode``) so the server can
finish ingestion automatically once the file lands — the caller does not re-invoke
``add_resource``, and the ingest keeps the original peer scope. Tokens minted by the MCP
``add_skill`` tool carry ``kind="skill"`` plus the skill install params instead, and the upload
is installed as skills rather than ingested as a resource. The ``temp_file_id`` is minted by
:class:`openviking.server.temp_upload_store.TempUploadStore` at upload time, so the token
does not pre-bind a filename and the upload can flow through either the local or shared
TempUploadStore mode without a side-channel.

``download_token_store`` is a separate instance used by the MCP ``download`` tool: its tokens
carry the resolved ``uri`` of one file and are consumed by ``GET /api/v1/content/download``.
Keeping the two stores apart means an upload token can never be redeemed for a download, or
the reverse.

Single-worker only: tokens are lost on restart and not shared across uvicorn workers.
Multi-worker deployments should rely on the shared-mode TempUploadStore for the actual
file payload; only the brief upload-token handshake is process-local.
"""

from __future__ import annotations

import secrets
import string
import time
from dataclasses import dataclass
from typing import Optional, Tuple

from openviking.resource.processing_mode import DEFAULT_PROCESSING_MODE, ProcessingMode
from openviking.server.identity import Role
from openviking.storage.acl import AclSpec

_TOKEN_ALPHABET = string.ascii_letters + string.digits  # base62
_TOKEN_LENGTH = 10


class UploadTokenError(Exception):
    """Raised when an upload token is unknown or expired."""


@dataclass(frozen=True)
class _TokenInfo:
    account_id: str
    user_id: str
    role: Role
    to: str
    parent: str
    reason: str
    actor_peer_id: str
    processing_mode: ProcessingMode
    tags: Optional[list[str]]
    tag_mode: str
    parse_mode: str
    expires_at: float
    kind: str = "resource"
    skill_target_uri: str = ""
    skill_names: Optional[list[str]] = None
    list_only: bool = False
    acl: AclSpec | None = None
    from_oauth: bool = False
    uri: str = ""
    as_item: bool = False
    item_attrs: Optional[dict[str, str]] = None


@dataclass(frozen=True)
class ConsumedUploadToken:
    """Identity and business params bound to an upload token, returned by ``consume``."""

    account_id: str
    user_id: str
    role: Role
    to: str
    reason: str
    actor_peer_id: str
    parent: str = ""
    processing_mode: ProcessingMode = DEFAULT_PROCESSING_MODE
    tags: Optional[list[str]] = None
    tag_mode: str = "replace"
    parse_mode: str = "default"
    kind: str = "resource"
    skill_target_uri: str = ""
    skill_names: Optional[list[str]] = None
    list_only: bool = False
    acl: AclSpec | None = None
    from_oauth: bool = False
    uri: str = ""
    as_item: bool = False
    item_attrs: Optional[dict[str, str]] = None


class UploadTokenStore:
    def __init__(self) -> None:
        self._store: dict[str, _TokenInfo] = {}

    def issue(
        self,
        account_id: str,
        user_id: str,
        ttl_seconds: int,
        *,
        role: Role,
        to: str = "",
        parent: str = "",
        reason: str = "",
        actor_peer_id: str = "",
        processing_mode: ProcessingMode = DEFAULT_PROCESSING_MODE,
        tags: Optional[list[str]] = None,
        tag_mode: str = "replace",
        parse_mode: str = "default",
        kind: str = "resource",
        skill_target_uri: str = "",
        skill_names: Optional[list[str]] = None,
        list_only: bool = False,
        acl: AclSpec | None = None,
        from_oauth: bool = False,
        uri: str = "",
        as_item: bool = False,
        item_attrs: Optional[dict[str, str]] = None,
    ) -> Tuple[str, float]:
        """Mint a fresh token bound to the caller identity and ingestion parameters.

        ``actor_peer_id`` is captured from the minting request's context so server-side
        auto-ingest keeps the caller's peer scope (reason-memory routing) — it is NOT taken
        from the later upload request's headers, which could be spoofed. Returns
        (token, expires_at).
        """
        self._purge_expired()
        expires_at = time.time() + max(1, ttl_seconds)
        info = _TokenInfo(
            account_id,
            user_id,
            role,
            to,
            parent,
            reason,
            actor_peer_id,
            processing_mode,
            tags,
            tag_mode,
            parse_mode,
            expires_at,
            kind,
            skill_target_uri,
            skill_names,
            list_only,
            acl,
            from_oauth,
            uri,
            as_item,
            dict(item_attrs) if item_attrs is not None else None,
        )
        for _ in range(8):
            token = "".join(secrets.choice(_TOKEN_ALPHABET) for _ in range(_TOKEN_LENGTH))
            if token not in self._store:
                self._store[token] = info
                return token, expires_at
        raise RuntimeError("upload_token_store: failed to mint a unique token after 8 attempts")

    def consume(self, token: str) -> ConsumedUploadToken:
        """Pop the token and validate it. Returns the bound identity + business params."""
        if not token:
            raise UploadTokenError("missing upload token")
        info = self._store.pop(token, None)
        if info is None:
            raise UploadTokenError("unknown or already-consumed upload token")
        return self._consume_info(info)

    def validate(self, token: str) -> ConsumedUploadToken:
        """Validate a token without consuming it.

        The auth dependency runs before FastAPI reports request-body errors, so
        popping there would let a malformed request burn the single-use
        capability. The handler consumes the token once the request is
        accepted.
        """
        if not token:
            raise UploadTokenError("missing upload token")
        info = self._store.get(token)
        if info is None:
            raise UploadTokenError("unknown or already-consumed upload token")
        return self._consume_info(info)

    @staticmethod
    def _consume_info(info: _TokenInfo) -> ConsumedUploadToken:
        if info.expires_at < time.time():
            raise UploadTokenError("upload token expired")
        return ConsumedUploadToken(
            account_id=info.account_id,
            user_id=info.user_id,
            role=info.role,
            to=info.to,
            parent=info.parent,
            reason=info.reason,
            actor_peer_id=info.actor_peer_id,
            processing_mode=info.processing_mode,
            tags=info.tags,
            tag_mode=info.tag_mode,
            parse_mode=info.parse_mode,
            kind=info.kind,
            skill_target_uri=info.skill_target_uri,
            skill_names=info.skill_names,
            list_only=info.list_only,
            acl=info.acl,
            from_oauth=info.from_oauth,
            uri=info.uri,
            as_item=info.as_item,
            item_attrs=dict(info.item_attrs) if info.item_attrs is not None else None,
        )

    def peek(self, token: str) -> Optional[_TokenInfo]:
        """Read a token without consuming. Test helper only."""
        return self._store.get(token)

    def clear(self) -> None:
        """Reset state. Test helper only."""
        self._store.clear()

    def _purge_expired(self) -> None:
        now = time.time()
        for token, info in list(self._store.items()):
            if info.expires_at < now:
                self._store.pop(token, None)


upload_token_store = UploadTokenStore()
download_token_store = UploadTokenStore()
