# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""SQLite persistence for single-node, multi-process expiry scheduling."""

from __future__ import annotations

import asyncio
import time
from collections.abc import AsyncIterator, Callable, Coroutine, Sequence
from contextlib import asynccontextmanager
from functools import wraps
from pathlib import Path
from typing import Any, Literal, ParamSpec, TypeVar, cast

from sqlalchemy import event, text
from sqlalchemy.engine import URL
from sqlalchemy.exc import DBAPIError, OperationalError
from sqlalchemy.ext.asyncio import AsyncConnection, AsyncEngine, create_async_engine

from openviking.storage.sqlite_connection import SQLiteStoreConnection

from .api import (
    SNAPSHOT_GC_ITEM_TYPE,
    ExpiryRegistration,
    ExpiryRegistrationResult,
    ItemIdentity,
)
from .keys import ExpiryKeys
from .models import (
    MAX_EXACT_INTEGER,
    SCORE_TIME_BASE,
    AsyncExecutor,
    BucketItem,
    BucketPage,
    BucketRef,
    Claim,
    ItemMetadata,
    NamespaceSpec,
    OwnerRole,
    OwnerToken,
    PublishResult,
    RegistryCursor,
    RegistryPage,
    ShardWindow,
    SourceCursor,
    SourceItem,
    SourcePage,
    StoreOperationError,
    claim_layer_bounds,
    decode_claim_score,
    encode_claim_score,
    encode_ready_claim_score,
    metadata_ttl_ms,
)

P = ParamSpec("P")
T = TypeVar("T")
_MAX_SUPPORTED_DUE = MAX_EXACT_INTEGER // 60_000 * 60_000

_SCHEMA = (
    """
    CREATE TABLE IF NOT EXISTS ov_expiry_namespace (
        service_key TEXT PRIMARY KEY,
        shard_count INTEGER NOT NULL,
        hash_name TEXT NOT NULL,
        hash_seed INTEGER NOT NULL,
        identity_encoding TEXT NOT NULL
    )
    """,
    """
    CREATE TABLE IF NOT EXISTS ov_expiry_consumer (
        service_key TEXT NOT NULL,
        item_type TEXT NOT NULL,
        PRIMARY KEY (service_key, item_type)
    )
    """,
    """
    CREATE TABLE IF NOT EXISTS ov_expiry_metadata (
        service_key TEXT NOT NULL,
        item_id TEXT NOT NULL,
        item_type TEXT NOT NULL,
        account_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        local_id TEXT NOT NULL,
        expires_at_ms INTEGER NOT NULL,
        PRIMARY KEY (service_key, item_id)
    )
    """,
    """
    CREATE TABLE IF NOT EXISTS ov_expiry_source (
        service_key TEXT NOT NULL,
        shard_id INTEGER NOT NULL,
        item_id TEXT NOT NULL,
        due_at_ms INTEGER NOT NULL,
        PRIMARY KEY (service_key, shard_id, item_id)
    )
    """,
    """
    CREATE INDEX IF NOT EXISTS ov_expiry_source_page
    ON ov_expiry_source (service_key, shard_id, due_at_ms, item_id)
    """,
    """
    CREATE TABLE IF NOT EXISTS ov_expiry_snapshot_gc (
        service_key TEXT NOT NULL,
        shard_id INTEGER NOT NULL,
        item_id TEXT NOT NULL,
        first_due_ms INTEGER,
        last_due_ms INTEGER,
        cooldown_until_ms INTEGER NOT NULL,
        PRIMARY KEY (service_key, shard_id, item_id)
    )
    """,
    """
    CREATE TABLE IF NOT EXISTS ov_expiry_progress (
        service_key TEXT NOT NULL,
        shard_id INTEGER NOT NULL,
        progress_ms INTEGER NOT NULL,
        PRIMARY KEY (service_key, shard_id)
    )
    """,
    """
    CREATE TABLE IF NOT EXISTS ov_expiry_registry (
        service_key TEXT NOT NULL,
        shard_id INTEGER NOT NULL,
        item_type TEXT NOT NULL,
        minute_ms INTEGER NOT NULL,
        score_ms INTEGER NOT NULL,
        PRIMARY KEY (service_key, shard_id, item_type, minute_ms)
    )
    """,
    """
    CREATE INDEX IF NOT EXISTS ov_expiry_registry_page
    ON ov_expiry_registry (service_key, shard_id, score_ms, item_type, minute_ms)
    """,
    """
    CREATE TABLE IF NOT EXISTS ov_expiry_bucket (
        service_key TEXT NOT NULL,
        item_type TEXT NOT NULL,
        shard_id INTEGER NOT NULL,
        minute_ms INTEGER NOT NULL,
        item_id TEXT NOT NULL,
        score INTEGER NOT NULL,
        PRIMARY KEY (service_key, item_type, shard_id, minute_ms, item_id)
    )
    """,
    """
    CREATE INDEX IF NOT EXISTS ov_expiry_bucket_page
    ON ov_expiry_bucket (service_key, item_type, shard_id, minute_ms, score, item_id)
    """,
    """
    CREATE TABLE IF NOT EXISTS ov_expiry_owner (
        service_key TEXT NOT NULL,
        role TEXT NOT NULL,
        shard_id INTEGER NOT NULL,
        item_type TEXT NOT NULL,
        token TEXT NOT NULL,
        expires_at_ms INTEGER NOT NULL,
        PRIMARY KEY (service_key, role, shard_id, item_type)
    )
    """,
)


def _on_expiry_loop(
    method: Callable[P, Coroutine[Any, Any, T]],
) -> Callable[P, Coroutine[Any, Any, T]]:
    @wraps(method)
    async def wrapped(*args: P.args, **kwargs: P.kwargs) -> T:
        store = cast("SQLiteExpiryStore", args[0])
        try:
            return await store._io.run(lambda: method(*args, **kwargs))
        except DBAPIError as exc:
            raise StoreOperationError(
                "sqlite_error",
                "SQLite expiry operation failed",
                retryable=True,
                outcome_unknown=True,
            ) from exc

    return wrapped


class SQLiteExpiryStore:
    """Durable expiry state shared by processes on one host."""

    def __init__(
        self,
        path: str,
        *,
        busy_timeout_ms: int,
        keys: ExpiryKeys,
        executor: AsyncExecutor,
    ) -> None:
        database = Path(path)
        if not database.is_absolute():
            raise ValueError("SQLite expiry store requires an absolute local database path")
        if isinstance(busy_timeout_ms, bool) or not isinstance(busy_timeout_ms, int):
            raise ValueError("SQLite expiry store busy_timeout_ms must be a positive integer")
        if busy_timeout_ms <= 0:
            raise ValueError("SQLite expiry store busy_timeout_ms must be a positive integer")
        self._url = URL.create("sqlite+aiosqlite", database=str(database.resolve()))
        self._busy_timeout_ms = busy_timeout_ms
        self._service_key = keys.service_key
        self._io = executor
        self._engine: AsyncEngine | None = None
        self._write_lock: asyncio.Lock | None = None
        self._enabled_consumers: set[str] = set()

    @_on_expiry_loop
    async def open(self) -> None:
        if self._engine is not None:
            return
        assert self._url.database is not None
        Path(self._url.database).parent.mkdir(parents=True, exist_ok=True)
        engine = create_async_engine(
            self._url,
            connect_args={
                "timeout": self._busy_timeout_ms / 1000,
                "factory": SQLiteStoreConnection,
            },
            pool_size=5,
            max_overflow=0,
        )

        @event.listens_for(engine.sync_engine, "connect")
        def configure_connection(connection: Any, _record: Any) -> None:
            connection.isolation_level = None

        deadline = time.monotonic() + self._busy_timeout_ms / 1000
        try:
            while True:
                try:
                    async with engine.connect() as connection:
                        mode = await connection.scalar(text("PRAGMA journal_mode=WAL"))
                        if str(mode).lower() != "wal":
                            raise RuntimeError("SQLite expiry store could not enable WAL")
                        await connection.commit()
                        await connection.execute(text("BEGIN IMMEDIATE"))
                        try:
                            for statement in _SCHEMA:
                                await connection.execute(text(statement))
                        except BaseException:
                            await connection.rollback()
                            raise
                        await connection.commit()
                    break
                except OperationalError as exc:
                    if "locked" not in str(exc).lower() or time.monotonic() >= deadline:
                        raise
                    await asyncio.sleep(min(0.05, max(0.0, deadline - time.monotonic())))
        except BaseException:
            await engine.dispose()
            raise
        self._write_lock = asyncio.Lock()
        self._engine = engine

    @_on_expiry_loop
    async def close(self) -> None:
        engine = self._engine
        if engine is None:
            return
        self._engine = None
        self._write_lock = None
        await engine.dispose()

    @_on_expiry_loop
    async def ensure_namespace(self, spec: NamespaceSpec) -> None:
        async with self._write() as connection:
            row = (
                await connection.execute(
                    text(
                        """
                        SELECT shard_count, hash_name, hash_seed, identity_encoding
                        FROM ov_expiry_namespace WHERE service_key = :service_key
                        """
                    ),
                    {"service_key": self._service_key},
                )
            ).mappings().one_or_none()
            expected = {
                "shard_count": spec.shard_count,
                "hash_name": spec.hash_name,
                "hash_seed": spec.hash_seed,
                "identity_encoding": spec.identity_encoding,
            }
            if row is None:
                await connection.execute(
                    text(
                        """
                        INSERT INTO ov_expiry_namespace
                            (service_key, shard_count, hash_name, hash_seed, identity_encoding)
                        VALUES
                            (:service_key, :shard_count, :hash_name, :hash_seed, :identity_encoding)
                        """
                    ),
                    {"service_key": self._service_key, **expected},
                )
                await connection.execute(
                    text(
                        """
                        INSERT INTO ov_expiry_progress (service_key, shard_id, progress_ms)
                        VALUES (:service_key, :shard_id, 0)
                        """
                    ),
                    [
                        {"service_key": self._service_key, "shard_id": shard_id}
                        for shard_id in range(spec.shard_count)
                    ],
                )
            else:
                for name, value in expected.items():
                    if row[name] != value:
                        raise StoreOperationError(
                            "namespace_mismatch", f"Timer namespace mismatch: {name}"
                        )
                count = await connection.scalar(
                    text(
                        """
                        SELECT count(*) FROM ov_expiry_progress
                        WHERE service_key = :service_key
                        """
                    ),
                    {"service_key": self._service_key},
                )
                if count != spec.shard_count:
                    raise StoreOperationError(
                        "namespace_corrupt", "Timer shard progress is incomplete"
                    )
            consumers = await connection.scalars(
                text(
                    """
                    SELECT item_type FROM ov_expiry_consumer
                    WHERE service_key = :service_key
                    """
                ),
                {"service_key": self._service_key},
            )
            enabled = set(consumers)
        self._enabled_consumers = enabled

    def consumer_enabled(self, item_type: str) -> bool:
        return item_type in self._enabled_consumers

    @_on_expiry_loop
    async def enable_consumer(self, item_type: str) -> None:
        if self.consumer_enabled(item_type):
            return
        async with self._write() as connection:
            await connection.execute(
                text(
                    """
                    INSERT OR IGNORE INTO ov_expiry_consumer (service_key, item_type)
                    VALUES (:service_key, :item_type)
                    """
                ),
                {"service_key": self._service_key, "item_type": item_type},
            )
        self._enabled_consumers.add(item_type)

    @_on_expiry_loop
    async def ensure_metadata(self, item_id: str, task: ExpiryRegistration) -> None:
        identity = task.identity
        if not all(
            (identity.item_type, identity.local_id, identity.account_id, identity.user_id, item_id)
        ):
            raise StoreOperationError("invalid_identity", "Timer identity is incomplete")
        now_ms = self._now_ms()
        values = {
            "service_key": self._service_key,
            "item_id": item_id,
            "item_type": identity.item_type,
            "account_id": identity.account_id,
            "user_id": identity.user_id,
            "local_id": identity.local_id,
            "expires_at_ms": now_ms + metadata_ttl_ms(task.timeout_seconds),
            "now_ms": now_ms,
        }
        async with self._write() as connection:
            row = (
                await connection.execute(
                    text(
                        """
                        SELECT item_type, account_id, user_id, local_id, expires_at_ms
                        FROM ov_expiry_metadata
                        WHERE service_key = :service_key AND item_id = :item_id
                        """
                    ),
                    values,
                )
            ).mappings().one_or_none()
            if row is not None and row["expires_at_ms"] > now_ms:
                expected = (
                    identity.item_type,
                    identity.account_id,
                    identity.user_id,
                    identity.local_id,
                )
                actual = tuple(row[name] for name in ("item_type", "account_id", "user_id", "local_id"))
                if actual != expected:
                    raise StoreOperationError(
                        "metadata_conflict", "Timer metadata identity changed"
                    )
            await connection.execute(
                text(
                    """
                    INSERT INTO ov_expiry_metadata
                        (service_key, item_id, item_type, account_id, user_id, local_id, expires_at_ms)
                    VALUES
                        (:service_key, :item_id, :item_type, :account_id, :user_id, :local_id,
                         :expires_at_ms)
                    ON CONFLICT (service_key, item_id) DO UPDATE
                    SET item_type = excluded.item_type,
                        account_id = excluded.account_id,
                        user_id = excluded.user_id,
                        local_id = excluded.local_id,
                        expires_at_ms = excluded.expires_at_ms
                    """
                ),
                values,
            )

    @_on_expiry_loop
    async def read_metadata(self, item_id: str) -> ItemMetadata | None:
        async with self._read() as connection:
            row = (
                await connection.execute(
                    text(
                        """
                        SELECT item_type, account_id, user_id, local_id
                        FROM ov_expiry_metadata
                        WHERE service_key = :service_key AND item_id = :item_id
                          AND expires_at_ms > :now_ms
                        """
                    ),
                    {
                        "service_key": self._service_key,
                        "item_id": item_id,
                        "now_ms": self._now_ms(),
                    },
                )
            ).one_or_none()
        return None if row is None else ItemMetadata(ItemIdentity(*row))

    @_on_expiry_loop
    async def upsert_resource(
        self, shard_id: int, item_id: str, task: ExpiryRegistration
    ) -> ExpiryRegistrationResult:
        if task.identity.item_type == SNAPSHOT_GC_ITEM_TYPE:
            due = await self._snapshot_gc(shard_id, item_id, "report", task.due_at_ms)
            return ExpiryRegistrationResult(due)
        if not item_id:
            raise StoreOperationError("invalid_identity", "Timer item identifier is empty")
        async with self._write() as connection:
            accepted = max(task.due_at_ms, self._now_ms() + 1)
            if accepted > _MAX_SUPPORTED_DUE:
                raise StoreOperationError(
                    "invalid_report", "Due time is outside the supported range"
                )
            await connection.execute(
                text(
                    """
                    INSERT INTO ov_expiry_source (service_key, shard_id, item_id, due_at_ms)
                    VALUES (:service_key, :shard_id, :item_id, :due_at_ms)
                    ON CONFLICT (service_key, shard_id, item_id) DO UPDATE
                    SET due_at_ms = excluded.due_at_ms
                    """
                ),
                {
                    "service_key": self._service_key,
                    "shard_id": shard_id,
                    "item_id": item_id,
                    "due_at_ms": accepted,
                },
            )
        return ExpiryRegistrationResult(accepted)

    @_on_expiry_loop
    async def snapshot_gc(
        self,
        shard_id: int,
        item_id: str,
        operation: Literal["report", "begin", "complete", "failed"],
        value: int = 0,
    ) -> int:
        return await self._snapshot_gc(shard_id, item_id, operation, value)

    async def _snapshot_gc(
        self,
        shard_id: int,
        item_id: str,
        operation: Literal["report", "begin", "complete", "failed"],
        value: int = 0,
    ) -> int:
        """Coalesce account GC reports and cooldown changes in one transaction."""
        if not item_id:
            raise StoreOperationError("invalid_identity", "Timer item identifier is empty")
        if type(value) is not int or not 0 <= value <= _MAX_SUPPORTED_DUE:
            raise StoreOperationError("invalid_integer", "Snapshot GC time is invalid")
        if operation not in {"report", "begin", "complete", "failed"}:
            raise StoreOperationError("invalid_report", "Snapshot GC operation is invalid")

        values = {
            "service_key": self._service_key,
            "shard_id": shard_id,
            "item_id": item_id,
        }
        async with self._write() as connection:
            now_ms = self._now_ms()
            row = (
                await connection.execute(
                    text(
                        """
                        SELECT first_due_ms, last_due_ms, cooldown_until_ms
                        FROM ov_expiry_snapshot_gc
                        WHERE service_key = :service_key AND shard_id = :shard_id
                          AND item_id = :item_id
                        """
                    ),
                    values,
                )
            ).mappings().one_or_none()
            if (
                row is not None
                and row["first_due_ms"] is None
                and row["cooldown_until_ms"] <= now_ms
            ):
                await connection.execute(
                    text(
                        """
                        DELETE FROM ov_expiry_snapshot_gc
                        WHERE service_key = :service_key AND shard_id = :shard_id
                          AND item_id = :item_id
                        """
                    ),
                    values,
                )
                row = None

            first = None if row is None else row["first_due_ms"]
            last = None if row is None else row["last_due_ms"]
            cooldown = 0 if row is None else int(row["cooldown_until_ms"])

            async def schedule(due_at_ms: int) -> int:
                accepted = max(due_at_ms, now_ms + 1)
                await connection.execute(
                    text(
                        """
                        INSERT INTO ov_expiry_source
                            (service_key, shard_id, item_id, due_at_ms)
                        VALUES (:service_key, :shard_id, :item_id, :due_at_ms)
                        ON CONFLICT (service_key, shard_id, item_id) DO UPDATE
                        SET due_at_ms = excluded.due_at_ms
                        """
                    ),
                    {**values, "due_at_ms": accepted},
                )
                return accepted

            if operation == "report":
                reported = max(value, now_ms + 1)
                earliest = min(first if first is not None else reported, reported)
                latest = max(last if last is not None else reported, reported)
                await connection.execute(
                    text(
                        """
                        INSERT INTO ov_expiry_snapshot_gc
                            (service_key, shard_id, item_id, first_due_ms, last_due_ms,
                             cooldown_until_ms)
                        VALUES
                            (:service_key, :shard_id, :item_id, :first_due_ms, :last_due_ms,
                             :cooldown_until_ms)
                        ON CONFLICT (service_key, shard_id, item_id) DO UPDATE
                        SET first_due_ms = excluded.first_due_ms,
                            last_due_ms = excluded.last_due_ms,
                            cooldown_until_ms = excluded.cooldown_until_ms
                        """
                    ),
                    {
                        **values,
                        "first_due_ms": earliest,
                        "last_due_ms": latest,
                        "cooldown_until_ms": cooldown,
                    },
                )
                due = max(earliest, cooldown)
                previous_due = None if first is None else max(first, cooldown)
                if previous_due is None or due < previous_due:
                    return await schedule(due)
                current = await connection.scalar(
                    text(
                        """
                        SELECT due_at_ms FROM ov_expiry_source
                        WHERE service_key = :service_key AND shard_id = :shard_id
                          AND item_id = :item_id
                        """
                    ),
                    values,
                )
                return due if current is None else int(current)

            if first is None:
                return 0
            if operation == "begin":
                due = max(first, cooldown)
                if due > now_ms:
                    await schedule(due)
                    return 0
                return now_ms

            cooldown = now_ms + 3_600_000
            await connection.execute(
                text(
                    """
                    UPDATE ov_expiry_snapshot_gc
                    SET cooldown_until_ms = :cooldown_until_ms
                    WHERE service_key = :service_key AND shard_id = :shard_id
                      AND item_id = :item_id
                    """
                ),
                {**values, "cooldown_until_ms": cooldown},
            )
            if operation == "failed":
                return await schedule(max(first, cooldown))
            if last is not None and last > value:
                await connection.execute(
                    text(
                        """
                        UPDATE ov_expiry_snapshot_gc SET first_due_ms = :first_due_ms
                        WHERE service_key = :service_key AND shard_id = :shard_id
                          AND item_id = :item_id
                        """
                    ),
                    {**values, "first_due_ms": last},
                )
                return await schedule(max(last, cooldown))

            await connection.execute(
                text(
                    """
                    UPDATE ov_expiry_snapshot_gc
                    SET first_due_ms = NULL, last_due_ms = NULL
                    WHERE service_key = :service_key AND shard_id = :shard_id
                      AND item_id = :item_id
                    """
                ),
                values,
            )
            await connection.execute(
                text(
                    """
                    DELETE FROM ov_expiry_source
                    WHERE service_key = :service_key AND shard_id = :shard_id
                      AND item_id = :item_id
                    """
                ),
                values,
            )
            return 0

    @_on_expiry_loop
    async def unregister_resource(
        self,
        shard_id: int,
        item_id: str,
        *,
        delete_metadata: bool = True,
    ) -> None:
        async with self._write() as connection:
            values = {
                "service_key": self._service_key,
                "shard_id": shard_id,
                "item_id": item_id,
            }
            await connection.execute(
                text(
                    """
                    DELETE FROM ov_expiry_source
                    WHERE service_key = :service_key AND shard_id = :shard_id
                      AND item_id = :item_id
                    """
                ),
                values,
            )
            if delete_metadata:
                await connection.execute(
                    text(
                        """
                        DELETE FROM ov_expiry_metadata
                        WHERE service_key = :service_key AND item_id = :item_id
                        """
                    ),
                    values,
                )

    @_on_expiry_loop
    async def read_progress(self, shard_id: int) -> int:
        async with self._read() as connection:
            progress = await self._select_progress(connection, shard_id)
        return progress

    @_on_expiry_loop
    async def read_scan_window(self, shard_id: int) -> ShardWindow:
        now_ms = self._now_ms()
        async with self._read() as connection:
            progress = await self._select_progress(connection, shard_id)
        upper = now_ms // 60_000 * 60_000
        if upper < progress:
            raise StoreOperationError(
                "clock_regression", "Source time is behind published progress"
            )
        return ShardWindow(progress, upper, now_ms)

    @_on_expiry_loop
    async def read_source_page(
        self,
        shard_id: int,
        *,
        lower_exclusive_ms: int,
        upper_inclusive_ms: int,
        after: SourceCursor | None,
        limit: int,
    ) -> SourcePage:
        self._validate_limit(limit)
        values = {
            "service_key": self._service_key,
            "shard_id": shard_id,
            "lower": lower_exclusive_ms,
            "upper": upper_inclusive_ms,
            "after_score": -1 if after is None else after.due_at_ms,
            "after_member": "" if after is None else after.item_id,
            "limit": limit + 1,
        }
        async with self._read() as connection:
            rows = (
                await connection.execute(
                    text(
                        """
                        SELECT item_id, due_at_ms FROM ov_expiry_source
                        WHERE service_key = :service_key AND shard_id = :shard_id
                          AND due_at_ms > :lower AND due_at_ms <= :upper
                          AND (
                            :after_score < 0
                            OR due_at_ms > :after_score
                            OR (due_at_ms = :after_score AND item_id > :after_member)
                          )
                        ORDER BY due_at_ms, item_id
                        LIMIT :limit
                        """
                    ),
                    values,
                )
            ).all()
        page_rows = rows[:limit]
        items = tuple(SourceItem(row.item_id, row.due_at_ms) for row in page_rows)
        cursor = (
            SourceCursor(page_rows[-1].due_at_ms, page_rows[-1].item_id)
            if len(rows) > limit
            else None
        )
        return SourcePage(items, cursor)

    @_on_expiry_loop
    async def reset_unpublished_minute(
        self,
        owner: OwnerToken,
        *,
        minute_ms: int,
        expected_progress_ms: int,
        item_types: Sequence[str],
    ) -> None:
        async with self._write() as connection:
            await self._assert_owner(connection, owner)
            current = await self._select_progress(connection, owner.shard_id)
            if current != expected_progress_ms or minute_ms <= current:
                raise StoreOperationError("progress_conflict", "Timer progress changed")
            await connection.execute(
                text(
                    """
                    DELETE FROM ov_expiry_bucket
                    WHERE service_key = :service_key AND shard_id = :shard_id
                      AND minute_ms = :minute_ms AND item_type = :item_type
                    """
                ),
                [
                    {
                        "service_key": self._service_key,
                        "shard_id": owner.shard_id,
                        "minute_ms": minute_ms,
                        "item_type": item_type,
                    }
                    for item_type in item_types
                ],
            )

    @_on_expiry_loop
    async def stage_items(
        self, owner: OwnerToken, bucket: BucketRef, item_ids: Sequence[str]
    ) -> None:
        if not item_ids:
            return
        if any(not item_id for item_id in item_ids):
            raise StoreOperationError("invalid_identity", "Timer item identifier is empty")
        async with self._write() as connection:
            await self._assert_owner(connection, owner)
            await connection.execute(
                text(
                    """
                    INSERT INTO ov_expiry_bucket
                        (service_key, item_type, shard_id, minute_ms, item_id, score)
                    VALUES
                        (:service_key, :item_type, :shard_id, :minute_ms, :item_id, 0)
                    ON CONFLICT (service_key, item_type, shard_id, minute_ms, item_id)
                    DO UPDATE SET score = 0
                    """
                ),
                [
                    {
                        "service_key": self._service_key,
                        "item_type": bucket.item_type,
                        "shard_id": bucket.shard_id,
                        "minute_ms": bucket.minute_ms,
                        "item_id": item_id,
                    }
                    for item_id in item_ids
                ],
            )

    @_on_expiry_loop
    async def publish_minute(
        self,
        owner: OwnerToken,
        *,
        expected_progress_ms: int,
        minute_ms: int,
        buckets: Sequence[BucketRef],
    ) -> PublishResult:
        if not 1 <= len(buckets) <= 1024 or minute_ms % 60_000:
            raise StoreOperationError("invalid_publish", "Timer publish request is invalid")
        async with self._write() as connection:
            await self._assert_owner(connection, owner)
            current = await self._select_progress(connection, owner.shard_id)
            if current >= minute_ms:
                return PublishResult("already_published", current)
            if current != expected_progress_ms or minute_ms <= current:
                raise StoreOperationError("progress_conflict", "Timer progress changed")
            await connection.execute(
                text(
                    """
                    INSERT INTO ov_expiry_registry
                        (service_key, shard_id, item_type, minute_ms, score_ms)
                    VALUES
                        (:service_key, :shard_id, :item_type, :minute_ms, :score_ms)
                    ON CONFLICT (service_key, shard_id, item_type, minute_ms)
                    DO UPDATE SET score_ms = excluded.score_ms
                    """
                ),
                [
                    {
                        "service_key": self._service_key,
                        "shard_id": bucket.shard_id,
                        "item_type": bucket.item_type,
                        "minute_ms": bucket.minute_ms,
                        "score_ms": minute_ms,
                    }
                    for bucket in buckets
                ],
            )
            await connection.execute(
                text(
                    """
                    UPDATE ov_expiry_progress SET progress_ms = :minute_ms
                    WHERE service_key = :service_key AND shard_id = :shard_id
                    """
                ),
                {
                    "service_key": self._service_key,
                    "shard_id": owner.shard_id,
                    "minute_ms": minute_ms,
                },
            )
        return PublishResult("published", minute_ms)

    @_on_expiry_loop
    async def cleanup_source_page(self, shard_id: int, through_ms: int, *, limit: int) -> int:
        self._validate_limit(limit)
        async with self._write() as connection:
            result = await connection.execute(
                text(
                    """
                    DELETE FROM ov_expiry_source
                    WHERE rowid IN (
                        SELECT rowid FROM ov_expiry_source
                        WHERE service_key = :service_key AND shard_id = :shard_id
                          AND due_at_ms <= :through_ms
                        ORDER BY due_at_ms, item_id
                        LIMIT :limit
                    )
                    """
                ),
                {
                    "service_key": self._service_key,
                    "shard_id": shard_id,
                    "through_ms": through_ms,
                    "limit": limit,
                },
            )
        return result.rowcount

    @_on_expiry_loop
    async def read_registry_page(
        self, shard_id: int, *, after: RegistryCursor | None, limit: int
    ) -> RegistryPage:
        self._validate_limit(limit)
        values = {
            "service_key": self._service_key,
            "shard_id": shard_id,
            "now_ms": self._now_ms(),
            "after_score": -1 if after is None else after.score_ms,
            "after_member": "" if after is None else after.member,
            "limit": limit + 1,
        }
        async with self._read() as connection:
            rows = (
                await connection.execute(
                    text(
                        """
                        SELECT item_type, shard_id, minute_ms, score_ms,
                               item_type || ':' || shard_id || ':' || minute_ms AS member
                        FROM ov_expiry_registry
                        WHERE service_key = :service_key AND shard_id = :shard_id
                          AND score_ms <= :now_ms
                          AND (
                            :after_score < 0
                            OR score_ms > :after_score
                            OR (
                                score_ms = :after_score
                                AND item_type || ':' || shard_id || ':' || minute_ms
                                    > :after_member
                            )
                          )
                        ORDER BY score_ms, member
                        LIMIT :limit
                        """
                    ),
                    values,
                )
            ).all()
        page_rows = rows[:limit]
        buckets = tuple(
            BucketRef(row.item_type, row.shard_id, row.minute_ms) for row in page_rows
        )
        cursor = (
            RegistryCursor(page_rows[-1].score_ms, page_rows[-1].member)
            if len(rows) > limit
            else None
        )
        return RegistryPage(buckets, cursor)

    async def read_time_ms(self) -> int:
        return self._now_ms()

    @_on_expiry_loop
    async def read_bucket_page(
        self,
        bucket: BucketRef,
        *,
        attempt: int,
        limit: int,
    ) -> BucketPage:
        self._validate_limit(limit)
        lower, upper = claim_layer_bounds(attempt)
        async with self._read() as connection:
            rows = (
                await connection.execute(
                    text(
                        """
                        SELECT item_id, score FROM ov_expiry_bucket
                        WHERE service_key = :service_key AND item_type = :item_type
                          AND shard_id = :shard_id AND minute_ms = :minute_ms
                          AND score >= :lower AND score <= :upper
                        ORDER BY score, item_id
                        LIMIT :limit
                        """
                    ),
                    {
                        **self._bucket_values(bucket),
                        "lower": lower,
                        "upper": upper,
                        "limit": limit,
                    },
                )
            ).all()
        return BucketPage(tuple(BucketItem(row.item_id, row.score) for row in rows))

    @_on_expiry_loop
    async def defer_registration(
        self,
        owner: OwnerToken,
        bucket: BucketRef,
        *,
        next_poll_at_ms: int,
    ) -> bool:
        if (
            owner.role is not OwnerRole.CALLBACK
            or owner.item_type != bucket.item_type
            or owner.shard_id != bucket.shard_id
        ):
            raise StoreOperationError(
                "invalid_owner", "Callback owner does not match the timer bucket"
            )
        async with self._write() as connection:
            await self._assert_owner(connection, owner)
            result = await connection.execute(
                text(
                    """
                    UPDATE ov_expiry_registry SET score_ms = :next_poll_at_ms
                    WHERE service_key = :service_key AND shard_id = :shard_id
                      AND item_type = :item_type AND minute_ms = :minute_ms
                    """
                ),
                {**self._bucket_values(bucket), "next_poll_at_ms": next_poll_at_ms},
            )
        return result.rowcount == 1

    @_on_expiry_loop
    async def claim(
        self,
        bucket: BucketRef,
        item: BucketItem,
        *,
        attempt: int,
        started_at_seconds: int,
    ) -> Claim | None:
        if item.score == 0:
            if attempt != 0:
                raise StoreOperationError(
                    "namespace_corrupt", "Unclaimed expiry item is outside attempt zero"
                )
        elif decode_claim_score(item.score)[0] != attempt:
            raise StoreOperationError(
                "namespace_corrupt", "Expiry item is outside its expected attempt layer"
            )
        claim_score = encode_claim_score(attempt, started_at_seconds)
        changed = await self._cas_bucket_score(bucket, item.item_id, item.score, claim_score)
        return Claim(bucket, item.item_id, claim_score) if changed else None

    @_on_expiry_loop
    async def advance_retry(self, claim: Claim) -> bool:
        attempt, _ = decode_claim_score(claim.claim_score)
        return await self._cas_bucket_score(
            claim.bucket,
            claim.item_id,
            claim.claim_score,
            encode_ready_claim_score(attempt + 1),
        )

    @_on_expiry_loop
    async def ack(self, claim: Claim) -> bool:
        async with self._write() as connection:
            result = await connection.execute(
                text(
                    """
                    DELETE FROM ov_expiry_bucket
                    WHERE service_key = :service_key AND item_type = :item_type
                      AND shard_id = :shard_id AND minute_ms = :minute_ms
                      AND item_id = :item_id AND score = :score
                    """
                ),
                {
                    **self._bucket_values(claim.bucket),
                    "item_id": claim.item_id,
                    "score": claim.claim_score,
                },
            )
        return result.rowcount == 1

    @_on_expiry_loop
    async def remove_registration_if_empty(self, bucket: BucketRef) -> bool:
        values = self._bucket_values(bucket)
        async with self._write() as connection:
            count = await connection.scalar(
                text(
                    """
                    SELECT count(*) FROM ov_expiry_bucket
                    WHERE service_key = :service_key AND item_type = :item_type
                      AND shard_id = :shard_id AND minute_ms = :minute_ms
                    """
                ),
                values,
            )
            if count:
                return False
            await connection.execute(
                text(
                    """
                    DELETE FROM ov_expiry_registry
                    WHERE service_key = :service_key AND item_type = :item_type
                      AND shard_id = :shard_id AND minute_ms = :minute_ms
                    """
                ),
                values,
            )
        return True

    @_on_expiry_loop
    async def try_acquire_owner(
        self,
        role: OwnerRole,
        shard_id: int,
        token: str,
        ttl_seconds: int,
        *,
        item_type: str | None = None,
    ) -> OwnerToken | None:
        ttl_ms = self._owner_ttl_ms(token, ttl_seconds)
        started_at_ms = self._now_ms()
        values = self._owner_values(role, shard_id, item_type)
        async with self._write() as connection:
            await connection.execute(
                text(
                    """
                    DELETE FROM ov_expiry_owner
                    WHERE service_key = :service_key AND role = :role
                      AND shard_id = :shard_id AND item_type = :item_type
                      AND expires_at_ms <= :now_ms
                    """
                ),
                {**values, "now_ms": started_at_ms},
            )
            result = await connection.execute(
                text(
                    """
                    INSERT OR IGNORE INTO ov_expiry_owner
                        (service_key, role, shard_id, item_type, token, expires_at_ms)
                    VALUES
                        (:service_key, :role, :shard_id, :item_type, :token, :expires_at_ms)
                    """
                ),
                {
                    **values,
                    "token": token,
                    "expires_at_ms": started_at_ms + ttl_ms,
                },
            )
        if result.rowcount != 1:
            return None
        return OwnerToken(role, shard_id, token, started_at_ms + ttl_ms, item_type)

    @_on_expiry_loop
    async def renew_owner(self, owner: OwnerToken, ttl_seconds: int) -> OwnerToken | None:
        ttl_ms = self._owner_ttl_ms(owner.token, ttl_seconds)
        started_at_ms = self._now_ms()
        async with self._write() as connection:
            result = await connection.execute(
                text(
                    """
                    UPDATE ov_expiry_owner SET expires_at_ms = :expires_at_ms
                    WHERE service_key = :service_key AND role = :role
                      AND shard_id = :shard_id AND item_type = :item_type
                      AND token = :token AND expires_at_ms > :now_ms
                    """
                ),
                {
                    **self._owner_values(owner.role, owner.shard_id, owner.item_type),
                    "token": owner.token,
                    "now_ms": started_at_ms,
                    "expires_at_ms": started_at_ms + ttl_ms,
                },
            )
        if result.rowcount != 1:
            return None
        return OwnerToken(
            owner.role,
            owner.shard_id,
            owner.token,
            started_at_ms + ttl_ms,
            owner.item_type,
        )

    @_on_expiry_loop
    async def assert_owner(self, owner: OwnerToken) -> None:
        async with self._read() as connection:
            await self._assert_owner(connection, owner)

    @_on_expiry_loop
    async def release_owner(self, owner: OwnerToken) -> bool:
        async with self._write() as connection:
            result = await connection.execute(
                text(
                    """
                    DELETE FROM ov_expiry_owner
                    WHERE service_key = :service_key AND role = :role
                      AND shard_id = :shard_id AND item_type = :item_type
                      AND token = :token AND expires_at_ms > :now_ms
                    """
                ),
                {
                    **self._owner_values(owner.role, owner.shard_id, owner.item_type),
                    "token": owner.token,
                    "now_ms": self._now_ms(),
                },
            )
        return result.rowcount == 1

    async def _cas_bucket_score(
        self,
        bucket: BucketRef,
        item_id: str,
        expected: int,
        replacement: int,
    ) -> bool:
        async with self._write() as connection:
            result = await connection.execute(
                text(
                    """
                    UPDATE ov_expiry_bucket SET score = :replacement
                    WHERE service_key = :service_key AND item_type = :item_type
                      AND shard_id = :shard_id AND minute_ms = :minute_ms
                      AND item_id = :item_id AND score = :expected
                    """
                ),
                {
                    **self._bucket_values(bucket),
                    "item_id": item_id,
                    "expected": expected,
                    "replacement": replacement,
                },
            )
        return result.rowcount == 1

    async def _assert_owner(self, connection: AsyncConnection, owner: OwnerToken) -> None:
        token = await connection.scalar(
            text(
                """
                SELECT token FROM ov_expiry_owner
                WHERE service_key = :service_key AND role = :role
                  AND shard_id = :shard_id AND item_type = :item_type
                  AND expires_at_ms > :now_ms
                """
            ),
            {
                **self._owner_values(owner.role, owner.shard_id, owner.item_type),
                "now_ms": self._now_ms(),
            },
        )
        if token != owner.token:
            raise StoreOperationError("owner_lost", "Shard owner changed")

    async def _select_progress(self, connection: AsyncConnection, shard_id: int) -> int:
        progress = await connection.scalar(
            text(
                """
                SELECT progress_ms FROM ov_expiry_progress
                WHERE service_key = :service_key AND shard_id = :shard_id
                """
            ),
            {"service_key": self._service_key, "shard_id": shard_id},
        )
        if progress is None:
            raise StoreOperationError("namespace_corrupt", "Timer progress is missing")
        return int(progress)

    @asynccontextmanager
    async def _read(self) -> AsyncIterator[AsyncConnection]:
        async with self._require_engine().connect() as connection:
            yield connection

    @asynccontextmanager
    async def _write(self) -> AsyncIterator[AsyncConnection]:
        engine = self._require_engine()
        lock = self._write_lock
        if lock is None:
            raise StoreOperationError("not_started", "SQLite expiry store is not open")
        async with lock:
            async with engine.connect() as connection:
                await connection.execute(text("BEGIN IMMEDIATE"))
                try:
                    yield connection
                except BaseException:
                    await connection.rollback()
                    raise
                await connection.commit()

    def _require_engine(self) -> AsyncEngine:
        if self._engine is None:
            raise StoreOperationError("not_started", "SQLite expiry store is not open")
        return self._engine

    def _bucket_values(self, bucket: BucketRef) -> dict[str, Any]:
        return {
            "service_key": self._service_key,
            "item_type": bucket.item_type,
            "shard_id": bucket.shard_id,
            "minute_ms": bucket.minute_ms,
        }

    def _owner_values(
        self, role: OwnerRole, shard_id: int, item_type: str | None
    ) -> dict[str, Any]:
        if role is OwnerRole.SCHEDULER:
            if item_type is not None:
                raise StoreOperationError(
                    "invalid_owner", "Scheduler owner must not include an item type"
                )
        elif item_type is None:
            raise StoreOperationError("invalid_owner", "Callback owner requires an item type")
        return {
            "service_key": self._service_key,
            "role": role.value,
            "shard_id": shard_id,
            "item_type": item_type or "",
        }

    @staticmethod
    def _owner_ttl_ms(token: str, ttl_seconds: int) -> int:
        if not token:
            raise StoreOperationError("invalid_owner", "Timer owner token is empty")
        if type(ttl_seconds) is not int or not 0 < ttl_seconds <= MAX_EXACT_INTEGER // 1000:
            raise StoreOperationError("invalid_integer", "Timer owner TTL is invalid")
        return ttl_seconds * 1000

    @staticmethod
    def _validate_limit(limit: int) -> None:
        if type(limit) is not int or not 1 <= limit <= 4096:
            raise StoreOperationError("invalid_integer", "Timer page limit is invalid")

    @staticmethod
    def _now_ms() -> int:
        now_ms = time.time_ns() // 1_000_000
        if not 0 < now_ms < SCORE_TIME_BASE * 1000:
            raise StoreOperationError("namespace_corrupt", "System time is outside supported range")
        return now_ms
