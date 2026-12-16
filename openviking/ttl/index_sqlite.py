# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""SQLite-backed directory TTL index storage."""

from __future__ import annotations

import asyncio
import json
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any, AsyncIterator

import aiosqlite

_SCHEMA = (
    """
    CREATE TABLE IF NOT EXISTS ttl_zset (
        key TEXT NOT NULL,
        member TEXT NOT NULL,
        score INTEGER NOT NULL,
        PRIMARY KEY (key, member)
    )
    """,
    "CREATE INDEX IF NOT EXISTS idx_ttl_score ON ttl_zset (key, score)",
    """
    CREATE TABLE IF NOT EXISTS ttl_hash (
        key TEXT NOT NULL,
        field TEXT NOT NULL,
        value BLOB NOT NULL,
        PRIMARY KEY (key, field)
    )
    """,
    """
    CREATE TABLE IF NOT EXISTS ttl_kv (
        key TEXT PRIMARY KEY,
        value BLOB NOT NULL
    )
    """,
    """
    CREATE TABLE IF NOT EXISTS ttl_set (
        key TEXT NOT NULL,
        member BLOB NOT NULL,
        PRIMARY KEY (key, member)
    )
    """,
)


def _text(value: Any) -> str:
    return value.decode() if isinstance(value, bytes | bytearray) else str(value)


def _bytes(value: Any) -> bytes:
    return bytes(value) if isinstance(value, bytes | bytearray) else str(value).encode()


def _score(value: float) -> int | float:
    if isinstance(value, int) or float(value).is_integer():
        return int(value)
    return float(value)


class SQLiteTTLIndexStorage:
    """Single-host TTL index state stored in a local SQLite database."""

    def __init__(self, path: str, *, busy_timeout_ms: int = 5000) -> None:
        database = Path(path)
        if not database.is_absolute():
            raise ValueError("ttl_adapter.sqlite.path must be an absolute local database path")
        if isinstance(busy_timeout_ms, bool) or not isinstance(busy_timeout_ms, int):
            raise ValueError("ttl_adapter.sqlite.busy_timeout_ms must be a positive integer")
        if busy_timeout_ms <= 0:
            raise ValueError("ttl_adapter.sqlite.busy_timeout_ms must be a positive integer")
        self.path = str(database)
        self.busy_timeout_ms = busy_timeout_ms
        self._connection: aiosqlite.Connection | None = None
        self._lock = asyncio.Lock()
        self._scripts: dict[str, str] = {}

    def register_script(self, script_id: str, redis_lua: str) -> None:
        self._scripts[script_id] = redis_lua

    async def _open(self) -> aiosqlite.Connection:
        if self._connection is not None:
            return self._connection
        Path(self.path).parent.mkdir(parents=True, exist_ok=True)
        connection = await aiosqlite.connect(
            self.path,
            timeout=self.busy_timeout_ms / 1000,
            isolation_level=None,
        )
        try:
            await connection.execute(f"PRAGMA busy_timeout = {self.busy_timeout_ms}")
            await connection.execute("PRAGMA journal_mode = WAL")
            for statement in _SCHEMA:
                await connection.execute(statement)
        except BaseException:
            await connection.close()
            raise
        self._connection = connection
        return connection

    @asynccontextmanager
    async def _access(self, *, write: bool) -> AsyncIterator[aiosqlite.Connection]:
        async with self._lock:
            connection = await self._open()
            if write:
                await connection.execute("BEGIN IMMEDIATE")
            try:
                yield connection
                if write:
                    await connection.commit()
            except BaseException:
                if write:
                    await connection.rollback()
                raise

    async def close(self) -> None:
        async with self._lock:
            connection = self._connection
            self._connection = None
            if connection is not None:
                await connection.close()

    @staticmethod
    async def _fetchone(connection: aiosqlite.Connection, sql: str, params: tuple[Any, ...]):
        cursor = await connection.execute(sql, params)
        try:
            return await cursor.fetchone()
        finally:
            await cursor.close()

    @staticmethod
    async def _fetchall(connection: aiosqlite.Connection, sql: str, params: tuple[Any, ...]):
        cursor = await connection.execute(sql, params)
        try:
            return await cursor.fetchall()
        finally:
            await cursor.close()

    async def get(self, key: str) -> bytes | None:
        async with self._access(write=False) as connection:
            row = await self._fetchone(
                connection, "SELECT value FROM ttl_kv WHERE key = ?", (key,)
            )
        return None if row is None else _bytes(row[0])

    async def set(
        self,
        key: str,
        value: bytes,
        *,
        ttl_seconds: float | None = None,
        if_not_exists: bool = False,
        if_exists: bool = False,
        keep_ttl: bool = False,
    ) -> bool:
        del ttl_seconds, keep_ttl
        async with self._access(write=True) as connection:
            row = await self._fetchone(
                connection, "SELECT 1 FROM ttl_kv WHERE key = ?", (key,)
            )
            exists = row is not None
            if if_not_exists and exists:
                return False
            if if_exists and not exists:
                return False
            await connection.execute(
                "INSERT INTO ttl_kv (key, value) VALUES (?, ?) "
                "ON CONFLICT (key) DO UPDATE SET value = excluded.value",
                (key, _bytes(value)),
            )
        return True

    async def delete(self, keys: list[str]) -> int:
        if not keys:
            return 0
        async with self._access(write=True) as connection:
            removed = 0
            for key in keys:
                if await self._key_exists(connection, key):
                    removed += 1
                await self._delete_key(connection, key)
        return removed

    async def unlink(self, keys: list[str]) -> int:
        return await self.delete(keys)

    @staticmethod
    async def _key_exists(connection: aiosqlite.Connection, key: str) -> bool:
        for table in ("ttl_zset", "ttl_hash", "ttl_kv", "ttl_set"):
            row = await SQLiteTTLIndexStorage._fetchone(
                connection, f"SELECT 1 FROM {table} WHERE key = ? LIMIT 1", (key,)
            )
            if row is not None:
                return True
        return False

    @staticmethod
    async def _delete_key(connection: aiosqlite.Connection, key: str) -> None:
        for table in ("ttl_zset", "ttl_hash", "ttl_kv", "ttl_set"):
            await connection.execute(f"DELETE FROM {table} WHERE key = ?", (key,))

    async def hget(self, key: str, field: str) -> bytes | None:
        async with self._access(write=False) as connection:
            row = await self._fetchone(
                connection,
                "SELECT value FROM ttl_hash WHERE key = ? AND field = ?",
                (key, field),
            )
        return None if row is None else _bytes(row[0])

    async def hgetall(self, key: str) -> dict[str, bytes]:
        async with self._access(write=False) as connection:
            rows = await self._fetchall(
                connection,
                "SELECT field, value FROM ttl_hash WHERE key = ?",
                (key,),
            )
        return {_text(field): _bytes(value) for field, value in rows}

    async def hset(self, key: str, values: dict[str, bytes]) -> int:
        async with self._access(write=True) as connection:
            added = 0
            for field, value in values.items():
                row = await self._fetchone(
                    connection,
                    "SELECT 1 FROM ttl_hash WHERE key = ? AND field = ?",
                    (key, field),
                )
                if row is None:
                    added += 1
                await connection.execute(
                    "INSERT INTO ttl_hash (key, field, value) VALUES (?, ?, ?) "
                    "ON CONFLICT (key, field) DO UPDATE SET value = excluded.value",
                    (key, field, _bytes(value)),
                )
        return added

    async def hsetnx(self, key: str, values: dict[str, bytes]) -> int:
        added = 0
        async with self._access(write=True) as connection:
            for field, value in values.items():
                cursor = await connection.execute(
                    "INSERT OR IGNORE INTO ttl_hash (key, field, value) VALUES (?, ?, ?)",
                    (key, field, _bytes(value)),
                )
                added += cursor.rowcount
                await cursor.close()
        return added

    async def sismember(self, key: str, member: bytes) -> bool:
        async with self._access(write=False) as connection:
            row = await self._fetchone(
                connection,
                "SELECT 1 FROM ttl_set WHERE key = ? AND member = ? LIMIT 1",
                (key, _bytes(member)),
            )
        return row is not None

    async def smembers(self, key: str) -> list[bytes]:
        async with self._access(write=False) as connection:
            rows = await self._fetchall(
                connection, "SELECT member FROM ttl_set WHERE key = ?", (key,)
            )
        return [_bytes(row[0]) for row in rows]

    async def zadd(
        self,
        key: str,
        entries: list[tuple[float, str]],
        *,
        only_if_not_exists: bool = False,
        only_if_greater: bool = False,
    ) -> int:
        added = 0
        async with self._access(write=True) as connection:
            for score, member in entries:
                stored_score = _score(score)
                row = await self._fetchone(
                    connection,
                    "SELECT score FROM ttl_zset WHERE key = ? AND member = ?",
                    (key, member),
                )
                if row is None:
                    await connection.execute(
                        "INSERT INTO ttl_zset (key, member, score) VALUES (?, ?, ?)",
                        (key, member, stored_score),
                    )
                    added += 1
                    continue
                if only_if_not_exists:
                    continue
                if only_if_greater and float(stored_score) <= float(row[0]):
                    continue
                await connection.execute(
                    "UPDATE ttl_zset SET score = ? WHERE key = ? AND member = ?",
                    (stored_score, key, member),
                )
        return added

    async def zmscore(self, key: str, members: list[str]) -> list[float | None]:
        if not members:
            return []
        async with self._access(write=False) as connection:
            placeholders = ",".join("?" for _ in members)
            rows = await self._fetchall(
                connection,
                f"SELECT member, score FROM ttl_zset WHERE key = ? AND member IN ({placeholders})",
                (key, *members),
            )
        scores = {_text(member): float(score) for member, score in rows}
        return [scores.get(member) for member in members]

    async def zrangebyscore(
        self,
        key: str,
        min_score: float,
        max_score: float,
        limit: int,
        *,
        offset: int = 0,
        min_exclusive: bool = False,
        max_exclusive: bool = False,
    ) -> list[tuple[str, float]]:
        conditions = ["key = ?"]
        params: list[Any] = [key]
        if min_score != float("-inf"):
            conditions.append("score > ?" if min_exclusive else "score >= ?")
            params.append(min_score)
        if max_score != float("inf"):
            conditions.append("score < ?" if max_exclusive else "score <= ?")
            params.append(max_score)
        sql = (
            "SELECT member, score FROM ttl_zset WHERE "
            + " AND ".join(conditions)
            + " ORDER BY score ASC, member ASC LIMIT ? OFFSET ?"
        )
        params.extend([limit, offset])
        async with self._access(write=False) as connection:
            rows = await self._fetchall(connection, sql, tuple(params))
        return [(_text(member), float(score)) for member, score in rows]

    async def zcard(self, key: str) -> int:
        async with self._access(write=False) as connection:
            row = await self._fetchone(
                connection, "SELECT count(*) FROM ttl_zset WHERE key = ?", (key,)
            )
        return int(row[0]) if row is not None else 0

    async def zrem(self, key: str, members: list[str]) -> int:
        if not members:
            return 0
        async with self._access(write=True) as connection:
            placeholders = ",".join("?" for _ in members)
            cursor = await connection.execute(
                f"DELETE FROM ttl_zset WHERE key = ? AND member IN ({placeholders})",
                (key, *members),
            )
            removed = cursor.rowcount
            await cursor.close()
        return int(removed)

    async def execute_script(
        self, script_id: str, keys: list[str], args: list[bytes]
    ) -> object:
        if script_id == "ttl.v1.remove":
            return await self._remove(keys, args)
        if script_id == "ttl.v1.read_initial":
            return await self._read_initial(keys)
        if script_id == "ttl.v1.complete_initial":
            return await self._complete_initial(keys, args)
        if script_id == "ttl.v1.initial":
            return await self._initial(keys, args)
        if script_id == "ttl.v1.reset":
            return await self._reset(keys, args)
        raise ValueError(f"unsupported TTL script: {script_id}")

    async def _remove(self, keys: list[str], args: list[bytes]) -> int:
        key, member = keys[0], _text(args[0])
        expected = float(_text(args[1]))
        async with self._access(write=True) as connection:
            row = await self._fetchone(
                connection,
                "SELECT score FROM ttl_zset WHERE key = ? AND member = ?",
                (key, member),
            )
            if row is None or float(row[0]) != expected:
                return 0
            cursor = await connection.execute(
                "DELETE FROM ttl_zset WHERE key = ? AND member = ?", (key, member)
            )
            removed = cursor.rowcount
            await cursor.close()
        return 1 if removed else 0

    async def _read_initial(self, keys: list[str]) -> list[bytes]:
        initial_key, done_key, pending_key, reset_key = keys
        async with self._access(write=False) as connection:
            fields = await self._fetchall(
                connection,
                "SELECT field, value FROM ttl_hash WHERE key = ?",
                (initial_key,),
            )
            state = {_text(field): _bytes(value) for field, value in fields}
            done_row = await self._fetchone(
                connection, "SELECT value FROM ttl_kv WHERE key = ?", (done_key,)
            )
            pending_row = await self._fetchone(
                connection,
                "SELECT 1 FROM ttl_set WHERE key = ? AND member = ? LIMIT 1",
                (pending_key, b"initial"),
            )
            intents = await self._fetchall(
                connection,
                "SELECT field, value FROM ttl_hash WHERE key = ?",
                (reset_key,),
            )
        encoded_intents = (
            json.dumps(
                {_text(field): _text(value) for field, value in intents},
                separators=(",", ":"),
            )
            if intents
            else "{}"
        )
        return [
            state.get("roots", b""),
            state.get("checkpoint", b""),
            b"" if done_row is None else _bytes(done_row[0]),
            b"1" if pending_row is not None else b"0",
            encoded_intents.encode(),
            state.get("discover", b"0"),
        ]

    async def _complete_initial(self, keys: list[str], args: list[bytes]) -> int:
        done_key, pending_key = keys
        async with self._access(write=True) as connection:
            await connection.execute(
                "INSERT INTO ttl_kv (key, value) VALUES (?, ?) "
                "ON CONFLICT (key) DO UPDATE SET value = excluded.value",
                (done_key, _bytes(args[0])),
            )
            await connection.execute(
                "DELETE FROM ttl_set WHERE key = ? AND member = ?",
                (pending_key, _bytes(args[1])),
            )
        return 1

    async def _initial(self, keys: list[str], args: list[bytes]) -> int:
        initial_key, done_key, pending_key, _reset_key = keys
        roots_arg, checkpoint_arg, _intents, discover_arg = args
        async with self._access(write=True) as connection:
            state_rows = await self._fetchall(
                connection,
                "SELECT field, value FROM ttl_hash WHERE key = ? "
                "AND field IN ('roots', 'checkpoint', 'discover')",
                (initial_key,),
            )
            state = {_text(field): _bytes(value) for field, value in state_rows}
            roots = state.get("roots")
            discover = state.get("discover") == b"1"
            if roots is not None and roots != _bytes(roots_arg) and not discover:
                return 0
            if roots is None or discover:
                await connection.execute(
                    "INSERT INTO ttl_hash (key, field, value) VALUES (?, 'roots', ?) "
                    "ON CONFLICT (key, field) DO UPDATE SET value = excluded.value",
                    (initial_key, _bytes(roots_arg)),
                )
            await connection.execute(
                "INSERT OR IGNORE INTO ttl_hash (key, field, value) "
                "VALUES (?, 'checkpoint', ?)",
                (initial_key, _bytes(checkpoint_arg)),
            )
            await connection.execute(
                "INSERT INTO ttl_hash (key, field, value) VALUES (?, 'discover', ?) "
                "ON CONFLICT (key, field) DO UPDATE SET value = excluded.value",
                (initial_key, _bytes(discover_arg)),
            )
            done_row = await self._fetchone(
                connection, "SELECT 1 FROM ttl_kv WHERE key = ?", (done_key,)
            )
            if done_row is None:
                await connection.execute(
                    "INSERT OR IGNORE INTO ttl_set (key, member) VALUES (?, ?)",
                    (pending_key, b"initial"),
                )
        return 1

    async def _reset(self, keys: list[str], args: list[bytes]) -> int:
        initial_key, done_key, pending_key, reset_key = keys
        roots_arg, checkpoint_arg, intents_arg, discover_arg = args
        intents = json.loads(_text(intents_arg))
        async with self._access(write=True) as connection:
            matched = []
            for scope, token in intents.items():
                row = await self._fetchone(
                    connection,
                    "SELECT value FROM ttl_hash WHERE key = ? AND field = ?",
                    (reset_key, scope),
                )
                if row is not None and _text(row[0]) == str(token):
                    matched.append(scope)
            if intents and not matched:
                return 2
            await connection.execute("DELETE FROM ttl_kv WHERE key = ?", (done_key,))
            for field, value in (
                ("roots", _bytes(roots_arg)),
                ("checkpoint", _bytes(checkpoint_arg)),
                ("discover", _bytes(discover_arg)),
            ):
                await connection.execute(
                    "INSERT INTO ttl_hash (key, field, value) VALUES (?, ?, ?) "
                    "ON CONFLICT (key, field) DO UPDATE SET value = excluded.value",
                    (initial_key, field, value),
                )
            await connection.execute(
                "INSERT OR IGNORE INTO ttl_set (key, member) VALUES (?, ?)",
                (pending_key, b"initial"),
            )
            if _text(discover_arg) == "0":
                for scope in matched:
                    await connection.execute(
                        "DELETE FROM ttl_hash WHERE key = ? AND field = ?",
                        (reset_key, scope),
                    )
        return 1



SQLiteIndexStorage = SQLiteTTLIndexStorage
SqliteTTLIndexStorage = SQLiteTTLIndexStorage

__all__ = ["SQLiteIndexStorage", "SQLiteTTLIndexStorage", "SqliteTTLIndexStorage"]
