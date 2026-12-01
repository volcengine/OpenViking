# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Persistent live context mount metadata, independent of application services."""

from __future__ import annotations

import asyncio
import sqlite3
import tempfile
from contextlib import asynccontextmanager
from dataclasses import astuple, dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import AsyncIterator

from openviking.core.uri_validation import validate_request_viking_uri
from openviking.pyagfs import AGFSNotFoundError
from openviking.server.identity import RequestContext
from openviking.storage.viking_fs import VikingFS
from openviking_cli.exceptions import InvalidArgumentError, NotInitializedError, OpenVikingError

_SCHEMA = """
CREATE TABLE IF NOT EXISTS live_context_nodes (
    node_uri TEXT PRIMARY KEY,
    mcp_name TEXT NOT NULL,
    tool_name TEXT NOT NULL,
    tool_uri TEXT NOT NULL,
    input_revision TEXT NOT NULL,
    args_json TEXT NOT NULL,
    data TEXT NOT NULL,
    created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_live_context_nodes_tool
ON live_context_nodes (mcp_name, tool_name);
"""
_UPSERT = """
INSERT INTO live_context_nodes (
    node_uri, mcp_name, tool_name, tool_uri, input_revision, args_json, data, created_at
) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(node_uri) DO UPDATE SET
    mcp_name = excluded.mcp_name,
    tool_name = excluded.tool_name,
    tool_uri = excluded.tool_uri,
    input_revision = excluded.input_revision,
    args_json = excluded.args_json,
    data = excluded.data,
    created_at = excluded.created_at
"""


@dataclass(frozen=True, slots=True)
class LiveContextMountRecord:
    node_uri: str
    mcp_name: str
    tool_name: str
    tool_uri: str
    input_revision: str
    args_json: str
    data: str
    created_at: str


@dataclass(frozen=True, slots=True)
class LiveContextMountTransferPlan:
    account_id: str
    target_uri: str
    removed_uris: tuple[str, ...]
    mounts: tuple[LiveContextMountRecord, ...]
    original_mounts: tuple[LiveContextMountRecord, ...]


class LiveContextMountStore:
    """Own mount records and serialize their mutation before filesystem path locks.

    Mutation callers hold lock() across their file operation and record updates.
    This coordinates in-process writers; it is not a cross-storage transaction.
    """

    def __init__(self, viking_fs: VikingFS | None = None) -> None:
        self._viking_fs = viking_fs
        self._locks: dict[str, asyncio.Lock] = {}

    def set_dependencies(self, viking_fs: VikingFS) -> None:
        self._viking_fs = viking_fs

    def _fs(self) -> VikingFS:
        if self._viking_fs is None:
            raise NotInitializedError("LiveContextMountStore")
        return self._viking_fs

    @asynccontextmanager
    async def lock(self, ctx: RequestContext) -> AsyncIterator[None]:
        async with self._locks.setdefault(ctx.account_id, asyncio.Lock()):
            yield

    @staticmethod
    def _path(ctx: RequestContext) -> str:
        return f"/local/{ctx.account_id}/_system/live_context_nodes.dat"

    @asynccontextmanager
    async def _database(self, ctx: RequestContext) -> AsyncIterator[sqlite3.Connection]:
        path = self._path(ctx)
        try:
            raw = await self._fs()._async_agfs.read(path)
        except (AGFSNotFoundError, FileNotFoundError):
            raw = b""
        if not isinstance(raw, (bytes, str)):
            raw = getattr(raw, "content", None)
        if isinstance(raw, str):
            raw = raw.encode("utf-8")
        if not isinstance(raw, bytes):
            raise ValueError("Live context mount database must be bytes")
        with tempfile.TemporaryDirectory(prefix="openviking-mounts-") as directory:
            database_path = Path(directory) / "mounts.sqlite3"
            database_path.write_bytes(raw)
            connection = sqlite3.connect(database_path)
            connection.row_factory = sqlite3.Row
            try:
                try:
                    connection.executescript(_SCHEMA)
                except sqlite3.DatabaseError as exc:
                    raise RuntimeError(f"Invalid live context mount database: {path}") from exc
                yield connection
            finally:
                connection.close()

    async def _write_database(self, connection: sqlite3.Connection, ctx: RequestContext) -> None:
        connection.commit()
        database_path = connection.execute("PRAGMA database_list").fetchone()[2]
        agfs = self._fs()._async_agfs
        path = self._path(ctx)
        await agfs.ensure_parent_dirs(path)
        await agfs.write(path, Path(database_path).read_bytes())

    async def _persist(self, connection: sqlite3.Connection, ctx: RequestContext) -> None:
        try:
            await self._write_database(connection, ctx)
        except Exception:
            await self._write_database(connection, ctx)

    @asynccontextmanager
    async def _after_content_change(self, uri: str) -> AsyncIterator[None]:
        try:
            yield
        except Exception as exc:
            raise OpenVikingError(
                "Could not update live context mount records; filesystem changes were retained",
                code="PROCESSING_ERROR",
                details={"node_uri": uri, "reconciliation_required": True},
            ) from exc

    async def get(self, uri: str, ctx: RequestContext) -> LiveContextMountRecord | None:
        async with self._database(ctx) as connection:
            row = connection.execute(
                "SELECT * FROM live_context_nodes WHERE node_uri = ?", (uri,)
            ).fetchone()
            return LiveContextMountRecord(**dict(row)) if row is not None else None

    async def list(
        self,
        ctx: RequestContext,
        *,
        tools_roots: tuple[str, ...],
        mcp_name: str | None = None,
        tool_name: str | None = None,
    ) -> list[LiveContextMountRecord]:
        if not tools_roots:
            return []
        conditions = ["(" + " OR ".join("instr(tool_uri, ?) = 1" for _ in tools_roots) + ")"]
        parameters = [root.rstrip("/") + "/" for root in tools_roots]
        if mcp_name is not None:
            conditions.append("mcp_name = ?")
            parameters.append(mcp_name)
        if tool_name is not None:
            conditions.append("tool_name = ?")
            parameters.append(tool_name)
        async with self._database(ctx) as connection:
            rows = connection.execute(
                "SELECT * FROM live_context_nodes WHERE "
                + " AND ".join(conditions)
                + " ORDER BY mcp_name, tool_name, node_uri",
                parameters,
            ).fetchall()
        return [LiveContextMountRecord(**dict(row)) for row in rows]

    async def upsert(self, record: LiveContextMountRecord, ctx: RequestContext) -> None:
        async with self._after_content_change(record.node_uri):
            async with self._database(ctx) as connection:
                connection.execute(_UPSERT, astuple(record))
                await self._persist(connection, ctx)

    @staticmethod
    def _scope(uri: str, recursive: bool) -> tuple[str, list[str | int]]:
        uri = uri.rstrip("/")
        condition = "node_uri = ?"
        parameters: list[str | int] = [uri]
        if recursive:
            prefix = uri + "/"
            condition += " OR substr(node_uri, 1, ?) = ?"
            parameters.extend((len(prefix), prefix))
        return condition, parameters

    async def remove(self, uri: str, ctx: RequestContext, *, recursive: bool) -> None:
        async with self._after_content_change(uri):
            async with self._database(ctx) as connection:
                condition, parameters = self._scope(uri, recursive)
                deleted = connection.execute(
                    "DELETE FROM live_context_nodes WHERE " + condition, parameters
                ).rowcount
                if deleted:
                    await self._persist(connection, ctx)

    async def prepare_transfer(
        self,
        from_uri: str,
        to_uri: str,
        ctx: RequestContext,
        *,
        recursive: bool,
        move: bool = False,
    ) -> LiveContextMountTransferPlan:
        from_uri, to_uri = from_uri.rstrip("/"), to_uri.rstrip("/")
        source_condition, source_parameters = self._scope(from_uri, recursive)
        target_condition, target_parameters = self._scope(to_uri, recursive)
        async with self._database(ctx) as connection:
            rows = connection.execute(
                f"SELECT * FROM live_context_nodes WHERE ({source_condition}) OR ({target_condition})",
                source_parameters + target_parameters,
            ).fetchall()
        mounts: list[LiveContextMountRecord] = []
        removed_uris: list[str] = []
        copied_at = datetime.now(timezone.utc).isoformat()
        for row in rows:
            node_uri = row["node_uri"]
            if node_uri == from_uri or (recursive and node_uri.startswith(from_uri + "/")):
                if not await self._fs().exists(node_uri, ctx=ctx):
                    continue
                target_uri = validate_request_viking_uri(
                    to_uri + node_uri[len(from_uri) :], ctx, field_name="live context node URI"
                )
                if not target_uri.endswith(".md"):
                    raise InvalidArgumentError("Live context node URI must end with .md")
                mounts.append(
                    LiveContextMountRecord(
                        **{
                            **dict(row),
                            "node_uri": target_uri,
                            "created_at": row["created_at"] if move else copied_at,
                        }
                    )
                )
                if move:
                    removed_uris.append(node_uri)
            elif await self._fs().exists(from_uri + node_uri[len(to_uri) :], ctx=ctx):
                removed_uris.append(node_uri)
        affected_uris = set(removed_uris) | {record.node_uri for record in mounts}
        original_mounts = tuple(
            LiveContextMountRecord(**dict(row)) for row in rows if row["node_uri"] in affected_uris
        )
        return LiveContextMountTransferPlan(
            ctx.account_id, to_uri, tuple(removed_uris), tuple(mounts), original_mounts
        )

    async def apply_transfer(self, plan: LiveContextMountTransferPlan, ctx: RequestContext) -> None:
        if plan.account_id != ctx.account_id:
            raise InvalidArgumentError("Mount transfer plan belongs to a different account")
        if not plan.mounts and not plan.removed_uris:
            return
        async with self._after_content_change(plan.target_uri):
            async with self._database(ctx) as connection:
                connection.executemany(
                    "DELETE FROM live_context_nodes WHERE node_uri = ?",
                    [(uri,) for uri in plan.removed_uris],
                )
                connection.executemany(_UPSERT, [astuple(record) for record in plan.mounts])
                await self._persist(connection, ctx)

    async def rollback_transfer(
        self, plan: LiveContextMountTransferPlan, ctx: RequestContext
    ) -> None:
        """Restore affected records while the caller still holds the transfer locks."""
        if plan.account_id != ctx.account_id:
            raise InvalidArgumentError("Mount transfer plan belongs to a different account")
        if not plan.mounts and not plan.removed_uris:
            return
        async with self._after_content_change(plan.target_uri):
            async with self._database(ctx) as connection:
                connection.executemany(
                    "DELETE FROM live_context_nodes WHERE node_uri = ?",
                    [(record.node_uri,) for record in plan.mounts],
                )
                connection.executemany(
                    _UPSERT, [astuple(record) for record in plan.original_mounts]
                )
                await self._persist(connection, ctx)
