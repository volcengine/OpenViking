# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Local SQLite account storage with WAL and serialized write transactions."""

from __future__ import annotations

import asyncio
import sqlite3
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any, AsyncGenerator

from argon2 import PasswordHasher
from argon2.exceptions import VerificationError
from sqlalchemy import event, exists, func, literal, select, text
from sqlalchemy.dialects.sqlite import insert
from sqlalchemy.engine import URL
from sqlalchemy.ext.asyncio import AsyncEngine, AsyncSession, async_sessionmaker
from sqlalchemy.pool import AsyncAdaptedQueuePool

from openviking.concurrency import AsyncSemaphore
from openviking.server.account_stores.credential_codec import (
    legacy_credential_lookup,
    validate_legacy_argon2,
)
from openviking.server.account_stores.sql import _DEFAULT_ACCOUNT_ID, SQLAccountStore
from openviking.server.account_stores.sql_schema import Account, Base
from openviking.server.api_keys.key_mgr import parse_api_key
from openviking.storage.sql_runtime import sql_runtime_store, wait_sql_cleanup
from openviking_cli.exceptions import InvalidArgumentError

# At most two 64-MiB legacy verifications across stores, including cancelled calls.
_LEGACY_ARGON2_SLOTS = AsyncSemaphore(2)


@sql_runtime_store
class SQLiteAccountStore(SQLAccountStore):
    """Durable account storage for processes sharing a local database."""

    provider_name = "SQLite"
    dependency_extra = "sqlite"
    SCHEMA_VERSION = 1

    async def view_source(self, account_id: str, user_id: str):
        """Read one source user's live role, memberships and active grant in one snapshot."""
        statement = text("""
            SELECT u.role, c.credential_id, c.material, g.group_id
            FROM ov_accounts a JOIN ov_accounts_users u USING(service_name,account_pk)
            JOIN ov_accounts_credentials c ON c.service_name=u.service_name
              AND c.active_user_pk=u.user_pk AND c.user_pk=u.user_pk AND c.revoked=0
            LEFT JOIN ov_accounts_group_members m ON m.service_name=u.service_name
              AND m.account_pk=u.account_pk AND m.user_pk=u.user_pk
            LEFT JOIN ov_accounts_groups g ON g.service_name=m.service_name
              AND g.account_pk=m.account_pk AND g.group_pk=m.group_pk
            WHERE a.service_name=:service AND a.account_id=:account AND u.user_id=:user
              AND a.deletion_task_id IS NULL AND u.deletion_task_id IS NULL
        """)
        async with self._session_factory() as session:
            rows = (
                await session.execute(
                    statement,
                    {"service": self._service_name, "account": account_id, "user": user_id},
                )
            ).all()
        if not rows:
            return None
        role, credential, material, _ = rows[0]
        groups = tuple(sorted({r.group_id for r in rows if r.group_id is not None}))
        return role, groups, self._credential_codec.fingerprint(credential + material)

    async def view_sources(self, source_users):
        """Read live snapshots for multiple source users in one SQLite session; missing ones map to None."""
        requested = list(dict.fromkeys(source_users))
        if not requested:
            return {}
        if len(requested) == 1:
            pair = requested[0]
            return {pair: await self.view_source(*pair)}
        found: dict[tuple[str, str], tuple[str, str, str, set[str]]] = {}
        async with self._session_factory() as session:
            for start in range(0, len(requested), 400):
                chunk = requested[start : start + 400]
                params: dict[str, Any] = {"service": self._service_name}
                values = []
                for idx, (account, user) in enumerate(chunk):
                    values.append(f"(:a{idx},:u{idx})")
                    params[f"a{idx}"], params[f"u{idx}"] = account, user
                statement = text(
                    f"""
                    WITH req(account_id, user_id) AS (VALUES {",".join(values)})
                    SELECT a.account_id, u.user_id, u.role, c.credential_id, c.material, g.group_id
                    FROM req
                    JOIN ov_accounts a ON a.service_name=:service AND a.account_id=req.account_id
                      AND a.deletion_task_id IS NULL
                    JOIN ov_accounts_users u ON u.service_name=a.service_name
                      AND u.account_pk=a.account_pk AND u.user_id=req.user_id
                      AND u.deletion_task_id IS NULL
                    JOIN ov_accounts_credentials c ON c.service_name=u.service_name
                      AND c.active_user_pk=u.user_pk AND c.user_pk=u.user_pk AND c.revoked=0
                    LEFT JOIN ov_accounts_group_members m ON m.service_name=u.service_name
                      AND m.account_pk=u.account_pk AND m.user_pk=u.user_pk
                    LEFT JOIN ov_accounts_groups g ON g.service_name=m.service_name
                      AND g.account_pk=m.account_pk AND g.group_pk=m.group_pk
                    """
                )
                rows = (await session.execute(statement, params)).all()
                for account, user, role, credential, material, group in rows:
                    pair = (account, user)
                    entry = found.get(pair)
                    if entry is None:
                        entry = (role, credential, material, set())
                        found[pair] = entry
                    if group is not None:
                        entry[3].add(group)
        return {
            pair: (
                entry[0],
                tuple(sorted(entry[3])),
                self._credential_codec.fingerprint(entry[1] + entry[2]),
            )
            if (entry := found.get(pair)) is not None
            else None
            for pair in requested
        }

    def _credential_lookup_candidates(
        self, api_key: str, account_id_hint: str | None, user_id_hint: str | None
    ) -> tuple[str, ...]:
        candidates = super()._credential_lookup_candidates(api_key, account_id_hint, user_id_hint)
        try:
            account_id, user_id, _ = parse_api_key(api_key)
        except (ValueError, UnicodeError):
            return candidates
        if (
            not account_id
            or not user_id
            or (account_id_hint is not None and account_id_hint != account_id)
            or (user_id_hint is not None and user_id_hint != user_id)
        ):
            return candidates
        return (*candidates, legacy_credential_lookup(account_id, user_id))

    async def _matches_credential(
        self, account_id: str, user_id: str, material: str, api_key: str
    ) -> bool:
        if not material.startswith("$argon2"):
            return await super()._matches_credential(account_id, user_id, material, api_key)
        validate_legacy_argon2(material)
        async with _LEGACY_ARGON2_SLOTS:
            # Keep the slot until the underlying thread stops on cancellation.
            return await wait_sql_cleanup(
                asyncio.to_thread(self._verify_legacy_argon2, material, api_key)
            )

    @staticmethod
    def _verify_legacy_argon2(material: str, api_key: str) -> bool:
        try:
            return PasswordHasher().verify(material, api_key)
        except VerificationError:
            return False

    @staticmethod
    def _connection_options(values: dict[str, object]) -> tuple[URL, dict[str, object]]:
        unknown = values.keys() - {"path", "busy_timeout_ms", "maxsize"}
        if unknown:
            raise InvalidArgumentError(
                f"Unknown SQLite account store parameters: {', '.join(sorted(unknown))}"
            )
        path = values.get("path")
        if not isinstance(path, (str, Path)) or not str(path).strip() or str(path) == ":memory:":
            raise InvalidArgumentError("SQLite account store requires a persistent database path")
        timeout = values.get("busy_timeout_ms", 5000)
        maxsize = values.get("maxsize", 10)
        for name, value in (("busy_timeout_ms", timeout), ("maxsize", maxsize)):
            if isinstance(value, bool) or not isinstance(value, int) or value <= 0:
                raise InvalidArgumentError(
                    f"SQLite account store {name} must be a positive integer"
                )
        return URL.create("sqlite+aiosqlite", database=str(Path(path).expanduser().resolve())), {
            "poolclass": AsyncAdaptedQueuePool,
            "pool_size": maxsize,
            "max_overflow": 0,
            "connect_args": {"timeout": timeout / 1000},
        }

    def _configure_engine(self, engine: AsyncEngine) -> None:
        self._write_lock = asyncio.Lock()

        @event.listens_for(engine.sync_engine, "connect")
        def configure_connection(connection: Any, _record: Any) -> None:
            connection.isolation_level = None
            cursor = connection.cursor()
            try:
                cursor.execute("PRAGMA foreign_keys=ON")
                # Unlike SQLite's default LIKE, identity filters must be case-sensitive.
                cursor.execute("PRAGMA case_sensitive_like=ON")
            finally:
                cursor.close()

        @event.listens_for(engine.sync_engine, "begin")
        def begin(connection: Any) -> None:
            write = connection.get_execution_options().get("sqlite_account_write", False)
            connection.exec_driver_sql("BEGIN IMMEDIATE" if write else "BEGIN")

    async def _initialize_schema(self, engine: AsyncEngine) -> None:
        assert self._url.database is not None
        await asyncio.to_thread(Path(self._url.database).parent.mkdir, parents=True, exist_ok=True)
        async with engine.connect() as connection:
            # journal_mode cannot change inside an explicit transaction.
            def enable_wal(sync_connection: Any) -> str:
                cursor = sync_connection.connection.dbapi_connection.cursor()
                try:
                    cursor.execute("PRAGMA journal_mode=WAL")
                    return cursor.fetchone()[0]
                finally:
                    cursor.close()

            # Switching a new database to WAL can return BUSY without honoring
            # SQLite's busy handler when multiple processes initialize together.
            loop = asyncio.get_running_loop()
            deadline = loop.time() + self._engine_options["connect_args"]["timeout"]
            while True:
                try:
                    mode = await connection.run_sync(enable_wal)
                    break
                except sqlite3.OperationalError as exc:
                    code = getattr(exc, "sqlite_errorcode", None)
                    # Error constants/attributes are absent on Python 3.10.
                    busy = code is not None and (code & 0xFF) in {5, 6}  # BUSY / LOCKED
                    if not busy and str(exc) not in {
                        "database is locked",
                        "database table is locked",
                    }:
                        raise
                    remaining = deadline - loop.time()
                    if remaining <= 0:
                        raise
                    await asyncio.sleep(min(0.05, remaining))
            if str(mode).lower() != "wal":
                raise RuntimeError("SQLite account store could not enable WAL")
            await connection.execution_options(sqlite_account_write=True)
            async with connection.begin():
                # Keep versioning separate from PRAGMA user_version used by other stores.
                await connection.execute(
                    text(
                        "CREATE TABLE IF NOT EXISTS ov_account_store_schema "
                        "(id INTEGER PRIMARY KEY CHECK (id = 1), version INTEGER NOT NULL)"
                    )
                )
                version = await connection.scalar(
                    text("SELECT version FROM ov_account_store_schema WHERE id = 1")
                )
                if version not in (None, self.SCHEMA_VERSION):
                    raise RuntimeError(f"Unsupported SQLite account schema version: {version}")
                await connection.run_sync(Base.metadata.create_all)
                if version is None:
                    await connection.execute(
                        text(
                            "INSERT INTO ov_account_store_schema (id, version) VALUES (1, :version)"
                        ),
                        {"version": self.SCHEMA_VERSION},
                    )

    def _default_account_insert(self):
        return (
            insert(Account)
            .from_select(
                ["service_name", "account_id"],
                select(literal(self._service_name), literal(_DEFAULT_ACCOUNT_ID)).where(
                    ~exists().where(Account.service_name == self._service_name)
                ),
            )
            .on_conflict_do_nothing(index_elements=["service_name", "account_id"])
        )

    def _revocation_timestamp(self):
        return func.strftime("%Y-%m-%d %H:%M:%f", "now")

    async def _bootstrap_account(self, sessions: async_sessionmaker[AsyncSession]) -> None:
        async with self._write_lock:
            async with sessions() as session:
                async with session.begin():
                    await session.connection(execution_options={"sqlite_account_write": True})
                    await session.execute(self._default_account_insert())

    async def _begin_read_snapshot(self, session: AsyncSession) -> None:
        # The engine's BEGIN hook gives rows and counts a real SQLite read snapshot.
        await session.connection()

    @asynccontextmanager
    async def _transaction(self) -> AsyncGenerator[AsyncSession, None]:
        # Serialize local writers before taking a connection; the SQLite busy timeout
        # handles writers from other stores/processes. BEGIN IMMEDIATE precedes reads.
        async with self._write_lock:
            async with self._session_factory() as session:
                async with session.begin():
                    await session.connection(execution_options={"sqlite_account_write": True})
                    yield session
