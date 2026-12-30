# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""HTTP Metastore adapter for live context mount records."""

from __future__ import annotations

from typing import Any

from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.kdf.hkdf import HKDF

from openviking.server.identity import RequestContext
from openviking.storage.internal_http import (
    InternalServiceError,
    InternalStoreHTTP,
    Route,
    WireModel,
)
from openviking.storage.live_context_mount_store import (
    LiveContextMountRecord,
    LiveContextMountStore,
)
from openviking_cli.exceptions import OpenVikingError
from openviking_cli.utils.config.http_store_config import decode_store_key
from openviking_cli.utils.config.meta_store_config import HTTPMetaStoreParams


class Account(WireModel):
    account_id: str


class Node(Account):
    node_uri: str


class Selection(Account):
    tools_roots: tuple[str, ...]
    mcp_name: str | None
    tool_name: str | None
    node_uri: str | None
    offset: int = 0
    limit: int | None = None


class Write(Account):
    record: LiveContextMountRecord


class Removal(Node):
    recursive: bool


class Restore(Account):
    records: list[LiveContextMountRecord]
    scopes: list[str]


_BASE = "/api/v1/inner/live-context-mounts"
_FIELDS = ("args_json", "data")
_GET = Route(f"{_BASE}/get", Node, LiveContextMountRecord | None, response_secrets=_FIELDS)
_LIST = Route(
    f"{_BASE}/list",
    Selection,
    list[LiveContextMountRecord],
    response_secrets=tuple(f"*.{f}" for f in _FIELDS),
)
_SNAPSHOT = Route(
    f"{_BASE}/snapshot",
    Account,
    list[LiveContextMountRecord],
    response_secrets=_LIST.response_secrets,
)
_UPSERT = Route(f"{_BASE}/upsert", Write, type(None), True, tuple(f"record.{f}" for f in _FIELDS))
_REMOVE = Route(f"{_BASE}/remove", Removal, type(None), True)
_RESTORE = Route(
    f"{_BASE}/restore-snapshot", Restore, type(None), True, tuple(f"records.*.{f}" for f in _FIELDS)
)


class HTTPLiveContextMountStore(LiveContextMountStore):
    def __init__(self, client: InternalStoreHTTP) -> None:
        super().__init__()
        self._client = client

    @classmethod
    def from_config(cls, params: dict[str, Any]) -> "HTTPLiveContextMountStore":
        endpoint = HTTPMetaStoreParams.model_validate(params)
        key = HKDF(
            algorithm=hashes.SHA256(),
            length=32,
            salt=None,
            info=b"openviking:meta-store:live-context-fields:v1",
        ).derive(decode_store_key(endpoint.encryption_key, "encryption_key", altchars=b"-_"))
        return cls(InternalStoreHTTP(endpoint, field_key=key))

    async def load(self) -> None:
        await self._client.load()

    async def close(self) -> None:
        await self._client.close()

    async def _call(self, route: Route, request: Account, uri: str | None = None) -> Any:
        try:
            return await self._client.request(route, request)
        except InternalServiceError as exc:
            op = route.path.rsplit("/", 1)[1]
            details = {"operation": op, "service_error": exc.code, "status": exc.status_code}
            if uri is not None:
                details["node_uri"] = uri
            message = f"Live context mount {op} failed: {exc.code}"
            if exc.status_code is not None:
                message += f" (HTTP {exc.status_code})"
            if exc.outcome_unknown:
                details["reconciliation_required"] = True
                message += "; metadata write outcome unknown"
            raise OpenVikingError(message, code="PROCESSING_ERROR", details=details) from exc

    async def get(self, uri: str, ctx: RequestContext) -> LiveContextMountRecord | None:
        return await self._call(_GET, Node(account_id=ctx.account_id, node_uri=uri), uri)

    async def list(
        self,
        ctx: RequestContext,
        *,
        tools_roots: tuple[str, ...],
        mcp_name: str | None = None,
        tool_name: str | None = None,
        node_uri: str | None = None,
        offset: int = 0,
        limit: int | None = None,
    ) -> list[LiveContextMountRecord]:
        if not tools_roots:
            return []
        rows = await self._call(
            _LIST,
            Selection(
                account_id=ctx.account_id,
                tools_roots=tools_roots,
                mcp_name=mcp_name,
                tool_name=tool_name,
                node_uri=node_uri,
                offset=offset,
                limit=limit,
            ),
            node_uri,
        )
        if limit is not None and len(rows) > limit:
            raise OpenVikingError(
                "Mount metastore exceeded the requested limit", code="PROCESSING_ERROR"
            )
        return rows

    async def upsert(self, record: LiveContextMountRecord, ctx: RequestContext) -> None:
        await self._call(_UPSERT, Write(account_id=ctx.account_id, record=record), record.node_uri)

    async def remove(self, uri: str, ctx: RequestContext, *, recursive: bool) -> None:
        await self._call(
            _REMOVE, Removal(account_id=ctx.account_id, node_uri=uri, recursive=recursive), uri
        )

    async def snapshot(self, ctx: RequestContext) -> list[LiveContextMountRecord]:
        return await self._call(_SNAPSHOT, Account(account_id=ctx.account_id))

    async def restore_snapshot(
        self, records: list[LiveContextMountRecord], scopes: list[str], ctx: RequestContext
    ) -> None:
        await self._call(
            _RESTORE, Restore(account_id=ctx.account_id, records=records, scopes=scopes)
        )
