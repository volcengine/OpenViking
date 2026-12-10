# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Shared relational implementation of the account and API-key store."""

from __future__ import annotations

import asyncio
import base64
import binascii
import hashlib
import hmac
import json
import secrets
from contextlib import asynccontextmanager
from datetime import timezone
from functools import lru_cache
from typing import AsyncGenerator
from uuid import uuid4

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from sqlalchemy import (
    and_,
    bindparam,
    case,
    delete,
    func,
    insert,
    or_,
    select,
    text,
    tuple_,
    update,
)
from sqlalchemy.engine import URL
from sqlalchemy.exc import DBAPIError, IntegrityError
from sqlalchemy.ext.asyncio import (
    AsyncEngine,
    AsyncSession,
    async_sessionmaker,
    create_async_engine,
)
from sqlalchemy.orm import undefer

from openviking.core.identifiers import MAX_IDENTIFIER_LENGTH
from openviking.observability.reporting.facts import report_registry_change
from openviking.server.account_stores.base import AccountStore
from openviking.server.account_stores.models import (
    AccountRestoreOperation,
    AccountRestoreRecord,
    AccountStateExport,
    AccountSummary,
    AccountUserState,
    AuthSnapshot,
    DeletionRecord,
    GroupSummary,
    TrustedAuthSnapshot,
    UsersPage,
    UserSummary,
    frozen_file_uri,
    update_frozen_files,
    validate_frozen_files,
    validate_restore_batch,
)
from openviking.server.account_stores.sql_schema import (
    Account,
    Credential,
    Group,
    GroupMember,
    User,
)
from openviking.server.identity import (
    ACCOUNT_USER_ASSIGNABLE_ROLES,
    ACCOUNT_USER_CREATION_ROLES,
    Role,
)
from openviking.service.task_tracker_concurrency import run_to_completion
from openviking.storage.sql_runtime import (
    SQLRuntime,
    get_shared_sql_runtime,
    sql_runtime_store,
    wait_sql_cleanup,
)
from openviking.storage.sql_session import SQLAsyncSession
from openviking_cli.exceptions import (
    AlreadyExistsError,
    FailedPreconditionError,
    InvalidArgumentError,
    NotFoundError,
    PermissionDeniedError,
    UnauthenticatedError,
)
from openviking_cli.session.user_id import (
    validate_account_id,
    validate_identifier_part,
    validate_user_id,
)
from openviking_cli.utils.config.config_utils import normalize_service_name

_SQL_IDENTIFIER_MAX_LENGTH = MAX_IDENTIFIER_LENGTH
_RETAINED_REVOKED_CREDENTIALS = 10
_DEFAULT_ACCOUNT_ID = "default"


def _validate_length(value: str, name: str) -> None:
    if len(value) > _SQL_IDENTIFIER_MAX_LENGTH:
        raise InvalidArgumentError(
            f"{name} must not exceed {_SQL_IDENTIFIER_MAX_LENGTH} characters."
        )


def _validate(value: str, validator, name: str, max_length: int = 64) -> None:
    """Validate named value with validator and max_length; return None or raise."""
    if error := validator(value):
        raise InvalidArgumentError(error)
    if len(value) > max_length:
        raise InvalidArgumentError(f"{name} must not exceed {max_length} characters.")


def _validate_role(role: str) -> Role:
    if role == Role.ROOT:
        raise PermissionDeniedError("Account users cannot be assigned ROOT")
    if role not in ACCOUNT_USER_ASSIGNABLE_ROLES:
        raise InvalidArgumentError("Account user role must be user or admin.")
    return Role(role)


def _validate_creation_role(role: str) -> Role:
    """Role accepted when creating an account user; GLOBAL is creation-only."""
    if role == Role.ROOT:
        raise PermissionDeniedError("Account users cannot be assigned ROOT")
    if role not in ACCOUNT_USER_CREATION_ROLES:
        raise InvalidArgumentError("Account user role must be user, admin, or global.")
    return Role(role)


def validate_sql_restore_batch(
    operation: AccountRestoreOperation, records: list[AccountRestoreRecord]
) -> None:
    """Validate SQL restore input before opening a transaction or invalidating Redis."""
    validate_restore_batch(operation, records)
    for record in records:
        if "user_id" in record:
            _validate(
                record["user_id"],
                validate_user_id,
                "user_id",
                64 if operation == "create_user" else _SQL_IDENTIFIER_MAX_LENGTH,
            )
        if "group_id" in record:
            _validate(
                record["group_id"],
                lambda value: validate_identifier_part(value, "group_id"),
                "group_id",
                _SQL_IDENTIFIER_MAX_LENGTH,
            )
        if operation == "create_user":
            _validate_creation_role(record["role"])
        elif operation == "set_role":
            _validate_role(record["role"])
        elif operation in {"set_frozen_file", "restore_frozen_file"}:
            frozen_file_uri(record["user_id"], record["path"])


def _like_pattern(pattern: str) -> str:
    escaped = []
    for character in pattern:
        if character == "*":
            escaped.append("%")
        elif character == "?":
            escaped.append("_")
        elif character in {"%", "_", "="}:
            escaped.append("=" + character)
        else:
            escaped.append(character)
    return "".join(escaped)


def _substring_pattern(value: str) -> str:
    escaped = "".join(
        "=" + character if character in {"%", "_", "="} else character for character in value
    )
    return f"%{escaped}%"


def _credential_digest(api_key: str) -> str:
    """Return the lookup digest for a high-entropy API key."""
    return hashlib.sha256(api_key.encode()).hexdigest()


_DIGEST_CREDENTIAL_PREFIX = "sha256:v1:"
_ENCRYPTED_CREDENTIAL_PREFIX = "aesgcm:v1:"


def _deletion(record) -> DeletionRecord | None:
    if record.deletion_task_id is None:
        return None
    return DeletionRecord(
        task_id=record.deletion_task_id,
        owner_account_id=record.deletion_owner_account_id,
        owner_user_id=record.deletion_owner_user_id,
    )


def _utc_isoformat(value) -> str:
    if value.tzinfo is None:
        value = value.replace(tzinfo=timezone.utc)
    return value.astimezone(timezone.utc).isoformat()


@lru_cache(maxsize=4)
def _auth_snapshot_statement(has_account_hint: bool, has_user_hint: bool):
    """Reuse query structure; credentials and authorization are always read live."""
    predicates = [
        Credential.service_name == bindparam("auth_service_name"),
        Credential.lookup_digest == bindparam("auth_lookup_digest"),
        Credential.revoked.is_(False),
        Account.deletion_task_id.is_(None),
        User.deletion_task_id.is_(None),
    ]
    if has_account_hint:
        predicates.append(Account.account_id == bindparam("auth_account_id"))
    if has_user_hint:
        predicates.append(User.user_id == bindparam("auth_user_id"))
    return (
        select(
            Credential.credential_id,
            Credential.material,
            Account.account_id,
            User.user_id,
            User.role,
            Group.group_id,
        )
        .select_from(Credential)
        .join(
            User,
            and_(
                User.service_name == Credential.service_name,
                User.user_pk == Credential.user_pk,
            ),
        )
        .join(
            Account,
            and_(
                Account.service_name == User.service_name,
                Account.account_pk == User.account_pk,
            ),
        )
        .outerjoin(
            GroupMember,
            and_(
                GroupMember.service_name == User.service_name,
                GroupMember.account_pk == User.account_pk,
                GroupMember.user_pk == User.user_pk,
            ),
        )
        .outerjoin(
            Group,
            and_(
                Group.service_name == GroupMember.service_name,
                Group.account_pk == GroupMember.account_pk,
                Group.group_pk == GroupMember.group_pk,
            ),
        )
        .where(*predicates)
    )


@sql_runtime_store
class SQLAccountStore(AccountStore):
    """A manually provisioned relational account store scoped by service name."""

    provider_name: str
    dependency_extra: str

    def __init__(
        self,
        *,
        service_name: str,
        params: dict[str, object] | None = None,
        runtime: SQLRuntime | None = None,
        bootstrap_default_account: bool = True,
    ) -> None:
        values = dict(params or {})
        self._maintenance_batch_size = values.pop("maintenance_batch_size", 1000)
        self._maintenance_concurrency = values.pop("maintenance_concurrency", 1)
        for name, value in (
            ("maintenance_batch_size", self._maintenance_batch_size),
            ("maintenance_concurrency", self._maintenance_concurrency),
        ):
            if type(value) is not int or value < 1:
                raise InvalidArgumentError(f"{name} must be a positive integer")
        self._maintenance_semaphore = None
        self._bootstrap_default_account = bootstrap_default_account
        try:
            self._service_name = normalize_service_name(service_name)
        except ValueError as exc:
            raise InvalidArgumentError(str(exc)) from None
        _validate_length(self._service_name, "service_name")

        credential_storage = values.pop("credential_storage", "hash")
        encryption_key = values.pop("credential_encryption_key", None)
        self._credential_storage = self._validate_credential_storage(credential_storage)
        self._credential_cipher = self._new_credential_cipher(encryption_key)
        if self._credential_storage == "encrypted" and self._credential_cipher is None:
            raise InvalidArgumentError(
                f"encrypted {self.provider_name} credential storage requires "
                "credential_encryption_key"
            )
        self._url, engine_options = self._connection_options(values)
        self._engine_options = engine_options
        self._sql_runtime = runtime or get_shared_sql_runtime()
        self._sql_lease = False
        self._engine: AsyncEngine | None = None
        self._sessions: async_sessionmaker[AsyncSession] | None = None
        self._restore_lock_engine: AsyncEngine | None = None
        self._restore_lock_sessions: async_sessionmaker[AsyncSession] | None = None

    @staticmethod
    def _validate_credential_storage(mode: object) -> str:
        if mode not in {"hash", "encrypted"}:
            raise InvalidArgumentError("credential_storage must be 'hash' or 'encrypted'")
        return str(mode)

    @staticmethod
    def _new_credential_cipher(encryption_key: object) -> AESGCM | None:
        if encryption_key is None:
            return None
        if not isinstance(encryption_key, str):
            raise InvalidArgumentError("credential_encryption_key must be base64-encoded")
        try:
            key = base64.b64decode(encryption_key.encode(), altchars=b"-_", validate=True)
        except (binascii.Error, ValueError, UnicodeError) as exc:
            raise InvalidArgumentError("credential_encryption_key must be base64-encoded") from exc
        if len(key) != 32:
            raise InvalidArgumentError("credential_encryption_key must decode to exactly 32 bytes")
        return AESGCM(key)

    @staticmethod
    def _credential_associated_data(account_id: str, user_id: str) -> bytes:
        return f"{account_id}\0{user_id}".encode()

    def _encode_credential(self, account_id: str, user_id: str, api_key: str) -> str:
        if self._credential_storage == "hash":
            return _DIGEST_CREDENTIAL_PREFIX + _credential_digest(api_key)
        assert self._credential_cipher is not None
        nonce = secrets.token_bytes(12)
        ciphertext = self._credential_cipher.encrypt(
            nonce,
            api_key.encode(),
            self._credential_associated_data(account_id, user_id),
        )
        return _ENCRYPTED_CREDENTIAL_PREFIX + base64.urlsafe_b64encode(nonce + ciphertext).decode()

    def _decrypt_credential(self, account_id: str, user_id: str, material: str) -> str | None:
        if self._credential_cipher is None or not material.startswith(_ENCRYPTED_CREDENTIAL_PREFIX):
            return None
        try:
            payload = base64.urlsafe_b64decode(
                material[len(_ENCRYPTED_CREDENTIAL_PREFIX) :].encode()
            )
            return self._credential_cipher.decrypt(
                payload[:12],
                payload[12:],
                self._credential_associated_data(account_id, user_id),
            ).decode()
        except (InvalidTag, ValueError, UnicodeError):
            return None

    def _matches_credential(
        self, account_id: str, user_id: str, material: str, api_key: str
    ) -> bool:
        if material.startswith(_DIGEST_CREDENTIAL_PREFIX):
            expected = _DIGEST_CREDENTIAL_PREFIX + _credential_digest(api_key)
            return hmac.compare_digest(material, expected)
        plaintext = self._decrypt_credential(account_id, user_id, material)
        return plaintext is not None and hmac.compare_digest(plaintext, api_key)

    def _new_credential(
        self,
        account_id: str,
        user_id: str,
        user_pk: int,
        api_key: str,
        *,
        sequence: int,
    ):
        return Credential(
            credential_id=uuid4().hex,
            service_name=self._service_name,
            user_pk=user_pk,
            active_user_pk=user_pk,
            material=self._encode_credential(account_id, user_id, api_key),
            lookup_digest=_credential_digest(api_key),
            prefix=api_key[:8],
            sequence=sequence,
        )

    @staticmethod
    def _connection_options(
        values: dict[str, object],
    ) -> tuple[URL, dict[str, object]]:
        raise NotImplementedError

    def _default_account_insert(self):
        raise NotImplementedError

    def _revocation_timestamp(self):
        raise NotImplementedError

    async def load(self) -> None:
        if self._engine is not None:
            return
        await self._sql_runtime.acquire()
        self._sql_lease = True
        engine = lock_engine = None

        async def cleanup_failed_load() -> None:
            if lock_engine is not None:
                await lock_engine.dispose()
            if engine is not None:
                await engine.dispose()
            if self._sql_lease:
                self._sql_lease = False
                await self._sql_runtime.release()

        try:
            engine = create_async_engine(self._url, **self._engine_options)
            sessions: async_sessionmaker[AsyncSession] = async_sessionmaker(
                engine, class_=SQLAsyncSession, expire_on_commit=False
            )
            async with sessions() as session:
                for model in (Account, User, Group, GroupMember, Credential):
                    await session.execute(select(*model.__table__.columns).limit(1))
                if self._bootstrap_default_account:
                    await session.execute(self._default_account_insert())
                    await session.commit()
            # Long-lived advisory locks must not consume the connections used
            # by preflight and batch writes, even when the business pool is one.
            # At most two lock connections per store; further restores wait here.
            lock_engine = create_async_engine(
                self._url,
                **{**self._engine_options, "pool_size": 2, "max_overflow": 0},
            )
            lock_sessions = async_sessionmaker(
                lock_engine, class_=SQLAsyncSession, expire_on_commit=False
            )
        except ImportError:
            await wait_sql_cleanup(cleanup_failed_load())
            raise RuntimeError(
                f"{self.provider_name} account storage requires openviking[{self.dependency_extra}]"
            ) from None
        except DBAPIError as exc:
            await wait_sql_cleanup(cleanup_failed_load())
            original_args = getattr(exc.orig, "args", ())
            error_code = original_args[0] if original_args else None
            message = str(exc).lower()
            if (
                error_code in {1054, 1146}
                or getattr(exc.orig, "sqlstate", None) in {"42P01", "42703"}
                or any(
                    marker in message
                    for marker in ("unknown column", "doesn't exist", "does not exist")
                )
            ):
                raise RuntimeError(
                    f"{self.provider_name} account schema is missing or incompatible; create "
                    "all configured relational tables before starting"
                ) from exc
            raise
        except BaseException:
            await wait_sql_cleanup(cleanup_failed_load())
            raise
        self._engine = engine
        self._sessions = sessions
        self._restore_lock_engine = lock_engine
        self._restore_lock_sessions = lock_sessions

    async def close(self) -> None:

        async def cleanup() -> None:
            if self._restore_lock_engine is not None:
                await self._restore_lock_engine.dispose()
            self._restore_lock_engine = None
            self._restore_lock_sessions = None
            if self._engine is not None:
                await self._engine.dispose()
            self._engine = None
            self._sessions = None
            if self._sql_lease:
                self._sql_lease = False
                await self._sql_runtime.release()

        await wait_sql_cleanup(cleanup())

    @property
    def _session_factory(self) -> async_sessionmaker[AsyncSession]:
        assert self._sessions is not None
        return self._sessions

    @asynccontextmanager
    async def _transaction(self) -> AsyncGenerator[AsyncSession, None]:
        async with self._session_factory() as session:
            async with session.begin():
                yield session

    async def _lock_account(self, session: AsyncSession, account_id: str):
        account = await session.scalar(
            select(Account)
            .where(
                Account.service_name == self._service_name,
                Account.account_id == account_id,
            )
            .with_for_update()
        )
        if account is None:
            raise NotFoundError(account_id, "account")
        return account

    async def _lock_user(self, session: AsyncSession, account, user_id: str):
        user = await session.scalar(
            select(User)
            .where(
                User.service_name == self._service_name,
                User.account_pk == account.account_pk,
                User.user_id == user_id,
            )
            .with_for_update()
        )
        if user is None:
            raise NotFoundError(user_id, "user")
        return user

    @staticmethod
    def _require_active(record) -> None:
        deletion = _deletion(record)
        if deletion:
            raise FailedPreconditionError(
                "Identity deletion is in progress", details={"task_id": deletion["task_id"]}
            )

    async def _protect_last_admin(self, session: AsyncSession, account, user) -> None:
        if user.role != Role.ADMIN or user.deletion_task_id:
            return
        if await self._count_active_admins(session, account) <= 1:
            raise FailedPreconditionError("Cannot remove the last active account admin")

    async def _count_active_admins(self, session: AsyncSession, account) -> int:
        return await session.scalar(
            select(func.count())
            .select_from(User)
            .where(
                User.service_name == self._service_name,
                User.account_pk == account.account_pk,
                User.role == Role.ADMIN,
                User.deletion_task_id.is_(None),
            )
        )

    @staticmethod
    def _account_summary(account, user_count: int) -> AccountSummary:
        return {
            "account_id": account.account_id,
            "created_at": _utc_isoformat(account.created_at),
            "user_count": user_count,
            "status": "deleting" if account.deletion_task_id else "active",
            **({"task_id": account.deletion_task_id} if account.deletion_task_id else {}),
        }

    async def get_account(self, account_id: str) -> AccountSummary | None:
        async with self._session_factory() as session:
            row = (
                await session.execute(
                    select(Account, func.count(User.user_pk))
                    .outerjoin(
                        User,
                        and_(
                            User.service_name == Account.service_name,
                            User.account_pk == Account.account_pk,
                        ),
                    )
                    .where(
                        Account.service_name == self._service_name,
                        Account.account_id == account_id,
                    )
                    .group_by(Account.account_pk)
                )
            ).one_or_none()
        return self._account_summary(*row) if row else None

    @asynccontextmanager
    async def _maintenance_read(self):
        """Admit scans on the SQL loop, before taking a pooled connection."""
        loop = asyncio.get_running_loop()
        semaphore = self._maintenance_semaphore
        if semaphore is None or semaphore[0] is not loop:
            semaphore = (loop, asyncio.Semaphore(self._maintenance_concurrency))
            self._maintenance_semaphore = semaphore
        async with semaphore[1]:
            yield

    async def export_account_state(self, account_id: str) -> AccountStateExport | None:
        """Export one account under one admission gate, paging without credentials."""
        async with self._maintenance_read():
            async with self._session_factory() as session:
                row = (
                    await session.execute(
                        select(Account.account_pk, Account.deletion_task_id).where(
                            Account.service_name == self._service_name,
                            Account.account_id == account_id,
                        )
                    )
                ).one_or_none()
            if row is None:
                return None
            account_pk, deletion_task_id = row
            if deletion_task_id is not None:
                return AccountStateExport(status="deleting", users={}, groups={})
            states = {}
            statement = (
                select(
                    User.user_id,
                    User.role,
                    User.frozen_files,
                    User.deletion_task_id.is_not(None),
                )
                .where(User.service_name == self._service_name, User.account_pk == account_pk)
                .order_by(User.user_id)
                .limit(self._maintenance_batch_size)
            )
            cursor = None
            while True:
                page = statement if cursor is None else statement.where(User.user_id > cursor)
                async with self._session_factory() as session:
                    rows = (await session.execute(page)).all()
                for user_id, role, value, deleting in rows:
                    states[user_id] = AccountUserState(
                        role=role,
                        frozen_files=validate_frozen_files(
                            json.loads(value) if value is not None else [], user_id
                        ),
                        deleting=bool(deleting),
                    )
                if len(rows) < self._maintenance_batch_size:
                    break
                cursor = rows[-1][0]
                await asyncio.sleep(0)
            groups: dict[str, list[str]] = {}
            group_statement = (
                select(Group.group_id)
                .where(
                    Group.service_name == self._service_name,
                    Group.account_pk == account_pk,
                )
                .order_by(Group.group_id)
                .limit(self._maintenance_batch_size)
            )
            group_cursor = None
            while True:
                page = group_statement
                if group_cursor is not None:
                    page = page.where(Group.group_id > group_cursor)
                async with self._session_factory() as session:
                    rows = (await session.execute(page)).all()
                for (group_id,) in rows:
                    groups[group_id] = []
                if len(rows) < self._maintenance_batch_size:
                    break
                group_cursor = rows[-1][0]
                await asyncio.sleep(0)
            # Driving this query from GroupMember lets the composite primary key
            # provide the cursor order without sorting the entire joined account.
            statement = (
                select(GroupMember.group_pk, GroupMember.user_pk, Group.group_id, User.user_id)
                .select_from(GroupMember)
                .join(
                    Group,
                    and_(
                        Group.service_name == GroupMember.service_name,
                        Group.account_pk == GroupMember.account_pk,
                        Group.group_pk == GroupMember.group_pk,
                    ),
                )
                .join(
                    User,
                    and_(
                        User.service_name == GroupMember.service_name,
                        User.account_pk == GroupMember.account_pk,
                        User.user_pk == GroupMember.user_pk,
                    ),
                )
                .where(
                    GroupMember.service_name == self._service_name,
                    GroupMember.account_pk == account_pk,
                )
                .order_by(GroupMember.group_pk, GroupMember.user_pk)
                .limit(self._maintenance_batch_size)
            )
            cursor = None
            while True:
                page = statement
                if cursor is not None:
                    # Expand the lexicographic comparison so MySQL can range-scan
                    # every part of the composite primary key.
                    page = page.where(
                        or_(
                            GroupMember.group_pk > cursor[0],
                            and_(
                                GroupMember.group_pk == cursor[0],
                                GroupMember.user_pk > cursor[1],
                            ),
                        )
                    )
                async with self._session_factory() as session:
                    rows = (await session.execute(page)).all()
                for _, _, group_id, user_id in rows:
                    groups.setdefault(group_id, []).append(user_id)
                if len(rows) < self._maintenance_batch_size:
                    break
                cursor = rows[-1][:2]
                await asyncio.sleep(0)
            for members in groups.values():
                members.sort()
            return AccountStateExport(
                status="active", users=states, groups=dict(sorted(groups.items()))
            )

    async def get_frozen_files(self, account_id: str, user_id: str) -> tuple[str, ...]:
        async with self._session_factory() as session:
            value = await session.scalar(
                select(User.frozen_files)
                .join(
                    Account,
                    and_(
                        User.service_name == Account.service_name,
                        User.account_pk == Account.account_pk,
                    ),
                )
                .where(
                    Account.service_name == self._service_name,
                    Account.account_id == account_id,
                    User.user_id == user_id,
                )
            )
        paths = validate_frozen_files(json.loads(value) if value is not None else [], user_id)
        return paths

    async def list_frozen_files(self, account_id: str) -> dict[str, tuple[str, ...]]:
        async with self._session_factory() as session:
            rows = (
                await session.execute(
                    select(User.user_id, User.frozen_files)
                    .join(
                        Account,
                        and_(
                            User.service_name == Account.service_name,
                            User.account_pk == Account.account_pk,
                        ),
                    )
                    .where(
                        Account.service_name == self._service_name,
                        Account.account_id == account_id,
                    )
                )
            ).all()
        return {
            user_id: validate_frozen_files(json.loads(value) if value is not None else [], user_id)
            for user_id, value in rows
        }

    async def set_frozen_file(
        self, account_id: str, user_id: str, path: str, frozen: bool
    ) -> tuple[str, ...]:
        uri = frozen_file_uri(user_id, path)
        async with self._transaction() as session:
            account = await session.scalar(
                select(Account)
                .where(Account.service_name == self._service_name, Account.account_id == account_id)
                .with_for_update(read=True)
            )
            if account is None:
                raise NotFoundError(account_id, "account")
            self._require_active(account)
            user = await self._lock_user(session, account, user_id)
            if frozen:
                self._require_active(user)
                if user.role != Role.USER:
                    raise PermissionDeniedError("Frozen files require a USER target")
            await session.refresh(user, ["frozen_files"])
            paths = update_frozen_files(
                json.loads(user.frozen_files) if user.frozen_files is not None else [],
                user_id,
                uri,
                frozen,
            )
            user.frozen_files = json.dumps(paths) if paths else None
        return paths

    async def get_user(self, account_id: str, user_id: str) -> UserSummary | None:
        async with self._session_factory() as session:
            user = await session.scalar(
                select(User)
                .join(
                    Account,
                    and_(
                        Account.service_name == User.service_name,
                        Account.account_pk == User.account_pk,
                    ),
                )
                .where(
                    User.service_name == self._service_name,
                    Account.account_id == account_id,
                    User.user_id == user_id,
                )
            )
        return UserSummary(user_id=user.user_id, role=user.role) if user else None

    async def create_account(
        self,
        account_id: str,
        admin_user_id: str,
        *,
        lease_ref: object | None = None,
    ) -> None:
        del lease_ref
        _validate(account_id, validate_account_id, "account_id")
        _validate(admin_user_id, validate_user_id, "admin_user_id")
        try:
            async with self._transaction() as session:
                account = Account(service_name=self._service_name, account_id=account_id)
                session.add(account)
                await session.flush()
                session.add(
                    User(
                        service_name=self._service_name,
                        account_pk=account.account_pk,
                        user_id=admin_user_id,
                        role=Role.ADMIN,
                    )
                )
                await session.flush()
        except IntegrityError as exc:
            raise AlreadyExistsError(account_id, "account") from exc

    async def create_account_with_api_key(
        self,
        account_id: str,
        admin_user_id: str,
        api_key: str,
        *,
        lease_ref: object | None = None,
    ) -> None:
        del lease_ref
        _validate(account_id, validate_account_id, "account_id")
        _validate(admin_user_id, validate_user_id, "admin_user_id")
        try:
            async with self._transaction() as session:
                account = Account(service_name=self._service_name, account_id=account_id)
                session.add(account)
                await session.flush()
                user = User(
                    service_name=self._service_name,
                    account_pk=account.account_pk,
                    user_id=admin_user_id,
                    role=Role.ADMIN,
                )
                session.add(user)
                await session.flush()
                session.add(
                    self._new_credential(
                        account_id,
                        admin_user_id,
                        user.user_pk,
                        api_key,
                        sequence=1,
                    )
                )
        except IntegrityError as exc:
            raise AlreadyExistsError(account_id, "account") from exc

    @asynccontextmanager
    async def account_restore_guard(self, account_id: str):
        # Context managers are not wrapped by sql_runtime_store. Keep the retained
        # connection on the same runtime loop as the ordinary batch transactions.
        guard = self._account_restore_guard(account_id)
        owned = False

        async def acquire():
            nonlocal owned
            await guard.__aenter__()
            owned = True

        try:
            await run_to_completion(lambda: self._sql_runtime.run(acquire))
            yield
        finally:
            if owned:
                await wait_sql_cleanup(
                    self._sql_runtime.run(lambda: guard.__aexit__(None, None, None))
                )

    @asynccontextmanager
    async def _account_restore_guard(self, account_id: str):
        """Hold an advisory lock in a separate, bounded pool throughout restore."""
        _validate(account_id, validate_account_id, "account_id", _SQL_IDENTIFIER_MAX_LENGTH)
        digest = hashlib.sha256(f"ovpack:{self._service_name}:{account_id}".encode()).digest()
        postgres = self.provider_name == "PostgreSQL"
        key = int.from_bytes(digest[:8], "big", signed=True) if postgres else digest.hex()
        acquire = (
            "SELECT pg_try_advisory_xact_lock(:key)" if postgres else "SELECT GET_LOCK(:key, 0)"
        )
        assert self._restore_lock_sessions is not None
        async with self._restore_lock_sessions() as session, session.begin():
            try:
                acquired = await session.scalar(text(acquire), {"key": key})
                if not acquired:
                    raise FailedPreconditionError(
                        "Another account restore is in progress. Please retry."
                    )
                yield
            finally:
                if not postgres:
                    try:
                        await wait_sql_cleanup(
                            session.scalar(text("SELECT RELEASE_LOCK(:key)"), {"key": key})
                        )
                    except BaseException:
                        # MySQL named locks survive rollback. Never return a
                        # connection with an uncertain lock to the pool.
                        await wait_sql_cleanup(session.invalidate())
                        raise

    async def restore_batch(
        self,
        account_id: str,
        operation: AccountRestoreOperation,
        records: list[AccountRestoreRecord],
    ) -> None:
        """Commit at most 100 identity/membership rows under one account lock."""
        validate_sql_restore_batch(operation, records)
        if not records:
            return
        try:
            async with self._transaction() as session:
                account = await self._lock_account(session, account_id)
                self._require_active(account)
                scope = {"service_name": self._service_name, "account_pk": account.account_pk}
                if operation in {"create_user", "create_group"}:
                    model = User if operation == "create_user" else Group
                    # Core executemany avoids one INSERT/returned auto-increment key
                    # per ORM object; later membership batches read the real keys.
                    await session.execute(
                        insert(model.__table__), [{**scope, **record} for record in records]
                    )
                elif operation == "set_role":
                    users = await self._restore_batch_users(session, account, records)
                    roles = {}
                    for record in records:
                        user_id, role = record["user_id"], record["role"]
                        user = users.get(user_id)
                        if user is None:
                            raise NotFoundError(user_id, "user")
                        self._require_active(user)
                        if user.role == Role.GLOBAL:
                            raise InvalidArgumentError(
                                "GLOBAL identities cannot change roles; delete and recreate instead."
                            )
                        roles[user_id] = role
                    admin_delta = sum(
                        int(role == Role.ADMIN) - int(users[user_id].role == Role.ADMIN)
                        for user_id, role in roles.items()
                    )
                    if admin_delta < 0:
                        count = await self._count_active_admins(session, account)
                        if count + admin_delta <= 0:
                            raise FailedPreconditionError(
                                "Cannot demote the last active account admin"
                            )
                    for user_id, role in roles.items():
                        users[user_id].role = role
                elif operation in {"set_frozen_file", "restore_frozen_file"}:
                    users = await self._restore_batch_users(session, account, records, frozen=True)
                    for record in records:
                        user_id, frozen = record["user_id"], record["frozen"]
                        user = users.get(user_id)
                        if user is None:
                            raise NotFoundError(user_id, "user")
                        if frozen:
                            self._require_active(user)
                            if operation == "set_frozen_file" and user.role != Role.USER:
                                raise PermissionDeniedError("Frozen files require a USER target")
                        paths = update_frozen_files(
                            json.loads(user.frozen_files) if user.frozen_files is not None else [],
                            user_id,
                            frozen_file_uri(user_id, record["path"]),
                            frozen,
                        )
                        user.frozen_files = json.dumps(paths) if paths else None
                else:
                    await self._restore_batch_members(session, account, operation, records)
        except IntegrityError as exc:
            if operation not in {"create_user", "create_group"}:
                raise
            kind = "user" if operation == "create_user" else "group"
            raise AlreadyExistsError("account restore batch", kind) from exc

    async def _restore_batch_users(self, session, account, records, *, frozen=False):
        return {
            user.user_id: user
            for user in (
                await session.scalars(
                    select(User)
                    .options(*([undefer(User.frozen_files)] if frozen else []))
                    .where(
                        User.service_name == self._service_name,
                        User.account_pk == account.account_pk,
                        User.user_id.in_(sorted({record["user_id"] for record in records})),
                    )
                    .order_by(User.user_pk)
                    .with_for_update()
                )
            ).all()
        }

    async def _restore_batch_members(self, session, account, operation, records):
        groups = {
            group.group_id: group
            for group in (
                await session.scalars(
                    select(Group)
                    .where(
                        Group.service_name == self._service_name,
                        Group.account_pk == account.account_pk,
                        Group.group_id.in_(sorted({record["group_id"] for record in records})),
                    )
                    .order_by(Group.group_pk)
                    .with_for_update()
                )
            ).all()
        }
        users = await self._restore_batch_users(session, account, records)
        pairs = set()
        for record in records:
            group = groups.get(record["group_id"])
            if group is None:
                raise NotFoundError(record["group_id"], "group")
            user = users.get(record["user_id"])
            if operation == "add_member":
                if user is None:
                    raise NotFoundError(record["user_id"], "user")
                self._require_active(user)
            if user is not None:
                pairs.add((group.group_pk, user.user_pk))
        if not pairs:
            return
        predicate = (
            GroupMember.service_name == self._service_name,
            GroupMember.account_pk == account.account_pk,
            tuple_(GroupMember.group_pk, GroupMember.user_pk).in_(sorted(pairs)),
        )
        if operation == "remove_member":
            await session.execute(delete(GroupMember).where(*predicate))
        else:
            existing = set(
                (
                    await session.execute(
                        select(GroupMember.group_pk, GroupMember.user_pk).where(*predicate)
                    )
                ).all()
            )
            if added := pairs - existing:
                await session.execute(
                    insert(GroupMember.__table__),
                    [
                        {
                            "service_name": self._service_name,
                            "account_pk": account.account_pk,
                            "group_pk": group_pk,
                            "user_pk": user_pk,
                        }
                        for group_pk, user_pk in sorted(added)
                    ],
                )

    async def create_user(self, account_id: str, user_id: str, role: str) -> None:
        _validate(user_id, validate_user_id, "user_id")
        role = _validate_creation_role(role)
        try:
            async with self._transaction() as session:
                account = await self._lock_account(session, account_id)
                self._require_active(account)
                session.add(
                    User(
                        service_name=self._service_name,
                        account_pk=account.account_pk,
                        user_id=user_id,
                        role=role,
                    )
                )
                await session.flush()
        except IntegrityError as exc:
            raise AlreadyExistsError(user_id, "user") from exc

    async def create_user_with_api_key(
        self,
        account_id: str,
        user_id: str,
        role: str,
        api_key: str,
    ) -> None:
        _validate(user_id, validate_user_id, "user_id")
        role = _validate_creation_role(role)
        try:
            async with self._transaction() as session:
                account = await self._lock_account(session, account_id)
                self._require_active(account)
                user = User(
                    service_name=self._service_name,
                    account_pk=account.account_pk,
                    user_id=user_id,
                    role=role,
                )
                session.add(user)
                await session.flush()
                session.add(
                    self._new_credential(
                        account_id,
                        user_id,
                        user.user_pk,
                        api_key,
                        sequence=1,
                    )
                )
        except IntegrityError as exc:
            raise AlreadyExistsError(user_id, "user") from exc

    async def delete_account(self, account_id: str) -> None:
        async with self._transaction() as session:
            await session.delete(await self._lock_account(session, account_id))

    async def list_accounts(
        self,
        name_filter: str | None = None,
        limit: int | None = None,
        page: int = 1,
        query_filter: str | None = None,
    ) -> list[AccountSummary]:
        predicates = [Account.service_name == self._service_name]
        if name_filter:
            predicates.append(Account.account_id.like(_like_pattern(name_filter), escape="="))
        if query := (query_filter or "").strip():
            predicates.append(
                func.lower(Account.account_id).like(
                    _substring_pattern(query.casefold()),
                    escape="=",
                )
            )
        statement = (
            select(Account, func.count(User.user_pk))
            .outerjoin(
                User,
                and_(
                    User.service_name == Account.service_name,
                    User.account_pk == Account.account_pk,
                ),
            )
            .where(*predicates)
            .group_by(Account.account_pk)
            .order_by(Account.created_at, Account.account_id)
        )
        if limit is not None:
            statement = statement.limit(limit).offset((max(1, page) - 1) * limit)
        async with self._session_factory() as session:
            rows = (await session.execute(statement)).all()
        return [self._account_summary(account, count) for account, count in rows]

    async def list_users_page(
        self,
        account_id: str,
        limit: int | None = 100,
        name_filter: str | None = None,
        role_filter: str | None = None,
        page: int = 1,
        query_filter: str | None = None,
        fresh: bool = False,
    ) -> UsersPage:
        del fresh
        async with self._session_factory() as session:
            # One HTTP response must derive its rows and summary from one MVCC snapshot.
            await session.connection(execution_options={"isolation_level": "REPEATABLE READ"})
            account = await self._account_for_read(session, account_id)
            base = [
                User.service_name == self._service_name,
                User.account_pk == account.account_pk,
                User.deletion_task_id.is_(None),
            ]
            account_total, manager_count = (
                await session.execute(
                    select(
                        func.count(),
                        func.coalesce(func.sum(case((User.role == Role.ADMIN, 1), else_=0)), 0),
                    ).where(*base)
                )
            ).one()
            key_count = await session.scalar(
                select(func.count())
                .select_from(Credential)
                .join(
                    User,
                    and_(
                        User.service_name == Credential.service_name,
                        User.user_pk == Credential.user_pk,
                    ),
                )
                .where(*base, Credential.revoked.is_(False))
            )
            filters = list(base)
            if name_filter:
                filters.append(User.user_id.like(_like_pattern(name_filter), escape="="))
            if role_filter:
                filters.append(User.role == role_filter)
            if query := (query_filter or "").strip():
                filters.append(
                    func.lower(User.user_id).like(
                        _substring_pattern(query.casefold()),
                        escape="=",
                    )
                )
            total = await session.scalar(select(func.count()).select_from(User).where(*filters))
            statement = select(User).where(*filters).order_by(User.created_at, User.user_pk)
            if limit is not None:
                statement = statement.limit(limit).offset((max(1, page) - 1) * limit)
            users = list((await session.scalars(statement)).all())
            credentials = {}
            if users:
                credentials = {
                    credential.user_pk: credential
                    for credential in (
                        await session.scalars(
                            select(Credential).where(
                                Credential.service_name == self._service_name,
                                Credential.user_pk.in_([user.user_pk for user in users]),
                                Credential.revoked.is_(False),
                            )
                        )
                    )
                }
        result: list[UserSummary] = []
        for user in users:
            row: UserSummary = {"user_id": user.user_id, "role": user.role}
            if credential := credentials.get(user.user_pk):
                api_key = self._decrypt_credential(account_id, user.user_id, credential.material)
                if api_key is None:
                    row["key_prefix"] = credential.prefix
                else:
                    row["api_key"] = api_key
            result.append(row)
        return {
            "users": result,
            "total": total,
            "account_total": account_total,
            "manager_count": manager_count,
            "key_count": key_count,
        }

    async def set_role(self, account_id: str, user_id: str, role: str) -> None:
        role = _validate_role(role)
        async with self._transaction() as session:
            account = await self._lock_account(session, account_id)
            self._require_active(account)
            user = await self._lock_user(session, account, user_id)
            self._require_active(user)
            if user.role == Role.GLOBAL:
                raise InvalidArgumentError(
                    "GLOBAL identities cannot change roles; delete and recreate instead."
                )
            if role != Role.ADMIN:
                await self._protect_last_admin(session, account, user)
            user.role = role

    async def ensure_trusted_identities(self, identities: dict[str, set[str]]) -> dict[str, int]:
        for account_id, user_ids in identities.items():
            _validate(account_id, validate_account_id, "account_id", _SQL_IDENTIFIER_MAX_LENGTH)
            for user_id in user_ids:
                _validate(user_id, validate_user_id, "user_id", _SQL_IDENTIFIER_MAX_LENGTH)
        created_accounts = 0
        created_users = 0
        for account_id, user_ids in identities.items():
            if not user_ids:
                continue
            created_account = False
            async with self._transaction() as session:
                account = await session.scalar(
                    select(Account)
                    .where(
                        Account.service_name == self._service_name,
                        Account.account_id == account_id,
                    )
                    .with_for_update()
                )
                if account is None:
                    _validate(account_id, validate_account_id, "account_id")
                    try:
                        async with session.begin_nested():
                            account = Account(
                                service_name=self._service_name,
                                account_id=account_id,
                            )
                            session.add(account)
                            await session.flush()
                        created_account = True
                    except IntegrityError:
                        account = await self._lock_account(session, account_id)
                if account.deletion_task_id:
                    continue
                existing = set(
                    (
                        await session.scalars(
                            select(User.user_id).where(
                                User.service_name == self._service_name,
                                User.account_pk == account.account_pk,
                                User.user_id.in_(user_ids),
                            )
                        )
                    ).all()
                )
                new_users = sorted(user_ids - existing)
                for user_id in new_users:
                    _validate(user_id, validate_user_id, "user_id")
                    session.add(
                        User(
                            service_name=self._service_name,
                            account_pk=account.account_pk,
                            user_id=user_id,
                            role=Role.USER,
                        )
                    )
            # The transaction has committed. A later account failure must not
            # suppress these facts, and a retried batch will find these rows.
            if created_account:
                created_accounts += 1
                report_registry_change(
                    "space_change", account_id, "", "created", registration_source="trusted_auto"
                )
            created_users += len(new_users)
            for user_id in new_users:
                report_registry_change(
                    "membership_change",
                    account_id,
                    user_id,
                    "created",
                    role="user",
                    registration_source="trusted_auto",
                )
        return {"created_accounts": created_accounts, "created_users": created_users}

    async def begin_deletion(
        self,
        account_id: str,
        user_id: str | None,
        *,
        task_id: str,
        owner_account_id: str,
        owner_user_id: str,
    ) -> tuple[DeletionRecord, bool]:
        _validate_length(owner_account_id, "owner_account_id")
        _validate_length(owner_user_id, "owner_user_id")
        async with self._transaction() as session:
            account = await self._lock_account(session, account_id)
            record = account
            if user_id is not None:
                self._require_active(account)
                record = await self._lock_user(session, account, user_id)
                await self._protect_last_admin(session, account, record)
            if current := _deletion(record):
                return current, False
            record.deletion_task_id = task_id
            record.deletion_owner_account_id = owner_account_id
            record.deletion_owner_user_id = owner_user_id
            return DeletionRecord(
                task_id=task_id,
                owner_account_id=owner_account_id,
                owner_user_id=owner_user_id,
            ), True

    async def replace_deletion_task(
        self,
        account_id: str,
        user_id: str | None,
        *,
        expected_task_id: str,
        task_id: str,
        owner_account_id: str,
        owner_user_id: str,
    ) -> DeletionRecord:
        _validate_length(owner_account_id, "owner_account_id")
        _validate_length(owner_user_id, "owner_user_id")
        async with self._transaction() as session:
            account = await self._lock_account(session, account_id)
            record = account
            if user_id is not None:
                self._require_active(account)
                record = await self._lock_user(session, account, user_id)
            current = _deletion(record)
            if current is None or current["task_id"] != expected_task_id:
                return current or DeletionRecord()
            record.deletion_task_id = task_id
            record.deletion_owner_account_id = owner_account_id
            record.deletion_owner_user_id = owner_user_id
            return DeletionRecord(
                task_id=task_id,
                owner_account_id=owner_account_id,
                owner_user_id=owner_user_id,
            )

    async def finish_deletion(self, account_id: str, user_id: str | None, task_id: str) -> bool:
        async with self._transaction() as session:
            try:
                account = await self._lock_account(session, account_id)
            except NotFoundError:
                return False
            if user_id is None:
                if account.deletion_task_id != task_id:
                    return False
                await session.delete(account)
                return True
            if account.deletion_task_id:
                return False
            try:
                user = await self._lock_user(session, account, user_id)
            except NotFoundError:
                return False
            if user.deletion_task_id != task_id:
                return False
            await session.delete(user)
            return True

    async def get_deletion(
        self, account_id: str, user_id: str | None = None
    ) -> DeletionRecord | None:
        if user_id is None:
            async with self._session_factory() as session:
                account = await session.scalar(
                    select(Account).where(
                        Account.service_name == self._service_name,
                        Account.account_id == account_id,
                    )
                )
            return _deletion(account) if account else None

        async with self._session_factory() as session:
            row = (
                await session.execute(
                    select(Account, User)
                    .outerjoin(
                        User,
                        and_(
                            User.service_name == Account.service_name,
                            User.account_pk == Account.account_pk,
                            User.user_id == user_id,
                        ),
                    )
                    .where(
                        Account.service_name == self._service_name,
                        Account.account_id == account_id,
                    )
                )
            ).one_or_none()
        if row is None:
            return None
        account, user = row
        return _deletion(account) or (_deletion(user) if user else None)

    async def iter_deletions(self) -> list[tuple[str, str | None, DeletionRecord]]:
        async with self._session_factory() as session:
            accounts = (
                await session.scalars(
                    select(Account).where(
                        Account.service_name == self._service_name,
                        Account.deletion_task_id.is_not(None),
                    )
                )
            ).all()
            users = (
                await session.execute(
                    select(Account.account_id, User)
                    .join(
                        User,
                        and_(
                            User.service_name == Account.service_name,
                            User.account_pk == Account.account_pk,
                        ),
                    )
                    .where(
                        Account.service_name == self._service_name,
                        Account.deletion_task_id.is_(None),
                        User.deletion_task_id.is_not(None),
                    )
                )
            ).all()
        return [(account.account_id, None, _deletion(account)) for account in accounts] + [
            (account_id, user.user_id, _deletion(user)) for account_id, user in users
        ]

    async def create_group(self, account_id: str, group_id: str) -> GroupSummary:
        _validate(
            group_id,
            lambda value: validate_identifier_part(value, "group_id"),
            "group_id",
            _SQL_IDENTIFIER_MAX_LENGTH,
        )
        try:
            async with self._transaction() as session:
                account = await self._lock_account(session, account_id)
                self._require_active(account)
                session.add(
                    Group(
                        service_name=self._service_name,
                        account_pk=account.account_pk,
                        group_id=group_id,
                    )
                )
                await session.flush()
        except IntegrityError as exc:
            raise AlreadyExistsError(group_id, "group") from exc
        return GroupSummary(group_id=group_id, member_count=0)

    async def _account_for_read(self, session: AsyncSession, account_id: str):
        account = await session.scalar(
            select(Account).where(
                Account.service_name == self._service_name,
                Account.account_id == account_id,
            )
        )
        if account is None:
            raise NotFoundError(account_id, "account")
        return account

    async def get_groups(self, account_id: str) -> list[GroupSummary]:
        async with self._session_factory() as session:
            account = await self._account_for_read(session, account_id)
            rows = (
                await session.execute(
                    select(Group.group_id, func.count(GroupMember.user_pk))
                    .outerjoin(
                        GroupMember,
                        and_(
                            GroupMember.service_name == Group.service_name,
                            GroupMember.account_pk == Group.account_pk,
                            GroupMember.group_pk == Group.group_pk,
                        ),
                    )
                    .where(
                        Group.service_name == self._service_name,
                        Group.account_pk == account.account_pk,
                    )
                    .group_by(Group.group_pk)
                    .order_by(Group.group_id)
                )
            ).all()
        return [GroupSummary(group_id=group_id, member_count=count) for group_id, count in rows]

    async def get_group_members(self, account_id: str, group_id: str) -> list[str]:
        async with self._session_factory() as session:
            account = await self._account_for_read(session, account_id)
            group = await session.scalar(
                select(Group).where(
                    Group.service_name == self._service_name,
                    Group.account_pk == account.account_pk,
                    Group.group_id == group_id,
                )
            )
            if group is None:
                raise NotFoundError(group_id, "group")
            return list(
                (
                    await session.scalars(
                        select(User.user_id)
                        .join(
                            GroupMember,
                            and_(
                                GroupMember.service_name == User.service_name,
                                GroupMember.account_pk == User.account_pk,
                                GroupMember.user_pk == User.user_pk,
                            ),
                        )
                        .where(
                            GroupMember.service_name == self._service_name,
                            GroupMember.account_pk == account.account_pk,
                            GroupMember.group_pk == group.group_pk,
                        )
                        .order_by(User.user_id)
                    )
                ).all()
            )

    async def get_user_group_ids(self, account_id: str, user_id: str) -> tuple[str, ...]:
        async with self._session_factory() as session:
            group_ids = (
                await session.scalars(
                    select(Group.group_id)
                    .select_from(Account)
                    .join(
                        User,
                        and_(
                            User.service_name == Account.service_name,
                            User.account_pk == Account.account_pk,
                        ),
                    )
                    .outerjoin(
                        GroupMember,
                        and_(
                            GroupMember.service_name == User.service_name,
                            GroupMember.account_pk == User.account_pk,
                            GroupMember.user_pk == User.user_pk,
                        ),
                    )
                    .outerjoin(
                        Group,
                        and_(
                            Group.service_name == GroupMember.service_name,
                            Group.account_pk == GroupMember.account_pk,
                            Group.group_pk == GroupMember.group_pk,
                        ),
                    )
                    .where(
                        Account.service_name == self._service_name,
                        Account.account_id == account_id,
                        User.user_id == user_id,
                    )
                    .order_by(Group.group_id)
                )
            ).all()
        return tuple(group_id for group_id in group_ids if group_id is not None)

    async def add_group_members(self, account_id: str, group_id: str, user_ids: list[str]) -> bool:
        user_ids = list(dict.fromkeys(user_ids))
        async with self._transaction() as session:
            account = await self._lock_account(session, account_id)
            self._require_active(account)
            group = await session.scalar(
                select(Group)
                .where(
                    Group.service_name == self._service_name,
                    Group.account_pk == account.account_pk,
                    Group.group_id == group_id,
                )
                .with_for_update()
            )
            if group is None:
                raise NotFoundError(group_id, "group")
            users = {
                user.user_id: user
                for user in (
                    await session.scalars(
                        select(User)
                        .where(
                            User.service_name == self._service_name,
                            User.account_pk == account.account_pk,
                            User.user_id.in_(user_ids),
                        )
                        .with_for_update()
                    )
                ).all()
            }
            for user_id in user_ids:
                user = users.get(user_id)
                if user is None:
                    raise NotFoundError(user_id, "user")
                self._require_active(user)
            existing = set(
                (
                    await session.scalars(
                        select(GroupMember.user_pk).where(
                            GroupMember.service_name == self._service_name,
                            GroupMember.account_pk == account.account_pk,
                            GroupMember.group_pk == group.group_pk,
                            GroupMember.user_pk.in_([user.user_pk for user in users.values()]),
                        )
                    )
                ).all()
            )
            session.add_all(
                [
                    GroupMember(
                        service_name=self._service_name,
                        account_pk=account.account_pk,
                        group_pk=group.group_pk,
                        user_pk=user.user_pk,
                    )
                    for user in users.values()
                    if user.user_pk not in existing
                ]
            )
        return True

    async def remove_group_members(
        self, account_id: str, group_id: str, user_ids: list[str]
    ) -> bool:
        user_ids = list(dict.fromkeys(user_ids))
        async with self._transaction() as session:
            account = await self._lock_account(session, account_id)
            self._require_active(account)
            group = await session.scalar(
                select(Group)
                .where(
                    Group.service_name == self._service_name,
                    Group.account_pk == account.account_pk,
                    Group.group_id == group_id,
                )
                .with_for_update()
            )
            if group is None:
                raise NotFoundError(group_id, "group")
            user_pks = (
                await session.scalars(
                    select(GroupMember.user_pk)
                    .join(
                        User,
                        and_(
                            User.service_name == GroupMember.service_name,
                            User.account_pk == GroupMember.account_pk,
                            User.user_pk == GroupMember.user_pk,
                        ),
                    )
                    .where(
                        GroupMember.service_name == self._service_name,
                        GroupMember.account_pk == account.account_pk,
                        GroupMember.group_pk == group.group_pk,
                        User.user_id.in_(user_ids),
                    )
                )
            ).all()
            if not user_pks:
                return False
            await session.execute(
                delete(GroupMember).where(
                    GroupMember.service_name == self._service_name,
                    GroupMember.account_pk == account.account_pk,
                    GroupMember.group_pk == group.group_pk,
                    GroupMember.user_pk.in_(user_pks),
                )
            )
            return True

    async def delete_group(self, account_id: str, group_id: str) -> None:
        async with self._transaction() as session:
            account = await self._lock_account(session, account_id)
            self._require_active(account)
            group = await session.scalar(
                select(Group)
                .where(
                    Group.service_name == self._service_name,
                    Group.account_pk == account.account_pk,
                    Group.group_id == group_id,
                )
                .with_for_update()
            )
            if group is None:
                raise NotFoundError(group_id, "group")
            # The membership foreign key cascades deletion without removing users.
            await session.delete(group)

    async def replace_active_user_api_key(
        self,
        account_id: str,
        user_id: str,
        api_key: str,
        *,
        expected_api_key: str | None = None,
    ) -> None:
        async with self._transaction() as session:
            account = await self._lock_account(session, account_id)
            self._require_active(account)
            user = await self._lock_user(session, account, user_id)
            self._require_active(user)
            if expected_api_key is not None:
                # A locking read observes the current credential, even when a
                # concurrent reset committed after request authentication.
                current = await session.scalar(
                    select(Credential.credential_id)
                    .where(
                        Credential.service_name == self._service_name,
                        Credential.user_pk == user.user_pk,
                        Credential.revoked.is_(False),
                        Credential.lookup_digest == _credential_digest(expected_api_key),
                    )
                    .with_for_update()
                )
                if current is None:
                    raise UnauthenticatedError("API key is no longer active")
            sequence = await session.scalar(
                select(func.coalesce(func.max(Credential.sequence), 0)).where(
                    Credential.service_name == self._service_name,
                    Credential.user_pk == user.user_pk,
                )
            )
            await session.execute(
                update(Credential)
                .where(
                    Credential.service_name == self._service_name,
                    Credential.user_pk == user.user_pk,
                    Credential.revoked.is_(False),
                )
                .values(
                    revoked=True,
                    active_user_pk=None,
                    version=Credential.version + 1,
                    revoked_at=self._revocation_timestamp(),
                )
            )
            session.add(
                self._new_credential(
                    account_id,
                    user_id,
                    user.user_pk,
                    api_key,
                    sequence=sequence + 1,
                )
            )
            await session.flush()
            old_credentials = list(
                (
                    await session.scalars(
                        select(Credential.credential_id)
                        .where(
                            Credential.service_name == self._service_name,
                            Credential.user_pk == user.user_pk,
                            Credential.revoked.is_(True),
                        )
                        .order_by(Credential.sequence.desc())
                        .offset(_RETAINED_REVOKED_CREDENTIALS)
                    )
                ).all()
            )
            if old_credentials:
                await session.execute(
                    delete(Credential).where(
                        Credential.service_name == self._service_name,
                        Credential.credential_id.in_(old_credentials),
                    )
                )

    async def get_trusted_auth_snapshot(self, account_id: str, user_id: str) -> TrustedAuthSnapshot:
        """Read user, groups and both deletion fences in one current SELECT."""
        statement = (
            select(Account, User, Group.group_id)
            .select_from(Account)
            .outerjoin(
                User,
                and_(
                    User.service_name == Account.service_name,
                    User.account_pk == Account.account_pk,
                    User.user_id == user_id,
                ),
            )
            .outerjoin(
                GroupMember,
                and_(
                    GroupMember.service_name == User.service_name,
                    GroupMember.account_pk == User.account_pk,
                    GroupMember.user_pk == User.user_pk,
                ),
            )
            .outerjoin(
                Group,
                and_(
                    Group.service_name == GroupMember.service_name,
                    Group.account_pk == GroupMember.account_pk,
                    Group.group_pk == GroupMember.group_pk,
                ),
            )
            .where(
                Account.service_name == self._service_name,
                Account.account_id == account_id,
            )
        )
        async with self._session_factory() as session:
            rows = (await session.execute(statement)).all()
        user = None
        deletion = None
        if rows:
            account, record, _ = rows[0]
            deletion = _deletion(account) or (_deletion(record) if record is not None else None)
            if record is not None:
                user = UserSummary(user_id=record.user_id, role=record.role)
        return TrustedAuthSnapshot(
            account_id=account_id,
            user_id=user_id,
            user=user,
            group_ids=tuple(sorted({row[2] for row in rows if row[2] is not None})),
            deletion=deletion,
        )

    async def get_auth_snapshot(
        self,
        api_key: str,
        *,
        account_id_hint: str | None = None,
        user_id_hint: str | None = None,
    ) -> AuthSnapshot | None:
        """Verify credentials and read current authorization in one unlocked SELECT."""
        statement = _auth_snapshot_statement(account_id_hint is not None, user_id_hint is not None)
        parameters = {
            "auth_service_name": self._service_name,
            "auth_lookup_digest": _credential_digest(api_key),
        }
        if account_id_hint is not None:
            parameters["auth_account_id"] = account_id_hint
        if user_id_hint is not None:
            parameters["auth_user_id"] = user_id_hint
        async with self._session_factory() as session:
            candidates = (await session.execute(statement, parameters)).all()
        verified: dict[str, bool] = {}
        snapshot: AuthSnapshot | None = None
        groups: set[str] = set()
        for credential_id, material, account_id, user_id, role, group_id in candidates:
            if credential_id not in verified:
                verified[credential_id] = self._matches_credential(
                    account_id, user_id, material, api_key
                )
            if not verified[credential_id]:
                continue
            if snapshot is None:
                snapshot = AuthSnapshot(
                    account_id=account_id, user_id=user_id, role=role, group_ids=()
                )
            if (account_id, user_id) != (snapshot["account_id"], snapshot["user_id"]):
                continue
            if group_id is not None:
                groups.add(group_id)
        if snapshot is not None:
            snapshot["group_ids"] = tuple(sorted(groups))
        return snapshot

    async def verify_api_key(
        self,
        api_key: str,
        *,
        account_id_hint: str | None = None,
        user_id_hint: str | None = None,
    ) -> tuple[str, str] | None:
        predicates = [
            Credential.service_name == self._service_name,
            Credential.lookup_digest == _credential_digest(api_key),
            Credential.revoked.is_(False),
            Account.deletion_task_id.is_(None),
            User.deletion_task_id.is_(None),
        ]
        if account_id_hint is not None:
            predicates.append(Account.account_id == account_id_hint)
        if user_id_hint is not None:
            predicates.append(User.user_id == user_id_hint)
        async with self._session_factory() as session:
            candidates = (
                await session.execute(
                    select(Credential.material, Account.account_id, User.user_id)
                    .join(
                        User,
                        and_(
                            User.service_name == Credential.service_name,
                            User.user_pk == Credential.user_pk,
                        ),
                    )
                    .join(
                        Account,
                        and_(
                            Account.service_name == User.service_name,
                            Account.account_pk == User.account_pk,
                        ),
                    )
                    .where(*predicates)
                )
            ).all()
        for material, candidate_account_id, candidate_user_id in candidates:
            if self._matches_credential(candidate_account_id, candidate_user_id, material, api_key):
                return candidate_account_id, candidate_user_id
        return None

    async def revoke_active_api_keys(self, account_id: str, user_id: str | None = None) -> None:
        async with self._transaction() as session:
            account = await session.scalar(
                select(Account)
                .where(
                    Account.service_name == self._service_name,
                    Account.account_id == account_id,
                )
                .with_for_update()
            )
            if account is None:
                return
            user_ids = select(User.user_pk).where(
                User.service_name == self._service_name,
                User.account_pk == account.account_pk,
                *([User.user_id == user_id] if user_id is not None else []),
            )
            await session.execute(
                update(Credential)
                .where(
                    Credential.service_name == self._service_name,
                    Credential.user_pk.in_(user_ids),
                    Credential.revoked.is_(False),
                )
                .values(
                    revoked=True,
                    active_user_pk=None,
                    version=Credential.version + 1,
                    revoked_at=self._revocation_timestamp(),
                )
            )

    async def get_user_key_fingerprint(self, account_id: str, user_id: str) -> str | None:
        async with self._session_factory() as session:
            material = await session.scalar(
                select(Credential.material)
                .join(
                    User,
                    and_(
                        User.service_name == Credential.service_name,
                        User.user_pk == Credential.user_pk,
                    ),
                )
                .join(
                    Account,
                    and_(
                        Account.service_name == User.service_name,
                        Account.account_pk == User.account_pk,
                    ),
                )
                .where(
                    Credential.service_name == self._service_name,
                    Credential.revoked.is_(False),
                    Account.account_id == account_id,
                    Account.deletion_task_id.is_(None),
                    User.user_id == user_id,
                    User.deletion_task_id.is_(None),
                )
            )
        return hashlib.sha256(material.encode()).hexdigest() if material else None
