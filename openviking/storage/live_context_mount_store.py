# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Persistent live context mount metadata, independent of application services."""

from __future__ import annotations

import asyncio
import sqlite3
from abc import ABC, abstractmethod
from contextlib import asynccontextmanager, closing, contextmanager
from dataclasses import astuple, dataclass
from pathlib import Path
from typing import TYPE_CHECKING, AsyncIterator, Iterator

from openviking.server.identity import RequestContext
from openviking.service.task.tracker_concurrency import run_to_completion
from openviking_cli.exceptions import NotInitializedError, OpenVikingError

if TYPE_CHECKING:
    from openviking_cli.utils.config.storage_config import StorageConfig

_DATABASE_RELATIVE_PATH = Path("_system") / "live_context" / "live_context_nodes.db"
_RECORD_COLUMNS = (
    "node_uri, mcp_name, tool_name, tool_uri, input_revision, args_json, data, created_at, user_id"
)
_SCHEMA = """
CREATE TABLE IF NOT EXISTS live_context_nodes (
    account_id TEXT NOT NULL,
    node_uri TEXT NOT NULL,
    mcp_name TEXT NOT NULL,
    tool_name TEXT NOT NULL,
    tool_uri TEXT NOT NULL,
    input_revision TEXT NOT NULL,
    args_json TEXT NOT NULL,
    data TEXT NOT NULL,
    created_at TEXT NOT NULL,
    user_id TEXT,
    PRIMARY KEY (account_id, node_uri)
);
CREATE INDEX IF NOT EXISTS idx_live_context_nodes_tool
ON live_context_nodes (account_id, mcp_name, tool_name);
"""
_UPSERT = f"""
INSERT INTO live_context_nodes (account_id, {_RECORD_COLUMNS})
VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(account_id, node_uri) DO UPDATE SET
    mcp_name = excluded.mcp_name,
    tool_name = excluded.tool_name,
    tool_uri = excluded.tool_uri,
    input_revision = excluded.input_revision,
    args_json = excluded.args_json,
    data = excluded.data,
    created_at = excluded.created_at,
    user_id = excluded.user_id
"""


def resolve_mount_database_path(workspace: str | Path) -> Path:
    return Path(workspace).expanduser().resolve() / _DATABASE_RELATIVE_PATH


def create_live_context_mount_store(storage: StorageConfig) -> LiveContextMountStore:
    meta = storage.meta_store
    if meta is not None and meta.provider == "http":
        from openviking.storage.http_live_context_mount_store import HTTPLiveContextMountStore

        return HTTPLiveContextMountStore.from_config(meta.params)
    return SQLiteLiveContextMountStore(resolve_mount_database_path(storage.workspace))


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
    user_id: str | None


class LiveContextMountStore(ABC):
    def __init__(self) -> None:
        self._locks: dict[str, asyncio.Lock] = {}

    @asynccontextmanager
    async def lock(self, ctx: RequestContext) -> AsyncIterator[None]:
        async with self._locks.setdefault(ctx.account_id, asyncio.Lock()):
            yield

    async def load(self) -> None:
        """Bind backend resources, without creating a local database."""

    async def close(self) -> None:
        """Release backend resources."""

    @abstractmethod
    async def get(self, uri: str, ctx: RequestContext) -> LiveContextMountRecord | None: ...

    @abstractmethod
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
    ) -> list[LiveContextMountRecord]: ...

    @abstractmethod
    async def upsert(self, record: LiveContextMountRecord, ctx: RequestContext) -> None: ...

    @abstractmethod
    async def remove(self, uri: str, ctx: RequestContext, *, recursive: bool) -> None: ...

    @abstractmethod
    async def snapshot(self, ctx: RequestContext) -> list[LiveContextMountRecord]: ...

    @abstractmethod
    async def restore_snapshot(
        self,
        records: list[LiveContextMountRecord],
        scopes: list[str],
        ctx: RequestContext,
    ) -> None: ...


class SQLiteLiveContextMountStore(LiveContextMountStore):
    """Store account-isolated mount records in one shared SQLite database.

    Callers use lock() to coordinate account operations that also change files.
    SQLite serializes database writes across accounts and processes.
    """

    def __init__(self, db_path: Path | None = None) -> None:
        super().__init__()
        self._db_path = db_path
        self._initialized = False
        self._initialize_lock = asyncio.Lock()

    async def initialize(self) -> None:
        if self._initialized:
            return
        async with self._initialize_lock:
            if not self._initialized:
                await run_to_completion(lambda: asyncio.to_thread(self._initialize_sync))
                self._initialized = True

    def _initialize_sync(self) -> None:
        path = self._db_path
        if path is None:
            raise NotInitializedError("SQLiteLiveContextMountStore")
        path.parent.mkdir(parents=True, exist_ok=True)
        with closing(sqlite3.connect(path)) as connection:
            connection.execute("PRAGMA journal_mode=WAL")
            connection.executescript(_SCHEMA)

    @contextmanager
    def _database(self, *, write: bool = False) -> Iterator[sqlite3.Connection]:
        if self._db_path is None:
            raise NotInitializedError("SQLiteLiveContextMountStore")
        mode = "rw" if write else "ro"
        uri = f"{self._db_path.as_uri()}?mode={mode}"
        with closing(sqlite3.connect(uri, uri=True)) as connection, connection:
            connection.row_factory = sqlite3.Row
            yield connection

    @contextmanager
    def _mutation(self, uri: str) -> Iterator[sqlite3.Connection]:
        try:
            # Do not suspend between executing the statement and committing it.
            with self._database(write=True) as connection:
                yield connection
        except sqlite3.Error as exc:
            raise OpenVikingError(
                "Could not update live context mount records",
                code="PROCESSING_ERROR",
                details={"node_uri": uri},
            ) from exc

    def _database_exists(self) -> bool:
        if self._db_path is None:
            raise NotInitializedError("SQLiteLiveContextMountStore")
        return self._db_path.exists()

    async def get(self, uri: str, ctx: RequestContext) -> LiveContextMountRecord | None:
        return await run_to_completion(lambda: asyncio.to_thread(self._get_sync, uri, ctx))

    def _get_sync(self, uri: str, ctx: RequestContext) -> LiveContextMountRecord | None:
        if not self._database_exists():
            return None
        with self._database() as connection:
            row = connection.execute(
                f"SELECT {_RECORD_COLUMNS} FROM live_context_nodes "
                "WHERE account_id = ? AND node_uri = ?",
                (ctx.account_id, uri),
            ).fetchone()
            return LiveContextMountRecord(**dict(row)) if row is not None else None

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
        return await run_to_completion(
            lambda: asyncio.to_thread(
                self._list_sync, ctx, tools_roots, mcp_name, tool_name, node_uri, offset, limit
            )
        )

    def _list_sync(
        self,
        ctx: RequestContext,
        tools_roots: tuple[str, ...],
        mcp_name: str | None,
        tool_name: str | None,
        node_uri: str | None,
        offset: int,
        limit: int | None,
    ) -> list[LiveContextMountRecord]:
        if not self._database_exists():
            return []
        conditions = [
            "account_id = ?",
            "(" + " OR ".join("instr(tool_uri, ?) = 1" for _ in tools_roots) + ")",
        ]
        parameters: list[str | int] = [
            ctx.account_id,
            *(root.rstrip("/") + "/" for root in tools_roots),
        ]
        if mcp_name is not None:
            conditions.append("mcp_name = ?")
            parameters.append(mcp_name)
        if tool_name is not None:
            conditions.append("tool_name = ?")
            parameters.append(tool_name)
        if node_uri is not None:
            condition, scope_parameters = self._scope(node_uri, recursive=True)
            conditions.append(f"({condition})")
            parameters.extend(scope_parameters)
        pagination = ""
        if limit is not None:
            pagination = " LIMIT ? OFFSET ?"
            parameters.extend((limit, offset))
        with self._database() as connection:
            rows = connection.execute(
                f"SELECT {_RECORD_COLUMNS} FROM live_context_nodes WHERE "
                + " AND ".join(conditions)
                + " ORDER BY mcp_name, tool_name, node_uri"
                + pagination,
                parameters,
            ).fetchall()
        return [LiveContextMountRecord(**dict(row)) for row in rows]

    async def upsert(self, record: LiveContextMountRecord, ctx: RequestContext) -> None:
        await self.initialize()
        await run_to_completion(lambda: asyncio.to_thread(self._upsert_sync, record, ctx))

    def _upsert_sync(self, record: LiveContextMountRecord, ctx: RequestContext) -> None:
        with self._mutation(record.node_uri) as connection:
            connection.execute(_UPSERT, (ctx.account_id, *astuple(record)))

    async def snapshot(self, ctx: RequestContext) -> list[LiveContextMountRecord]:
        """Read all users' bindings in the selected account for data backup."""
        return await run_to_completion(lambda: asyncio.to_thread(self._snapshot_sync, ctx))

    def _snapshot_sync(self, ctx: RequestContext) -> list[LiveContextMountRecord]:
        if not self._database_exists():
            return []
        with self._database() as connection:
            rows = connection.execute(
                f"SELECT {_RECORD_COLUMNS} FROM live_context_nodes "
                "WHERE account_id = ? ORDER BY node_uri",
                (ctx.account_id,),
            ).fetchall()
        return [LiveContextMountRecord(**dict(row)) for row in rows]

    async def restore_snapshot(
        self,
        records: list[LiveContextMountRecord],
        scopes: list[str],
        ctx: RequestContext,
    ) -> None:
        """Replace only restored scopes, atomically, without changing other accounts."""
        if not records and not await asyncio.to_thread(self._database_exists):
            return
        await self.initialize()
        # Keep the caller's mount lock held until the transaction commits or rolls back.
        await run_to_completion(
            lambda: asyncio.to_thread(self._restore_snapshot_sync, records, scopes, ctx)
        )

    def _restore_snapshot_sync(
        self,
        records: list[LiveContextMountRecord],
        scopes: list[str],
        ctx: RequestContext,
    ) -> None:
        with self._mutation("viking://") as connection:
            for scope in scopes:
                condition, parameters = self._scope(f"viking://{scope}", True)
                connection.execute(
                    f"DELETE FROM live_context_nodes WHERE account_id = ? AND ({condition})",
                    [ctx.account_id, *parameters],
                )
            connection.executemany(_UPSERT, [(ctx.account_id, *astuple(r)) for r in records])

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
        await run_to_completion(lambda: asyncio.to_thread(self._remove_sync, uri, ctx, recursive))

    def _remove_sync(self, uri: str, ctx: RequestContext, recursive: bool) -> None:
        if not self._database_exists():
            return
        condition, parameters = self._scope(uri, recursive)
        with self._mutation(uri) as connection:
            connection.execute(
                f"DELETE FROM live_context_nodes WHERE account_id = ? AND ({condition})",
                [ctx.account_id, *parameters],
            )
