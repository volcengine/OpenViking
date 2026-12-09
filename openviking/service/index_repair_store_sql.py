# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Shared SQL repair state machine; transactions never include model or FS I/O."""

from __future__ import annotations

import asyncio
from contextlib import asynccontextmanager
from typing import Any
from uuid import uuid4

from sqlalchemy import (
    JSON,
    Boolean,
    Column,
    Float,
    Index,
    Integer,
    MetaData,
    String,
    Table,
    Text,
    and_,
    delete,
    event,
    func,
    insert,
    or_,
    select,
    text,
    update,
)
from sqlalchemy.ext.asyncio import AsyncEngine, async_sessionmaker, create_async_engine

from openviking.service.index_repair_store import (
    RepairItem,
    RepairRequirement,
    RepairStatus,
    RepairUpdate,
)
from openviking.storage.sql_runtime import (
    get_shared_sql_runtime,
    sql_runtime_store,
    wait_sql_cleanup,
)
from openviking.storage.sql_session import SQLAsyncSession
from openviking_cli.utils.config.config_utils import normalize_service_name


@sql_runtime_store
class SQLRepairStore:
    dialect: str

    def __init__(self, *, params: dict[str, Any], service_name: str) -> None:
        self.service_name = normalize_service_name(service_name)
        if len(self.service_name) > 255:
            raise ValueError("Repair service_name exceeds 255 characters")
        self._url, self._options = self._connection_options(dict(params))
        self._sql_runtime = get_shared_sql_runtime()
        self._engine: AsyncEngine | None = None
        self._sessions: async_sessionmaker[SQLAsyncSession] | None = None
        metadata = MetaData()
        collation = {"mysql": "utf8mb4_bin", "postgresql": "C", "sqlite": "BINARY"}[self.dialect]
        self._items = Table(
            "ov_index_repair",
            metadata,
            Column("repair_id", String(64), primary_key=True),
            Column("service_name", String(255, collation=collation), nullable=False),
            Column("account_id", String(255, collation=collation), nullable=False),
            Column("owner_space", Text, nullable=False),
            Column("uri", Text, nullable=False),
            Column("stage", String(32), nullable=False),
            Column("artifact_unit", Text, nullable=False),
            Column("generation", Integer, nullable=False),
            Column("snapshot", JSON, nullable=False),
            Column("reason", String(64), nullable=False),
            Column("status", String(32), nullable=False),
            Column("next_attempt_at", Float(precision=53), nullable=False),
            Column("consecutive_failures", Integer, nullable=False),
            Column("first_seen_at", Float(precision=53), nullable=False),
            Column("last_seen_at", Float(precision=53), nullable=False),
            Column("attempt_id", String(64), nullable=False),
            Column("task_id", String(64), nullable=False),
            Column("lease_owner", String(64), nullable=False),
            Column("lease_epoch", Integer, nullable=False),
            Column("lease_expires_at", Float(precision=53), nullable=False),
            Column("started", Boolean, nullable=False),
            Column("checkpoint", JSON, nullable=False),
            mysql_engine="InnoDB",
        )
        Index(
            "ix_repair_due",
            self._items.c.service_name,
            self._items.c.status,
            self._items.c.next_attempt_at,
        )
        Index(
            "ix_repair_lease",
            self._items.c.service_name,
            self._items.c.status,
            self._items.c.lease_expires_at,
        )
        Index(
            "ix_repair_tenant",
            self._items.c.service_name,
            self._items.c.account_id,
            self._items.c.status,
        )
        self._events = Table(
            "ov_index_repair_event",
            metadata,
            Column("repair_id", String(64), primary_key=True),
            Column("event_id", String(64), primary_key=True),
            mysql_engine="InnoDB",
        )
        self._metadata = metadata

    @staticmethod
    def _connection_options(params):
        raise NotImplementedError

    async def load(self) -> None:
        if self._engine is not None:
            return
        await self._sql_runtime.acquire()
        engine = None
        try:
            engine = create_async_engine(self._url, **self._options)
            if self.dialect == "sqlite":
                self._write_lock = asyncio.Lock()

                @event.listens_for(engine.sync_engine, "connect")
                def configure(connection, _record):
                    connection.isolation_level = None

            async with engine.connect() as connection:
                if self.dialect == "sqlite":
                    if (
                        str(await connection.scalar(text("PRAGMA journal_mode=WAL"))).lower()
                        != "wal"
                    ):
                        raise RuntimeError("Repair SQLite storage requires WAL")
                    await connection.commit()
                async with connection.begin():
                    if self.dialect == "sqlite":
                        await connection.execute(text("BEGIN IMMEDIATE"))
                    await connection.run_sync(self._metadata.create_all)
            self._sessions = async_sessionmaker(
                engine,
                class_=SQLAsyncSession,
                expire_on_commit=False,
            )
            self._engine = engine
        except BaseException:

            async def cleanup():
                try:
                    if engine is not None:
                        await engine.dispose()
                finally:
                    await self._sql_runtime.release()

            await wait_sql_cleanup(cleanup())
            raise

    async def close(self) -> None:
        engine = self._engine
        if engine is None:
            return
        self._engine = None
        self._sessions = None

        async def cleanup():
            try:
                await engine.dispose()
            finally:
                await self._sql_runtime.release()

        await wait_sql_cleanup(cleanup())

    @asynccontextmanager
    async def _transaction(self):
        sessions = self._sessions
        if sessions is None:
            raise RuntimeError("RepairStore is not loaded")

        @asynccontextmanager
        async def transaction():
            async with sessions() as session:
                async with session.begin():
                    if self.dialect == "sqlite":
                        await session.execute(text("BEGIN IMMEDIATE"))
                    yield session

        # BEGIN IMMEDIATE is the database-level fence, also between independent stores.
        if self.dialect == "sqlite":
            async with self._write_lock:
                async with transaction() as session:
                    yield session
        else:
            async with transaction() as session:
                yield session

    async def _now(self, session) -> float:
        expressions = {
            "sqlite": "(julianday('now') - 2440587.5) * 86400.0",
            "postgresql": "EXTRACT(EPOCH FROM clock_timestamp())",
            "mysql": "UNIX_TIMESTAMP(CURRENT_TIMESTAMP(6))",
        }
        return float(await session.scalar(text(f"SELECT {expressions[self.dialect]}")))

    def _scope(self, account_id=None):
        terms = [self._items.c.service_name == self.service_name]
        if account_id is not None:
            terms.append(self._items.c.account_id == account_id)
        return and_(*terms)

    def _locked(self, statement):
        return statement if self.dialect == "sqlite" else statement.with_for_update()

    @staticmethod
    def _decode(row) -> RepairItem:
        values = dict(row)
        values["status"] = RepairStatus(values["status"])
        return RepairItem(**values)

    async def _insert_ignore(self, session, table, values, keys):
        statement: Any
        if self.dialect == "sqlite":
            from sqlalchemy.dialects.sqlite import insert as sqlite_insert

            statement = sqlite_insert(table).values(**values)
        elif self.dialect == "postgresql":
            from sqlalchemy.dialects.postgresql import insert as postgres_insert

            statement = postgres_insert(table).values(**values)
        else:
            from sqlalchemy.dialects.mysql import insert as mysql_insert

            statement = mysql_insert(table).values(**values)
        if self.dialect == "mysql":
            # No-op on the exact primary key; errors other than duplicates still propagate.
            statement = statement.on_duplicate_key_update(**{keys[0]: table.c[keys[0]]})
        else:
            statement = statement.on_conflict_do_nothing(index_elements=keys)
        await session.execute(statement)

    async def record_failure(self, requirement: RepairRequirement) -> RepairItem:
        import hashlib

        repair_id = requirement.identity(self.service_name)
        event_id = hashlib.sha256(requirement.event_id.encode()).hexdigest()
        async with self._transaction() as session:
            now = await self._now(session)
            seed = {
                "repair_id": repair_id,
                "service_name": self.service_name,
                "account_id": requirement.account_id,
                "owner_space": requirement.owner_space,
                "uri": requirement.uri,
                "stage": requirement.stage,
                "artifact_unit": requirement.artifact_unit,
                "generation": 0,
                "snapshot": {},
                "reason": requirement.reason,
                "status": requirement.status.value,
                "next_attempt_at": now,
                "consecutive_failures": 0,
                "first_seen_at": now,
                "last_seen_at": now,
                "attempt_id": "",
                "task_id": "",
                "lease_owner": "",
                "lease_epoch": 0,
                "lease_expires_at": 0,
                "started": False,
                "checkpoint": {},
            }
            await self._insert_ignore(session, self._items, seed, ["repair_id"])
            row = (
                (
                    await session.execute(
                        self._locked(
                            select(self._items).where(
                                self._scope(requirement.account_id),
                                self._items.c.repair_id == repair_id,
                            ),
                        )
                    )
                )
                .mappings()
                .one()
            )
            seen = await session.scalar(
                select(self._events.c.event_id).where(
                    self._events.c.repair_id == repair_id,
                    self._events.c.event_id == event_id,
                )
            )
            if seen is None:
                await session.execute(
                    insert(self._events).values(
                        repair_id=repair_id,
                        event_id=event_id,
                    )
                )
                await session.execute(
                    update(self._items)
                    .where(
                        self._items.c.repair_id == repair_id,
                    )
                    .values(
                        generation=row["generation"] + 1,
                        snapshot={**requirement.snapshot, "repair_incarnation": uuid4().hex},
                        reason=requirement.reason,
                        status=requirement.status.value,
                        next_attempt_at=now,
                        last_seen_at=now,
                        consecutive_failures=0,
                        attempt_id="",
                        task_id="",
                        lease_owner="",
                        lease_expires_at=0,
                        started=False,
                        checkpoint={},
                    )
                )
            result = (
                (
                    await session.execute(
                        select(self._items).where(
                            self._items.c.repair_id == repair_id,
                        )
                    )
                )
                .mappings()
                .one()
            )
            return self._decode(result)

    async def get(self, repair_id: str, *, account_id: str) -> RepairItem | None:
        if self._sessions is None:
            raise RuntimeError("RepairStore is not loaded")
        async with self._sessions() as session:
            row = (
                (
                    await session.execute(
                        select(self._items).where(
                            self._scope(account_id),
                            self._items.c.repair_id == repair_id,
                        )
                    )
                )
                .mappings()
                .first()
            )
            return self._decode(row) if row else None

    async def list_items(self, *, account_id=None, status=None, after="", limit=100):
        if self._sessions is None:
            raise RuntimeError("RepairStore is not loaded")
        if type(limit) is not int or not 1 <= limit <= 1000:
            raise ValueError("Repair list limit must be between 1 and 1000")
        query = select(self._items).where(self._scope(account_id), self._items.c.repair_id > after)
        if status is not None:
            query = query.where(self._items.c.status == RepairStatus(status).value)
        async with self._sessions() as session:
            rows = (
                await session.execute(
                    query.order_by(
                        self._items.c.repair_id,
                    ).limit(limit)
                )
            ).mappings()
            return [self._decode(row) for row in rows]

    async def get_summary(self, *, account_id=None):
        if self._sessions is None:
            raise RuntimeError("RepairStore is not loaded")
        async with self._sessions() as session:
            rows = (
                await session.execute(
                    select(
                        self._items.c.status,
                        func.count().label("count"),
                        func.min(self._items.c.first_seen_at).label("oldest"),
                    )
                    .where(self._scope(account_id))
                    .group_by(self._items.c.status)
                )
            ).mappings()
            return {row["status"]: {"count": row["count"], "oldest": row["oldest"]} for row in rows}

    async def claim_due(self, owner: str, *, lease_seconds: float, stages=None):
        if not owner or len(owner) > 64 or lease_seconds <= 0:
            raise ValueError("Invalid repair lease")
        if stages is not None and (
            not stages or set(stages) - {"embedding", "semantic_file", "semantic_directory"}
        ):
            raise ValueError("Invalid repair stages")
        async with self._transaction() as session:
            now = await self._now(session)
            due = or_(
                and_(
                    self._items.c.status.in_(["pending", "retry_wait"]),
                    self._items.c.next_attempt_at <= now,
                ),
                and_(self._items.c.status == "inflight", self._items.c.lease_expires_at <= now),
            )
            # A short row lock supports MySQL 5.7 too; no leader/global mutex.
            row = (
                (
                    await session.execute(
                        self._locked(
                            select(self._items)
                            .where(
                                self._scope(),
                                due,
                                self._items.c.stage.in_(stages)
                                if stages is not None
                                else self._items.c.stage.is_not(None),
                            )
                            .order_by(self._items.c.next_attempt_at, self._items.c.repair_id)
                            .limit(1)
                        )
                    )
                )
                .mappings()
                .first()
            )
            if row is None:
                return None
            values = dict(row)
            values.update(
                status="inflight",
                attempt_id=uuid4().hex,
                task_id=uuid4().hex,
                lease_owner=owner,
                lease_epoch=row["lease_epoch"] + 1,
                lease_expires_at=now + lease_seconds,
                started=False,
            )
            await session.execute(
                update(self._items)
                .where(
                    self._items.c.repair_id == row["repair_id"],
                )
                .values(**values)
            )
            return self._decode(values)

    def _attempt(self, item, now):
        return and_(
            self._scope(item.account_id),
            self._items.c.repair_id == item.repair_id,
            self._items.c.generation == item.generation,
            self._items.c.attempt_id == item.attempt_id,
            self._items.c.lease_epoch == item.lease_epoch,
            self._items.c.lease_owner == item.lease_owner,
            self._items.c.status == "inflight",
            self._items.c.lease_expires_at > now,
        )

    async def _cas_result(self, session, count, item):
        if count:
            return RepairUpdate.APPLIED
        exists = await session.scalar(
            select(self._items.c.repair_id).where(
                self._scope(item.account_id),
                self._items.c.repair_id == item.repair_id,
            )
        )
        return RepairUpdate.CONFLICT if exists else RepairUpdate.NOT_FOUND

    async def start_attempt(self, item):
        async with self._transaction() as session:
            now = await self._now(session)
            result = await session.execute(
                update(self._items)
                .where(
                    self._attempt(item, now),
                    self._items.c.started == False,  # noqa: E712
                )
                .values(started=True)
            )
            return await self._cas_result(session, result.rowcount, item)

    async def validate_attempt(self, item):
        async with self._transaction() as session:
            now = await self._now(session)
            current = await session.scalar(
                select(self._items.c.repair_id).where(self._attempt(item, now))
            )
            return await self._cas_result(session, bool(current), item)

    async def renew_lease(self, item, *, lease_seconds):
        if lease_seconds <= 0:
            raise ValueError("Lease duration must be positive")
        async with self._transaction() as session:
            now = await self._now(session)
            result = await session.execute(
                update(self._items)
                .where(
                    self._attempt(item, now),
                )
                .values(lease_expires_at=now + lease_seconds)
            )
            return await self._cas_result(session, result.rowcount, item)

    async def checkpoint(self, item, values):
        async with self._transaction() as session:
            now = await self._now(session)
            result = await session.execute(
                update(self._items)
                .where(
                    self._attempt(item, now),
                )
                .values(checkpoint=values)
            )
            return await self._cas_result(session, result.rowcount, item)

    async def source_references(self, *, account_id):
        """Fault-only cleanup lookup; include shared directory member tokens."""
        async with self._transaction() as session:
            rows = (
                await session.execute(
                    select(self._items.c.uri, self._items.c.snapshot).where(
                        self._items.c.account_id == account_id,
                        self._items.c.status != RepairStatus.OBSOLETE.value,
                    )
                )
            ).all()
        references = set()
        for uri, snapshot in rows:
            if snapshot.get("source_identity"):
                references.add((uri, snapshot["source_identity"]))
            for child, value in (snapshot.get("source_manifest") or {}).items():
                references.add((child, value["identity"]))
            parent = snapshot.get("semantic_parent")
            if parent:
                references.add((parent["uri"], parent["snapshot"]["source_identity"]))
                for child, value in (parent["snapshot"].get("source_manifest") or {}).items():
                    references.add((child, value["identity"]))
        return references

    async def finish_attempt(self, item, *, status, reason="", retry_seconds=0):
        if status is not None and status not in {
            RepairStatus.RETRY_WAIT,
            RepairStatus.BLOCKED,
            RepairStatus.OBSOLETE,
        }:
            raise ValueError("Invalid repair attempt result")
        if retry_seconds < 0:
            raise ValueError("Retry delay cannot be negative")
        async with self._transaction() as session:
            now = await self._now(session)
            if status is None:
                result = await session.execute(
                    delete(self._items).where(
                        self._attempt(item, now),
                    )
                )
                if result.rowcount:
                    await session.execute(
                        delete(self._events).where(
                            self._events.c.repair_id == item.repair_id,
                        )
                    )
            else:
                result = await session.execute(
                    update(self._items)
                    .where(
                        self._attempt(item, now),
                    )
                    .values(
                        status=status.value,
                        reason=reason or item.reason,
                        next_attempt_at=now + retry_seconds,
                        lease_expires_at=0,
                        consecutive_failures=self._items.c.consecutive_failures + 1,
                    )
                )
            return await self._cas_result(session, result.rowcount, item)

    async def invalidate_source(self, *, account_id, uri, source_identity):
        async with self._transaction() as session:
            rows = (
                (
                    await session.execute(
                        self._locked(
                            select(self._items).where(
                                self._scope(account_id),
                                self._items.c.uri == uri,
                            )
                        )
                    )
                )
                .mappings()
                .all()
            )
            count = 0
            for row in rows:
                if row["snapshot"].get("source_identity") != source_identity:
                    continue
                await session.execute(
                    update(self._items)
                    .where(
                        self._items.c.repair_id == row["repair_id"],
                    )
                    .values(status="obsolete", reason="source_superseded", lease_expires_at=0)
                )
                count += 1
            return count
