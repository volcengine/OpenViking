# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""File-backed account and API key store over the AGFS registry layout."""

import asyncio
import copy
import fnmatch
import hashlib
import hmac
import json
from contextlib import AsyncExitStack, asynccontextmanager, suppress
from datetime import datetime, timezone
from typing import Dict, Optional

from argon2 import PasswordHasher
from argon2.exceptions import VerificationError
from typing_extensions import deprecated

from openviking.concurrency import AsyncSemaphore
from openviking.observability.reporting.facts import report_registry_change
from openviking.pyagfs import AGFSAlreadyExistsError, AGFSNotFoundError, AsyncAGFSClient
from openviking.pyagfs.async_client import fs_ctx_from_agfs_path
from openviking.server.account_stores.base import AccountStore
from openviking.server.account_stores.models import (
    AccountRestoreOperation,
    AccountRestoreRecord,
    AccountStateExport,
    AccountSummary,
    AccountUserState,
    DeletionRecord,
    GroupSummary,
    UsersPage,
    UserSummary,
    frozen_file_uri,
    update_frozen_files,
    validate_frozen_files,
    validate_restore_batch,
)
from openviking.server.api_keys.models import (
    AccountInfo,
    UserKeyEntry,
    validate_account_user_creation_role,
    validate_account_user_role,
)
from openviking.server.identity import Role
from openviking.storage.errors import LockAcquisitionError, ResourceBusyError
from openviking.storage.pathlock_transfer import PathLockGuard
from openviking.storage.viking_fs import VikingFS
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
from openviking_cli.utils import get_logger

logger = get_logger(__name__)

ACCOUNTS_PATH = "/local/_system/accounts.json"
USERS_PATH_TEMPLATE = "/local/{account_id}/_system/users.json"
GROUPS_PATH_TEMPLATE = "/local/{account_id}/_system/groups.json"
_MAX_FILE_ACCOUNT_ID_BYTES = 64


# Argon2id parameters shared with API key hashing.
ARGON2_TIME_COST = 3
ARGON2_MEMORY_COST = 65536
ARGON2_PARALLELISM = 2
ARGON2_HASH_LENGTH = 32


def validate_file_account_id(account_id: str) -> None:
    """Reject new account IDs that cannot be used as file path components."""
    if len(account_id.encode("utf-8")) > _MAX_FILE_ACCOUNT_ID_BYTES:
        raise InvalidArgumentError(
            f"account_id must not exceed {_MAX_FILE_ACCOUNT_ID_BYTES} UTF-8 bytes."
        )


def _paginate(items: list, limit: int | None, page: int) -> list:
    """Slice a list by 1-based ``page`` of ``limit`` items.

    ``limit=None`` returns everything (pagination is opt-in), so callers that
    rely on the full set are unaffected. ``page`` is clamped to a minimum of 1.
    """
    if limit is None:
        return items
    if page < 1:
        page = 1
    start = (page - 1) * limit
    return items[start : start + limit]


class FileStore(AccountStore):
    """File-backed account and API key store over the AGFS registry layout."""

    def __init__(
        self,
        viking_fs: VikingFS,
        *,
        params: dict[str, object] | None = None,
        api_key_hashing_enabled: bool = False,
        watch_enabled: bool = False,
        watch_interval_seconds: float = 30.0,
        bootstrap_default_account: bool = True,
    ):
        params = dict(params or {})
        reserved = {
            "viking_fs",
            "api_key_hashing_enabled",
            "bootstrap_default_account",
        }
        if overridden := reserved.intersection(params):
            names = ", ".join(sorted(overridden))
            raise InvalidArgumentError(
                f"account_store.params cannot override framework parameters: {names}"
            )
        configured_watch_enabled = params.pop("watch_enabled", watch_enabled)
        configured_watch_interval = params.pop("watch_interval_seconds", watch_interval_seconds)
        configured_read_only = params.pop("read_only", False)
        if not isinstance(configured_read_only, bool):
            raise InvalidArgumentError("read_only must be a boolean")
        if not isinstance(configured_watch_enabled, bool):
            raise InvalidArgumentError("watch_enabled must be a boolean")
        if not isinstance(configured_watch_interval, (int, float)):
            raise InvalidArgumentError("watch_interval_seconds must be a number")
        if params:
            raise InvalidArgumentError(
                f"Unknown file account store parameters: {', '.join(sorted(params))}"
            )

        self._viking_fs = viking_fs
        self._async_agfs = AsyncAGFSClient(viking_fs.agfs)
        self._api_key_hashing_enabled = api_key_hashing_enabled
        self._bootstrap_default_account = bootstrap_default_account
        self._read_only = configured_read_only
        self._watch_enabled = configured_watch_enabled
        self._watch_interval_seconds = (
            float(configured_watch_interval) if configured_watch_interval > 0 else 30.0
        )
        self._watch_task: Optional[asyncio.Task] = None
        self._accounts: Dict[str, AccountInfo] = {}
        # account_id -> key_prefix -> credentials; replace one account at a time.
        self._account_key_indexes: Dict[str, Dict[str, list[UserKeyEntry]]] = {}
        self._user_group_ids: Dict[str, Dict[str, tuple[str, ...]]] = {}
        # Serializes internal refreshes so overlapping reloads can't interleave.
        self._reload_lock = AsyncSemaphore(1)
        # Serializes registry mutations made by the unified manager in this process.
        # File locks remain responsible for inter-instance coordination.
        self._mutation_lock = AsyncSemaphore(1)
        self._deletion_lock = AsyncSemaphore(1)

    @property
    def read_only(self) -> bool:
        return self._read_only

    def _discard_account_state(self, account_id: str) -> None:
        """Remove an account and its key index entries from in-memory state."""
        self._accounts.pop(account_id, None)
        self._account_key_indexes.pop(account_id, None)
        self._discard_account_group_index(account_id)

    async def _rollback_create_account(self, account_id: str, *, account_was_created: bool) -> None:
        """Best-effort rollback for partially persisted account creation."""
        self._discard_account_state(account_id)
        if not account_was_created:
            return
        try:
            await self._save_accounts_json(delete_account_ids={account_id})
        except Exception as exc:
            logger.error(
                "Account creation rollback persistence failed",
                extra={"account_id": account_id, "error_type": type(exc).__name__},
            )

    async def load(self) -> None:
        """Load persisted identities; only writers bootstrap and migrate the store."""
        # Ordinary watched loads are non-mutating; writable hashing upgrades
        # must retain their initial migration.
        if self._read_only or (
            self._watch_enabled
            and not self._api_key_hashing_enabled
            and await self._read_json(ACCOUNTS_PATH) is not None
        ):
            initialized = await self._reload()
            if self._read_only and (
                not initialized or (self._bootstrap_default_account and not self._accounts)
            ):
                raise FailedPreconditionError(
                    "Read-only account store requires an initialized registry."
                )
            self._start_watcher()
            return
        async with self._mutation_lock:
            accounts_data = await self._read_json(ACCOUNTS_PATH)
            if accounts_data is None:
                accounts_data = {"accounts": {}}
                if self._bootstrap_default_account:
                    now = datetime.now(timezone.utc).isoformat()
                    accounts_data["accounts"]["default"] = {"created_at": now}
                await self._write_json(ACCOUNTS_PATH, accounts_data)

            accounts, account_key_indexes, user_group_ids = await self._build_state(
                accounts_data, allow_migration=True
            )
            self._accounts = accounts
            self._account_key_indexes = account_key_indexes
            self._user_group_ids = user_group_ids
            logger.info(
                "FileStore loaded: %d accounts, %d user keys",
                len(self._accounts),
                sum(len(info.users) for info in self._accounts.values()),
            )
        self._start_watcher()

    def _require_writable(self) -> None:
        if self._read_only:
            raise PermissionDeniedError("File account store is read-only.")

    def _start_watcher(self) -> None:
        if not self._watch_enabled or self._watch_task is not None:
            return
        self._watch_task = asyncio.create_task(self._watch_store())
        logger.info(
            "FileStore watcher started (interval=%.1fs)",
            self._watch_interval_seconds,
        )

    async def close(self) -> None:
        if self._watch_task is None:
            return
        self._watch_task.cancel()
        try:
            await self._watch_task
        except asyncio.CancelledError:
            pass
        finally:
            self._watch_task = None

    async def _watch_store(self) -> None:
        try:
            last_signature = await self._compute_store_signature()
            # Changes between load() and this task's first scheduling must not
            # become the baseline for an older in-memory snapshot.
            if self._read_only:
                await self._reload()
        except Exception as exc:
            logger.info(
                "Initial account store signature failed; watcher will retry",
                extra={"error_type": type(exc).__name__},
            )
            last_signature = None

        while True:
            await asyncio.sleep(self._watch_interval_seconds)
            try:
                signature = await self._compute_store_signature()
            except Exception as exc:
                logger.info(
                    "Account store signature check failed; watcher will retry",
                    extra={"error_type": type(exc).__name__},
                )
                continue
            if signature == last_signature:
                continue
            try:
                await self._reload()
                last_signature = signature
                logger.info("Account store change detected; provider cache reloaded")
            except Exception as exc:
                logger.info(
                    "Account store reload failed; will retry",
                    extra={"error_type": type(exc).__name__},
                )

    async def _reload(self) -> bool:
        """Refresh without writes or migration; return whether the registry exists."""
        async with self._mutation_lock:
            return await self._reload_unlocked()

    async def _reload_unlocked(self) -> bool:
        """Reload while holding ``_mutation_lock``."""
        async with self._reload_lock:
            accounts_data = await self._read_json(ACCOUNTS_PATH)
            if accounts_data is None:
                # Store not initialized yet (reader started before writer): keep state.
                return False

            accounts, account_key_indexes, user_group_ids = await self._build_state(
                accounts_data, allow_migration=False
            )
            # Atomic swap: rebind so readers never observe a half-built index.
            self._accounts = accounts
            self._account_key_indexes = account_key_indexes
            self._user_group_ids = user_group_ids
            logger.debug(
                "FileStore reloaded: %d accounts, %d user keys",
                len(self._accounts),
                sum(len(info.users) for info in self._accounts.values()),
            )
            return True

    async def _refresh_accounts_from_store_unlocked(self) -> None:
        accounts_data = await self._read_json(ACCOUNTS_PATH)
        if accounts_data is None:
            return
        persisted_accounts = accounts_data.get("accounts", {})

        for account_id in set(self._accounts) - set(persisted_accounts):
            self._discard_account_state(account_id)
        for account_id, info in persisted_accounts.items():
            created_at = info.get("created_at", "")
            account = self._accounts.get(account_id)
            if account is not None and account.created_at != created_at:
                self._discard_account_state(account_id)
                account = None
            if account is None:
                self._accounts[account_id] = AccountInfo(
                    created_at=created_at,
                    groups_loaded=False,
                    deletion=info.get("deletion"),
                )
            else:
                account.created_at = created_at
                account.deletion = info.get("deletion")

    async def _refresh_account_users_from_store_unlocked(self, account_id: str) -> None:
        users_path = USERS_PATH_TEMPLATE.format(account_id=account_id)
        users_data = await self._read_json(users_path)
        account = self._accounts.get(account_id)
        if users_data is None and account is None:
            raise NotFoundError(account_id, "account")

        users = users_data.get("users", {}) if users_data else {}
        key_index = self._build_account_key_index(account_id, users)

        if account is None:
            account = AccountInfo(created_at="", groups_loaded=False)
            self._accounts[account_id] = account

        account.users = users
        self._account_key_indexes[account_id] = key_index
        self._rebuild_account_group_index(account_id)

    async def _build_state(
        self, accounts_data: dict, *, allow_migration: bool
    ) -> tuple[
        Dict[str, AccountInfo],
        Dict[str, Dict[str, list[UserKeyEntry]]],
        Dict[str, Dict[str, tuple[str, ...]]],
    ]:
        """Build fresh account state; migrate plaintext only if allow_migration."""
        accounts: Dict[str, AccountInfo] = {}
        account_key_indexes: Dict[str, Dict[str, list[UserKeyEntry]]] = {}
        user_group_ids: Dict[str, Dict[str, tuple[str, ...]]] = {}

        for account_id, info in accounts_data.get("accounts", {}).items():
            users_path = USERS_PATH_TEMPLATE.format(account_id=account_id)
            users_data = await self._read_json(users_path)
            users = users_data.get("users", {}) if users_data else {}
            groups_path = GROUPS_PATH_TEMPLATE.format(account_id=account_id)
            groups_data = await self._read_json(groups_path)
            groups = groups_data.get("groups", {}) if groups_data else {}

            accounts[account_id] = AccountInfo(
                created_at=info.get("created_at", ""),
                users=users,
                groups=groups,
                deletion=info.get("deletion"),
            )
            user_group_ids[account_id] = self._group_memberships(users, groups)

            if self._api_key_hashing_enabled and allow_migration:
                migrated_keys = 0
                for user_id, user_info in users.items():
                    key_or_hash = user_info.get("key", "")
                    if not key_or_hash or key_or_hash.startswith("$argon2"):
                        continue
                    # Migrate plaintext to hashed and persist.
                    stored_key = self._hash_api_key(key_or_hash)
                    key_prefix = self._get_key_prefix(key_or_hash)
                    user_info["key"] = stored_key
                    user_info["key_prefix"] = key_prefix
                    await self._save_users_json(account_id, {user_id: user_info})
                    migrated_keys += 1
                if migrated_keys:
                    logger.info(
                        "Account API key hashing migration completed",
                        extra={"account_id": account_id, "total": migrated_keys},
                    )
            account_key_indexes[account_id] = self._build_account_key_index(account_id, users)

        return accounts, account_key_indexes, user_group_ids

    async def _compute_store_signature(self) -> tuple:
        """Return a cheap (path, size, modTime) signature over accounts.json + all users.json."""
        signature: list[tuple] = []

        accounts_data = await self._read_json(ACCOUNTS_PATH)
        signature.append(await self._stat_signature(ACCOUNTS_PATH))

        if accounts_data:
            for account_id in accounts_data.get("accounts", {}):
                users_path = USERS_PATH_TEMPLATE.format(account_id=account_id)
                signature.append(await self._stat_signature(users_path))
                groups_path = GROUPS_PATH_TEMPLATE.format(account_id=account_id)
                signature.append(await self._stat_signature(groups_path))

        return tuple(signature)

    async def _stat_signature(self, path: str) -> tuple:
        """Return a (path, size, mod_time) tuple for one file; missing/error yields a sentinel."""
        try:
            # Bypass plugin-local stat caches: on S3 the sliding-TTL stat cache
            # would otherwise pin stale metadata and mask writer-side changes.
            info = await self._async_agfs.stat(path, bypass_cache=True)
        except AGFSNotFoundError:
            return (path, None, None)
        except Exception as exc:
            logger.info(
                "Account store stat failed; using unavailable signature",
                extra={"error_type": type(exc).__name__},
            )
            return (path, None, None)

        if not isinstance(info, dict):
            return (path, None, None)

        size = info.get("size")
        mod_time = info.get("modTime", info.get("mod_time", info.get("mtime")))
        return (path, size, mod_time)

    async def _create_account_identity(
        self,
        account_id: str,
        admin_user_id: str,
        api_key: str | None = None,
        *,
        lease_ref: object | None = None,
    ) -> None:
        """Create an account and its first admin, optionally with a credential."""
        if error := validate_account_id(account_id):
            raise InvalidArgumentError(error)
        # Only new accounts: existing remote-backed identities remain readable.
        validate_file_account_id(account_id)
        if error := validate_user_id(admin_user_id):
            raise InvalidArgumentError(error)
        if len(admin_user_id) > 64:
            raise InvalidArgumentError("admin_user_id must not exceed 64 characters.")
        if account_id in self._accounts:
            raise AlreadyExistsError(account_id, "account")

        now = datetime.now(timezone.utc).isoformat()
        user_info = {"role": "admin"}
        if api_key is not None:
            user_info["key"] = (
                self._hash_api_key(api_key) if self._api_key_hashing_enabled else api_key
            )
            if self._api_key_hashing_enabled:
                user_info["key_prefix"] = self._get_key_prefix(api_key)
        self._accounts[account_id] = AccountInfo(
            created_at=now,
            users={admin_user_id: user_info},
            groups={},
        )
        account_was_created = False
        try:
            created = await self._save_accounts_json(
                updated_account_ids={account_id},
                reject_existing_account_ids={account_id},
            )
            account_was_created = account_id in created
            await self._save_users_json(
                account_id,
                {admin_user_id: user_info},
                replace_existing=account_was_created,
                lease_ref=lease_ref,
            )
            await self._write_groups_json(account_id, {}, lease_ref=lease_ref)
        except Exception:
            await self._rollback_create_account(account_id, account_was_created=account_was_created)
            raise

    async def _delete_account_identity(self, account_id: str) -> None:
        """Delete an account and remove all its user keys from the index."""
        if account_id not in self._accounts:
            raise NotFoundError(account_id, "account")

        await self._save_accounts_json(delete_account_ids={account_id})
        self._discard_account_state(account_id)

    async def _create_user_identity(
        self,
        account_id: str,
        user_id: str,
        role: str = "user",
        *,
        api_key: str | None = None,
    ) -> None:
        """Create a user, optionally including its initial API key."""
        resolved_role = validate_account_user_creation_role(role)
        if error := validate_user_id(user_id):
            raise InvalidArgumentError(error)
        if len(user_id) > 64:
            raise InvalidArgumentError("user_id must not exceed 64 characters.")
        self._ensure_account_active(account_id)
        account = self._accounts.get(account_id)
        if account is None:
            raise NotFoundError(account_id, "account")
        if user_id in account.users:
            raise AlreadyExistsError(user_id, "user")

        user_info = {"role": resolved_role}
        if api_key is not None:
            stored_key = self._hash_api_key(api_key) if self._api_key_hashing_enabled else api_key
            user_info["key"] = stored_key
            if self._api_key_hashing_enabled:
                user_info["key_prefix"] = self._get_key_prefix(api_key)
        account.users[user_id] = user_info
        try:
            await self._save_users_json(
                account_id,
                {user_id: user_info},
                reject_existing_user_ids={user_id},
            )
        except Exception:
            account.users.pop(user_id, None)
            raise

    async def _set_user_key(
        self,
        account_id: str,
        user_id: str,
        api_key: str,
        *,
        rotate: bool,
        expected_api_key: str | None = None,
    ) -> None:
        """Persist one credential in the legacy user record."""
        self._ensure_account_active(account_id)
        material = self._hash_api_key(api_key) if self._api_key_hashing_enabled else api_key
        prefix = self._get_key_prefix(api_key) if material.startswith("$argon2") else ""
        await self._save_users_json(
            account_id,
            credential_change=(user_id, material, prefix, rotate),
            expected_api_keys={user_id: expected_api_key} if expected_api_key is not None else None,
        )

    async def _revoke_user_keys(self, account_id: str, user_id: str | None = None) -> None:
        """Remove matching credentials from legacy user records."""
        account = self._accounts.get(account_id)
        if account is None:
            return
        targets = [user_id] if user_id is not None else list(account.users)
        updates = {}
        originals = {}
        for target in targets:
            user_info = account.users.get(target)
            if user_info is None or not user_info.get("key"):
                continue
            originals[target] = copy.deepcopy(user_info)
            self._remove_key_index_entry(account_id, target, user_info)
            user_info["key"] = ""
            user_info.pop("key_prefix", None)
            updates[target] = user_info
        if updates:
            try:
                await self._save_users_json(account_id, updates)
            except Exception:
                account.users.update(originals)
                self._account_key_indexes[account_id] = self._build_account_key_index(
                    account_id, account.users
                )
                raise

    async def ensure_trusted_identities(self, identities: Dict[str, set[str]]) -> dict[str, int]:
        """Merge trusted identities into the registry without creating API keys."""
        self._require_writable()
        async with self._mutation_lock:
            return await self._ensure_trusted_identities_unlocked(identities)

    async def _ensure_trusted_identities_unlocked(
        self, identities: Dict[str, set[str]]
    ) -> dict[str, int]:
        normalized = {
            account_id: set(user_ids) for account_id, user_ids in identities.items() if user_ids
        }
        if not normalized:
            return {"created_accounts": 0, "created_users": 0}

        for account_id, user_ids in normalized.items():
            error = validate_account_id(account_id)
            if error:
                raise InvalidArgumentError(error)
            for user_id in user_ids:
                error = validate_user_id(user_id)
                if error:
                    raise InvalidArgumentError(error)
                account = self._accounts.get(account_id)
                if account is None or user_id not in account.users:
                    if len(user_id) > 64:
                        raise InvalidArgumentError("user_id must not exceed 64 characters.")

        created_accounts = 0
        created_users = 0
        now = datetime.now(timezone.utc).isoformat()

        try:
            accounts_lease = await self._async_agfs.pathlock_acquire_exact(
                ACCOUNTS_PATH, timeout_secs=10.0
            )
        except LockAcquisitionError as exc:
            raise ResourceBusyError(
                "Another account operation is in progress. Please retry.",
                uri=ACCOUNTS_PATH,
                conflict_type="account_registry_busy",
            ) from exc
        try:
            accounts_data = await self._read_accounts_for_update()
            persisted_accounts = accounts_data.setdefault("accounts", {})
            normalized = {
                account_id: user_ids
                for account_id, user_ids in normalized.items()
                if not (persisted_accounts.get(account_id) or {}).get("deletion")
            }
            new_accounts = [
                account_id for account_id in normalized if account_id not in persisted_accounts
            ]
            for account_id in new_accounts:
                validate_file_account_id(account_id)
                persisted_accounts[account_id] = {"created_at": now}
            if new_accounts:
                await self._write_json(ACCOUNTS_PATH, accounts_data, lease_ref=accounts_lease)
                created_accounts += len(new_accounts)
                # Report each committed write before a later registry write can fail.
                for account_id in new_accounts:
                    report_registry_change(
                        "space_change",
                        account_id,
                        "",
                        "created",
                        registration_source="trusted_auto",
                    )
        finally:
            await self._async_agfs.pathlock_release(accounts_lease)

        for account_id, user_ids in normalized.items():
            path = USERS_PATH_TEMPLATE.format(account_id=account_id)
            try:
                users_lease = await self._async_agfs.pathlock_acquire_exact(path, timeout_secs=10.0)
            except LockAcquisitionError as exc:
                raise ResourceBusyError(
                    "Another user operation is in progress for this account. Please retry.",
                    uri=path,
                    conflict_type="user_registry_busy",
                ) from exc
            try:
                users_data = await self._read_json(path) or {"users": {}}
                persisted_users = users_data.setdefault("users", {})
                new_users = sorted(
                    user_id for user_id in user_ids if user_id not in persisted_users
                )
                for user_id in new_users:
                    persisted_users[user_id] = {"role": "user"}
                if new_users:
                    await self._write_json(path, users_data, lease_ref=users_lease)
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
                    logger.info(
                        "Trusted identities persisted",
                        extra={"account_id": account_id, "total": len(new_users)},
                    )

                account = self._accounts.get(account_id)
                if account is None:
                    account_info = persisted_accounts[account_id]
                    account = AccountInfo(
                        created_at=account_info.get("created_at", now),
                        users={},
                        groups={},
                        groups_loaded=False,
                        deletion=account_info.get("deletion"),
                    )
                    self._accounts[account_id] = account
                for user_id, user_info in persisted_users.items():
                    account.users.setdefault(user_id, dict(user_info))
            finally:
                await self._async_agfs.pathlock_release(users_lease)

        return {"created_accounts": created_accounts, "created_users": created_users}

    async def _begin_deletion(
        self,
        account_id: str,
        user_id: str | None,
        *,
        task_id: str,
        owner_account_id: str,
        owner_user_id: str,
    ) -> tuple[dict, bool]:
        """Revoke an account or user and persist its cleanup task fence."""
        async with self._reload_lock, self._deletion_lock:
            account = self._accounts.get(account_id)
            if account is None:
                raise NotFoundError(account_id, "account")
            if user_id is None:
                if account.deletion is not None:
                    return dict(account.deletion), False
                account.deletion = {
                    "task_id": task_id,
                    "owner_account_id": owner_account_id,
                    "owner_user_id": owner_user_id,
                }
                try:
                    await self._save_accounts_json(updated_account_ids={account_id})
                except BaseException:
                    account.deletion = None
                    raise
                return dict(account.deletion), True
            self._ensure_account_active(account_id)
            async with self._users_registry_lock(account_id) as (path, lease):
                accounts = (await self._read_accounts_for_update()).get("accounts", {})
                current_account = accounts.get(account_id)
                if current_account is None:
                    raise NotFoundError(account_id, "account")
                if current_account.get("deletion"):
                    raise FailedPreconditionError("Account deletion is in progress")
                data = await self._read_json(path) or {"users": {}}
                users = data.setdefault("users", {})
                user_info = users.get(user_id)
                if user_info is None:
                    raise NotFoundError(user_id, "user")
                existing = user_info.get("deletion")
                if isinstance(existing, dict) and existing.get("task_id"):
                    return dict(existing), False
                if user_info.get("role") == Role.ADMIN:
                    active_admins = sum(
                        info.get("role") == Role.ADMIN and not info.get("deletion")
                        for info in users.values()
                    )
                    if active_admins <= 1:
                        raise FailedPreconditionError("Cannot delete the last active account admin")
                deletion = {
                    "task_id": task_id,
                    "owner_account_id": owner_account_id,
                    "owner_user_id": owner_user_id,
                }
                user_info["deletion"] = deletion
                user_info["key"] = ""
                user_info.pop("key_prefix", None)
                await self._write_json(path, data, lease_ref=lease)
                account.users = users
                self._account_key_indexes[account_id] = self._build_account_key_index(
                    account_id, users
                )
                return dict(deletion), True

    async def _replace_deletion_task(
        self,
        account_id: str,
        user_id: str | None,
        *,
        expected_task_id: str,
        task_id: str,
        owner_account_id: str,
        owner_user_id: str,
    ) -> dict:
        """Replace the task that owns an existing deletion fence."""
        async with self._reload_lock, self._deletion_lock:
            account = self._accounts.get(account_id)
            if account is None:
                raise NotFoundError(account_id, "account")
            if user_id is None:
                current = account.deletion
                if current is None or current["task_id"] != expected_task_id:
                    return dict(current) if current else {}
                account.deletion = {
                    "task_id": task_id,
                    "owner_account_id": owner_account_id,
                    "owner_user_id": owner_user_id,
                }
                try:
                    await self._save_accounts_json(updated_account_ids={account_id})
                except BaseException:
                    account.deletion = current
                    raise
                return dict(account.deletion)
            self._ensure_account_active(account_id)
            user_info = account.users.get(user_id)
            if user_info is None:
                raise NotFoundError(user_id, "user")
            current = user_info.get("deletion")
            if not isinstance(current, dict) or current.get("task_id") != expected_task_id:
                return dict(current) if isinstance(current, dict) else {}

            replacement = {
                "task_id": task_id,
                "owner_account_id": owner_account_id,
                "owner_user_id": owner_user_id,
            }
            user_info["deletion"] = replacement
            try:
                await self._save_users_json(account_id, {user_id: user_info})
            except Exception:
                user_info["deletion"] = current
                raise
            return dict(replacement)

    async def _finish_deletion(self, account_id: str, user_id: str | None, task_id: str) -> bool:
        """Remove the identity only when this task still owns its deletion fence."""
        async with self._reload_lock, self._deletion_lock:
            account = self._accounts.get(account_id)
            if account is None:
                return False
            if user_id is None:
                if account.deletion is None or account.deletion["task_id"] != task_id:
                    return False
                await self._delete_account_identity(account_id)
                return True
            # Keep the ID reserved until its old memberships are gone, so a
            # concurrent restore cannot recreate the user between the two writes.
            async with self._users_registry_lock(account_id) as (path, lease):
                data = await self._read_json(path) or {}
                users = data.get("users", {})
                deletion = users.get(user_id, {}).get("deletion")
                if not isinstance(deletion, dict) or deletion.get("task_id") != task_id:
                    return False
                async with self._locked_groups(account_id) as (groups, group_lease):
                    changed = False
                    for group in groups.values():
                        members = group.get("members", [])
                        if user_id in members:
                            group["members"] = [member for member in members if member != user_id]
                            changed = True
                    if changed:
                        await self._write_groups_json(account_id, groups, lease_ref=group_lease)
                users.pop(user_id)
                await self._write_json(path, data, lease_ref=lease)
                account.users = users
                account.groups = groups
                account.groups_loaded = True
                self._account_key_indexes[account_id] = self._build_account_key_index(
                    account_id, users
                )
                self._rebuild_account_group_index(account_id)
            return True

    def _get_deletion(self, account_id: str, user_id: str | None = None) -> Optional[dict]:
        account = self._accounts.get(account_id)
        if account is None:
            return None
        if user_id is None:
            return dict(account.deletion) if account.deletion is not None else None
        user_info = account.users.get(user_id)
        deletion = user_info.get("deletion") if user_info else None
        return dict(deletion) if isinstance(deletion, dict) else None

    def _iter_deletions(self) -> list[tuple[str, str | None, dict]]:
        return [
            (account_id, user_id, dict(deletion))
            for account_id, account in self._accounts.items()
            for user_id, user_info in account.users.items()
            if isinstance((deletion := user_info.get("deletion")), dict) and deletion.get("task_id")
        ] + [
            (account_id, None, dict(account.deletion))
            for account_id, account in self._accounts.items()
            if account.deletion is not None
        ]

    def _get_accounts(
        self,
        name_filter: str | None = None,
        limit: int | None = None,
        page: int = 1,
        query_filter: str | None = None,
    ) -> list:
        """List accounts in creation (insertion) order.

        ``name_filter`` uses wildcard (``*`` and ``?``) matching. ``query_filter``
        is a case-insensitive substring match on the account id, mirroring the
        user listing search. Pagination is opt-in: ``limit=None`` returns every
        matching account so internal callers that rely on the full account set
        are unaffected; when ``limit`` is set, ``page`` (1-based) selects the
        slice.
        """
        result = []
        query = (query_filter or "").strip().casefold()
        for account_id, info in self._accounts.items():
            # Apply name filter if provided (fnmatch wildcard matching)
            if name_filter and not fnmatch.fnmatch(account_id, name_filter):
                continue
            if query and query not in account_id.casefold():
                continue

            # Reuse the single-account summary builder so the listed shape and
            # the point-read stay one maintenance point.
            result.append(self._account_summary(account_id, info))
        return _paginate(result, limit, page)

    def _get_users(
        self,
        account_id: str,
        limit: int | None = 100,
        name_filter: str | None = None,
        role_filter: str | None = None,
        expose_key: bool = True,
        page: int = 1,
        query_filter: str | None = None,
    ) -> list:
        """List users in an account in creation (insertion) order.

        Pagination is opt-in via ``limit``/``page`` (1-based); ``limit=None``
        returns every matching user.
        """
        return self._get_users_page(
            account_id,
            limit=limit,
            name_filter=name_filter,
            role_filter=role_filter,
            expose_key=expose_key,
            page=page,
            query_filter=query_filter,
        )["users"]

    def _get_users_page(
        self,
        account_id: str,
        limit: int | None = 100,
        name_filter: str | None = None,
        role_filter: str | None = None,
        expose_key: bool = True,
        page: int = 1,
        query_filter: str | None = None,
    ) -> dict:
        """Return one page, matching total, and unfiltered account statistics.

        Only materialize credentials for the requested page. Deleting users are
        excluded from both the results and statistics.
        """
        account = self._accounts.get(account_id)
        if account is None:
            raise NotFoundError(account_id, "account")

        result = []
        total = account_total = manager_count = key_count = 0
        start = (max(1, page) - 1) * limit if limit is not None else 0
        query = (query_filter or "").strip().casefold()
        for user_id, user_info in account.users.items():
            if user_info.get("deletion"):
                continue
            user_role = user_info.get("role", "user")
            key = user_info.get("key")
            visible_key = bool(
                expose_key
                and key
                and (not key.startswith("$argon2") or user_info.get("key_prefix"))
            )
            account_total += 1
            manager_count += user_role in {"admin", "root"}
            key_count += visible_key

            if name_filter and not fnmatch.fnmatch(user_id, name_filter):
                continue
            if role_filter and user_role != role_filter:
                continue
            if query and query not in user_id.casefold():
                continue
            total += 1
            if total <= start or (limit is not None and len(result) >= limit):
                continue

            user_data = {"user_id": user_id, "role": user_role}
            if visible_key:
                if key.startswith("$argon2"):
                    user_data["key_prefix"] = user_info["key_prefix"]
                else:
                    user_data["api_key"] = key
            result.append(user_data)
        return {
            "users": result,
            "total": total,
            "account_total": account_total,
            "manager_count": manager_count,
            "key_count": key_count,
        }

    def _get_user_group_ids(self, account_id: str, user_id: str) -> tuple[str, ...]:
        """Return the account-scoped groups currently containing the user."""
        return self._user_group_ids.get(account_id, {}).get(user_id, ())

    async def _create_group(self, account_id: str, group_id: str) -> dict:
        error = validate_identifier_part(group_id, "group_id")
        if error:
            raise InvalidArgumentError(error)
        async with self._group_update(account_id) as (account, groups, lease):
            if group_id in groups:
                raise AlreadyExistsError(group_id, "group")
            groups[group_id] = {"members": []}
            await self._replace_groups(account_id, account, groups, lease)
            return self._group_result(group_id, groups[group_id])

    def _get_groups(self, account_id: str) -> list[dict]:
        account = self._require_account(account_id)
        return [
            self._group_result(group_id, group)
            for group_id, group in sorted(account.groups.items())
        ]

    def _get_group_members(self, account_id: str, group_id: str) -> list[str]:
        group = self._require_group(self._require_account(account_id).groups, group_id)
        return sorted(set(group.get("members", [])))

    async def _add_group_members(self, account_id: str, group_id: str, user_ids: list[str]) -> bool:
        async with self._group_update(account_id) as (account, groups, lease):
            group = self._require_group(groups, group_id)
            await self._refresh_account_users_from_store_unlocked(account_id)
            user_ids = list(dict.fromkeys(user_ids))
            for user_id in user_ids:
                if user_id not in account.users:
                    raise NotFoundError(user_id, "user")
                if account.users[user_id].get("deletion"):
                    raise FailedPreconditionError("User deletion is in progress")
            members = set(group.get("members", []))
            if members.issuperset(user_ids):
                return True
            groups[group_id] = {**group, "members": sorted(members.union(user_ids))}
            await self._replace_groups(account_id, account, groups, lease)
            return True

    async def _remove_group_members(
        self, account_id: str, group_id: str, user_ids: list[str]
    ) -> bool:
        async with self._group_update(account_id) as (account, groups, lease):
            group = self._require_group(groups, group_id)
            members = set(group.get("members", []))
            if members.isdisjoint(user_ids):
                return False
            groups[group_id] = {**group, "members": sorted(members.difference(user_ids))}
            await self._replace_groups(account_id, account, groups, lease)
            return True

    async def _delete_group(self, account_id: str, group_id: str) -> None:
        async with self._group_update(account_id) as (account, groups, lease):
            self._require_group(groups, group_id)
            del groups[group_id]
            await self._replace_groups(account_id, account, groups, lease)

    # ---- internal helpers ----

    def _ensure_account_active(self, account_id: str) -> None:
        deletion = self._get_deletion(account_id)
        if deletion is not None:
            raise FailedPreconditionError(
                "Account deletion is in progress",
                details={"task_id": deletion["task_id"]},
            )

    def _require_account(self, account_id: str) -> AccountInfo:
        self._ensure_account_active(account_id)
        account = self._accounts.get(account_id)
        if account is None:
            raise NotFoundError(account_id, "account")
        return account

    @staticmethod
    def _require_group(groups: dict, group_id: str) -> dict:
        group = groups.get(group_id)
        if group is None:
            raise NotFoundError(group_id, "group")
        return group

    async def _ensure_account_groups_loaded(self, account_id: str) -> None:
        """Load one account's groups when its account metadata was discovered alone."""
        async with self._reload_lock:
            account = self._require_account(account_id)
            await self._load_account_groups_if_needed(account_id, account)

    async def _load_account_groups_if_needed(self, account_id: str, account: AccountInfo) -> None:
        if account.groups_loaded:
            return
        groups_path = GROUPS_PATH_TEMPLATE.format(account_id=account_id)
        groups_data = await self._read_json(groups_path)
        account.groups = groups_data.get("groups", {}) if groups_data else {}
        account.groups_loaded = True
        self._rebuild_account_group_index(account_id)

    @staticmethod
    def _group_result(group_id: str, group: dict) -> dict:
        return {
            "group_id": group_id,
            "member_count": len(set(group.get("members", []))),
        }

    def _discard_account_group_index(self, account_id: str) -> None:
        self._user_group_ids.pop(account_id, None)

    def _rebuild_account_group_index(self, account_id: str) -> None:
        account = self._accounts.get(account_id)
        if account is None:
            self._discard_account_group_index(account_id)
            return
        # Publish a complete account index so concurrent readers see no empty window.
        self._user_group_ids[account_id] = self._group_memberships(account.users, account.groups)

    @staticmethod
    def _group_memberships(
        users: Dict[str, dict], groups: Dict[str, dict]
    ) -> Dict[str, tuple[str, ...]]:
        group_ids_by_user: Dict[str, list[str]] = {}
        for group_id, group in groups.items():
            for user_id in group.get("members", []):
                if user_id in users:
                    group_ids_by_user.setdefault(user_id, []).append(group_id)
        return {
            user_id: tuple(sorted(set(group_ids)))
            for user_id, group_ids in group_ids_by_user.items()
        }

    async def _replace_groups(
        self, account_id: str, account: AccountInfo, groups: Dict[str, dict], lease: object
    ) -> None:
        await self._write_groups_json(account_id, groups, lease_ref=lease)
        self._cache_groups(account_id, account, groups)

    def _cache_groups(self, account_id: str, account: AccountInfo, groups: Dict[str, dict]) -> None:
        account.groups = groups
        account.groups_loaded = True
        self._rebuild_account_group_index(account_id)

    def _remove_key_index_entry(self, account_id: str, user_id: str, user_info: dict) -> None:
        key_or_hash = user_info.get("key", "")
        if not key_or_hash:
            return
        key_prefix = user_info.get("key_prefix", "") or self._get_key_prefix(key_or_hash)
        key_index = self._account_key_indexes.get(account_id, {})
        if key_prefix not in key_index:
            return
        key_index[key_prefix] = [
            entry for entry in key_index[key_prefix] if entry.user_id != user_id
        ]
        if not key_index[key_prefix]:
            del key_index[key_prefix]

    def _get_key_prefix(self, api_key: str) -> str:
        """Extract API Key prefix for indexing."""
        if api_key:
            # Take first 8 characters for indexing
            return api_key[:8]
        return ""

    def _hash_api_key(self, api_key: str) -> str:
        """Hash API Key using Argon2id."""
        ph = PasswordHasher(
            time_cost=ARGON2_TIME_COST,
            memory_cost=ARGON2_MEMORY_COST,
            parallelism=ARGON2_PARALLELISM,
            hash_len=ARGON2_HASH_LENGTH,
        )
        return ph.hash(api_key)

    async def _read_json(self, path: str) -> Optional[dict]:
        """Read a JSON file from AGFS with encryption support. Returns None if not found."""
        try:
            content = await self._async_agfs.read(path)
            if isinstance(content, bytes):
                raw = content
            else:
                raw = content.content if hasattr(content, "content") else b""

            text = raw.decode("utf-8") if isinstance(raw, bytes) else raw
            return json.loads(text)
        except AGFSNotFoundError:
            return None

    @staticmethod
    def _fs_ctx_with_lease(path: str, lease_ref: object | None) -> Dict[str, str] | None:
        """Build an AGFS fs_ctx that preserves account_id and an optional lease_ref."""
        if lease_ref is None:
            return None
        ref = None
        if isinstance(lease_ref, dict):
            ref = lease_ref.get("lease_ref")
        else:
            ref = getattr(lease_ref, "lease_ref", None) or getattr(lease_ref, "id", None)
        if not isinstance(ref, str) or not ref:
            return None
        fs_ctx = fs_ctx_from_agfs_path(path)
        fs_ctx["lease_ref"] = ref
        return fs_ctx

    async def _write_json(self, path: str, data: dict, lease_ref: object | None = None) -> None:
        """Write a JSON file to AGFS with encryption support."""
        self._require_writable()
        content = json.dumps(data, ensure_ascii=False, indent=2)
        if isinstance(content, str):
            content = content.encode("utf-8")

        await self._ensure_parent_dirs_async(path)
        await self._async_agfs.write(
            path,
            content,
            fs_ctx=self._fs_ctx_with_lease(path, lease_ref),
        )

    async def _ensure_parent_dirs_async(self, path: str) -> None:
        """Recursively create all parent directories for a file path."""
        try:
            await self._async_agfs.ensure_parent_dirs(path)
        except AGFSAlreadyExistsError:
            return

    def _build_account_key_index(
        self, account_id: str, users: Dict[str, dict]
    ) -> Dict[str, list[UserKeyEntry]]:
        """Build one account's complete index without traversing other accounts."""
        prefix_index: Dict[str, list[UserKeyEntry]] = {}
        for user_id, user_info in users.items():
            key_or_hash = user_info.get("key", "")
            if not key_or_hash:
                continue
            key_prefix = user_info.get("key_prefix", "") or self._get_key_prefix(key_or_hash)
            if not key_prefix:
                continue
            prefix_index.setdefault(key_prefix, []).append(
                UserKeyEntry(
                    account_id=account_id,
                    user_id=user_id,
                    role=Role(user_info.get("role", "user")),
                    key_or_hash=key_or_hash,
                    is_hashed=key_or_hash.startswith("$argon2"),
                )
            )
        return prefix_index

    async def _read_accounts_for_update(self) -> dict:
        data = await self._read_json(ACCOUNTS_PATH)
        if data is None:
            raise FailedPreconditionError(
                "Account registry is missing; refusing to overwrite it with account changes."
            )
        return data

    async def _save_accounts_json(
        self,
        *,
        updated_account_ids: set[str] | None = None,
        delete_account_ids: set[str] | None = None,
        reject_existing_account_ids: set[str] | None = None,
    ) -> set[str]:
        """Merge local account changes into the latest locked registry snapshot."""
        try:
            lease = await self._async_agfs.pathlock_acquire_exact(ACCOUNTS_PATH, timeout_secs=10.0)
        except LockAcquisitionError as exc:
            raise ResourceBusyError(
                "Another account operation is in progress. Please retry.",
                uri=ACCOUNTS_PATH,
                conflict_type="account_registry_busy",
            ) from exc
        user_guards = AsyncExitStack()
        try:
            data = await self._read_accounts_for_update()
            accounts = data.setdefault("accounts", {})
            for account_id in reject_existing_account_ids or set():
                if account_id in accounts:
                    raise AlreadyExistsError(account_id, "account")
            user_leases = {}
            guarded_accounts = set(delete_account_ids or set())
            guarded_accounts.update(
                account_id
                for account_id in updated_account_ids or set()
                if account_id in accounts
                and account_id in self._accounts
                and accounts[account_id].get("deletion") != self._accounts[account_id].deletion
            )
            for account_id in sorted(guarded_accounts):
                path = USERS_PATH_TEMPLATE.format(account_id=account_id)
                if await self._read_json(path) is not None:
                    user_leases[account_id] = await user_guards.enter_async_context(
                        self._users_registry_lock(account_id)
                    )
            created_account_ids = set()
            for account_id in updated_account_ids or set():
                info = self._accounts.get(account_id)
                if info is None:
                    continue
                if account_id not in accounts:
                    created_account_ids.add(account_id)
                accounts.setdefault(account_id, {})["created_at"] = info.created_at
                if info.deletion is not None:
                    accounts[account_id]["deletion"] = dict(info.deletion)
                else:
                    accounts[account_id].pop("deletion", None)
            for account_id in delete_account_ids or set():
                accounts.pop(account_id, None)
            for account_id in delete_account_ids or set():
                if account_id in user_leases:
                    path, user_lease = user_leases[account_id]
                    with suppress(AGFSNotFoundError):
                        await self._async_agfs.rm(
                            path, fs_ctx=self._fs_ctx_with_lease(path, user_lease)
                        )
            await self._write_json(ACCOUNTS_PATH, data, lease_ref=lease)
            return created_account_ids
        finally:
            try:
                await user_guards.aclose()
            finally:
                await self._async_agfs.pathlock_release(lease)

    async def _save_users_json(
        self,
        account_id: str,
        updated_users: Dict[str, dict] | None = None,
        *,
        deleted_user_ids: set[str] | None = None,
        reject_existing_user_ids: set[str] | None = None,
        replace_existing: bool = False,
        expected_api_keys: dict[str, str] | None = None,
        lease_ref: object | None = None,
        frozen_change: tuple[str, str, bool] | None = None,
        credential_change: tuple[str, str, str, bool] | None = None,
    ) -> tuple[str, ...] | None:
        """Merge targeted user mutations, or initialize a newly created account."""
        path = USERS_PATH_TEMPLATE.format(account_id=account_id)
        lease = lease_ref
        if lease is None:
            try:
                lease = await self._async_agfs.pathlock_acquire_exact(path, timeout_secs=10.0)
            except LockAcquisitionError as exc:
                raise ResourceBusyError(
                    "Another user operation is in progress for this account. Please retry.",
                    uri=path,
                    conflict_type="user_registry_busy",
                ) from exc
        try:
            if replace_existing:
                users = copy.deepcopy(updated_users or {})
                data = {"users": users}
            else:
                data = await self._read_json(path) or {"users": {}}
                users = data.setdefault("users", {})
            # Check persisted credentials while holding the cross-instance lease.
            # Request-time authentication and the local cache may already be stale.
            for user_id, expected_key in (expected_api_keys or {}).items():
                current_user = users.get(user_id, {})
                if current_user.get("deletion") or not await self._key_matches(
                    current_user.get("key", ""), expected_key
                ):
                    raise UnauthenticatedError("API key is no longer active")
            if updated_users is None and frozen_change is None and credential_change is None:
                account = self._accounts.get(account_id)
                if account is None:
                    return None
                users = copy.deepcopy(account.users)
                data["users"] = users
            elif not replace_existing:
                for user_id, user_info in (updated_users or {}).items():
                    if user_id in (reject_existing_user_ids or set()) and user_id in users:
                        raise AlreadyExistsError(user_id, "user")
                    replacement = copy.deepcopy(user_info)
                    if user_id in users and "frozen_files" in users[user_id]:
                        replacement["frozen_files"] = users[user_id]["frozen_files"]
                    users[user_id] = replacement
            for user_id in deleted_user_ids or set():
                users.pop(user_id, None)
            if credential_change is not None:
                user_id, material, prefix, rotate = credential_change
                accounts = (await self._read_accounts_for_update()).get("accounts", {})
                account_info = accounts.get(account_id)
                if account_info is None:
                    raise NotFoundError(account_id, "account")
                if account_info.get("deletion"):
                    raise FailedPreconditionError("Account deletion is in progress")
                user_info = users.get(user_id)
                if user_info is None:
                    raise NotFoundError(user_id, "user")
                if user_info.get("deletion"):
                    raise FailedPreconditionError("User deletion is in progress")
                if user_info.get("key") and not rotate:
                    raise AlreadyExistsError(user_id, "API key")
                user_info["key"] = material
                if prefix:
                    user_info["key_prefix"] = prefix
                else:
                    user_info.pop("key_prefix", None)
            paths = None
            if frozen_change is not None:
                user_id, uri, frozen = frozen_change
                accounts = (await self._read_accounts_for_update()).get("accounts", {})
                account_info = accounts.get(account_id)
                if account_info is None:
                    raise NotFoundError(account_id, "account")
                if account_info.get("deletion"):
                    raise FailedPreconditionError("Account deletion is in progress")
                target_user = users.get(user_id)
                if target_user is None:
                    raise NotFoundError(user_id, "user")
                if frozen:
                    if target_user.get("deletion"):
                        raise FailedPreconditionError("User deletion is in progress")
                    if target_user.get("role", "user") != Role.USER:
                        raise PermissionDeniedError("Frozen files require a USER target")
                paths = update_frozen_files(
                    target_user.get("frozen_files", []), user_id, uri, frozen
                )
                target_user["frozen_files"] = list(paths)
            await self._write_json(path, data, lease_ref=lease)

            account = self._accounts.get(account_id)
            if account is not None:
                key_index = self._build_account_key_index(account_id, users)
                account.users = users
                self._account_key_indexes[account_id] = key_index
            return paths
        finally:
            if lease_ref is None:
                await self._async_agfs.pathlock_release(lease)

    async def _write_groups_json(
        self,
        account_id: str,
        groups: dict,
        *,
        lease_ref: object | None = None,
    ) -> None:
        path = GROUPS_PATH_TEMPLATE.format(account_id=account_id)
        await self._write_json(path, {"groups": groups}, lease_ref=lease_ref)

    def _watcher_running(self) -> bool:
        return self._watch_task is not None and not self._watch_task.done()

    async def _refresh_accounts_for_management_read(self) -> None:
        async with self._mutation_lock:
            await self._refresh_accounts_for_management_read_unlocked()

    async def _refresh_users_for_management_read(self, account_id: str) -> None:
        async with self._mutation_lock:
            await self._refresh_users_for_management_read_unlocked(account_id)

    async def _refresh_accounts_for_management_read_unlocked(self) -> None:
        """Refresh account state while the caller holds ``_mutation_lock``."""
        if not self._watcher_running():
            async with self._reload_lock:
                await self._refresh_accounts_from_store_unlocked()

    async def _refresh_users_for_management_read_unlocked(self, account_id: str) -> None:
        """Refresh user state while the caller holds ``_mutation_lock``."""
        if not self._watcher_running():
            async with self._reload_lock:
                await self._refresh_account_users_from_store_unlocked(account_id)

    async def get_account(self, account_id: str) -> AccountSummary | None:
        await self._refresh_accounts_for_management_read()
        info = self._accounts.get(account_id)
        if info is None:
            return None
        return self._account_summary(account_id, info)

    async def export_account_state(self, account_id: str) -> AccountStateExport | None:
        """Read the registry files without acquiring write locks or changing caches."""
        if error := validate_account_id(account_id):
            raise InvalidArgumentError(error)
        data = await self._read_json(ACCOUNTS_PATH)
        account = (data or {}).get("accounts", {}).get(account_id)
        if account is None:
            return None
        if account.get("deletion") is not None:
            return AccountStateExport(status="deleting", users={}, groups={})
        data = await self._read_json(USERS_PATH_TEMPLATE.format(account_id=account_id))
        users = {
            user_id: AccountUserState(
                role=user.get("role", "user"),
                frozen_files=validate_frozen_files(user.get("frozen_files", []), user_id),
                deleting=user.get("deletion") is not None,
            )
            for user_id, user in sorted((data or {}).get("users", {}).items())
        }
        data = await self._read_json(GROUPS_PATH_TEMPLATE.format(account_id=account_id))
        groups = {
            group_id: sorted(group.get("members", []))
            for group_id, group in sorted((data or {}).get("groups", {}).items())
        }
        return AccountStateExport(status="active", users=users, groups=groups)

    @asynccontextmanager
    async def account_restore_guard(self, account_id: str):
        self._require_writable()
        if error := validate_account_id(account_id):
            raise InvalidArgumentError(error)
        path = f"/local/{account_id}/_system/.ovpack-restore"
        guard = PathLockGuard(self._async_agfs)
        try:
            try:
                await guard.acquire(lambda: self._async_agfs.pathlock_acquire_exact(path))
            except LockAcquisitionError as exc:
                raise ResourceBusyError(
                    "Another account restore is in progress. Please retry.",
                    uri=path,
                    conflict_type="account_restore_busy",
                ) from exc
            yield
        finally:
            await guard.close()

    async def restore_batch(
        self,
        account_id: str,
        operation: AccountRestoreOperation,
        records: list[AccountRestoreRecord],
    ) -> None:
        """Apply a validated batch to fresh persisted state under cross-instance leases."""
        self._require_writable()
        validate_restore_batch(operation, records)
        if error := validate_account_id(account_id):
            raise InvalidArgumentError(error)
        if not records:
            return
        async with self._mutation_lock:
            await self._restore_batch_unlocked(account_id, operation, records)

    async def _restore_batch_unlocked(
        self,
        account_id: str,
        operation: AccountRestoreOperation,
        records: list[AccountRestoreRecord],
        *,
        protect_last_admin: bool = True,
    ) -> None:
        async with self._reload_lock, self._users_registry_lock(account_id) as (path, lease):
            await self._refresh_accounts_from_store_unlocked()
            account = self._require_account(account_id)
            data = await self._read_json(path) or {"users": {}}
            users = data.setdefault("users", {})
            if operation in {"create_group", "add_member", "remove_member"}:
                groups = await self._restore_group_batch_unlocked(
                    account_id, operation, records, users
                )
            else:
                # Local metadata-only edits leave memberships untouched. A fresh user
                # snapshot from a peer can contain deleted or recreated identities.
                refresh_groups = operation == "create_user" or (
                    account.groups_loaded and users != account.users
                )
                self._apply_restore_user_batch(
                    operation, records, users, protect_last_admin=protect_last_admin
                )
                groups = None
                if refresh_groups:
                    groups_data = await self._read_json(
                        GROUPS_PATH_TEMPLATE.format(account_id=account_id)
                    )
                    groups = (groups_data or {}).get("groups", {})
                await self._write_json(path, data, lease_ref=lease)
            # Publish only successfully persisted state, including current key material.
            account.users = users
            self._account_key_indexes[account_id] = self._build_account_key_index(account_id, users)
            if groups is not None:
                self._cache_groups(account_id, account, groups)

    @staticmethod
    def _apply_restore_user_batch(
        operation: AccountRestoreOperation,
        records: list[AccountRestoreRecord],
        users: dict[str, dict],
        *,
        protect_last_admin: bool,
    ) -> None:
        initial_admins = 0
        if protect_last_admin and operation == "set_role":
            initial_admins = sum(
                user.get("role") == Role.ADMIN and not user.get("deletion")
                for user in users.values()
            )
        active_admins = initial_admins
        for record in records:
            user_id = record["user_id"]
            if error := validate_user_id(user_id):
                raise InvalidArgumentError(error)
            if operation == "create_user":
                role = validate_account_user_creation_role(record["role"])
                if len(user_id) > 64:
                    raise InvalidArgumentError("user_id must not exceed 64 characters.")
                if user_id in users:
                    raise AlreadyExistsError(user_id, "user")
                users[user_id] = {"role": role}
                continue
            if operation == "set_role":
                role = validate_account_user_role(record["role"])
            else:
                uri = frozen_file_uri(user_id, record["path"])
            user = users.get(user_id)
            if user is None:
                raise NotFoundError(user_id, "user")
            if operation == "set_role":
                if user.get("deletion"):
                    raise FailedPreconditionError("User deletion is in progress")
                if user.get("role") == Role.GLOBAL:
                    raise InvalidArgumentError(
                        "GLOBAL identities cannot change roles; delete and recreate instead."
                    )
                active_admins += int(role == Role.ADMIN) - int(user.get("role") == Role.ADMIN)
                user["role"] = role
            else:
                frozen = record["frozen"]
                if frozen:
                    if user.get("deletion"):
                        raise FailedPreconditionError("User deletion is in progress")
                    if operation == "set_frozen_file" and user.get("role", "user") != Role.USER:
                        raise PermissionDeniedError("Frozen files require a USER target")
                user["frozen_files"] = list(
                    update_frozen_files(user.get("frozen_files", []), user_id, uri, frozen)
                )
        if initial_admins and active_admins == 0:
            raise FailedPreconditionError("Cannot demote the last active account admin")

    async def _restore_group_batch_unlocked(
        self,
        account_id: str,
        operation: AccountRestoreOperation,
        records: list[AccountRestoreRecord],
        users: dict[str, dict],
    ) -> dict[str, dict]:
        async with self._locked_groups(account_id) as (groups, lease):
            changed = False
            for record in records:
                group_id = record["group_id"]
                if error := validate_identifier_part(group_id, "group_id"):
                    raise InvalidArgumentError(error)
                if operation == "create_group":
                    if group_id in groups:
                        raise AlreadyExistsError(group_id, "group")
                    groups[group_id] = {"members": []}
                    changed = True
                    continue
                user_id = record["user_id"]
                if error := validate_user_id(user_id):
                    raise InvalidArgumentError(error)
                group = self._require_group(groups, group_id)
                members = set(group.get("members", []))
                if operation == "add_member":
                    user = users.get(user_id)
                    if user is None:
                        raise NotFoundError(user_id, "user")
                    if user.get("deletion"):
                        raise FailedPreconditionError("User deletion is in progress")
                    if user_id in members:
                        continue
                    members.add(user_id)
                else:
                    if user_id not in members:
                        continue
                    members.remove(user_id)
                group["members"] = sorted(members)
                changed = True
            if changed:
                await self._write_groups_json(account_id, groups, lease_ref=lease)
            return groups

    @asynccontextmanager
    async def _group_update(self, account_id: str):
        if error := validate_account_id(account_id):
            raise InvalidArgumentError(error)
        # Match deletion and restore: users.json before groups.json.
        async with self._mutation_lock, self._reload_lock, self._users_registry_lock(account_id):
            await self._refresh_accounts_from_store_unlocked()
            account = self._require_account(account_id)
            async with self._locked_groups(account_id) as (groups, lease):
                # Publish the persisted snapshot even on a no-op or failed update.
                # Writers replace group entries in the copy until persistence succeeds.
                self._cache_groups(account_id, account, groups)
                yield account, groups.copy(), lease

    @asynccontextmanager
    async def _locked_groups(self, account_id: str):
        path = GROUPS_PATH_TEMPLATE.format(account_id=account_id)
        try:
            lease = await self._async_agfs.pathlock_acquire_exact(path, timeout_secs=10.0)
        except LockAcquisitionError as exc:
            raise ResourceBusyError(
                "Another group operation is in progress for this account. Please retry.",
                uri=path,
                conflict_type="group_registry_busy",
            ) from exc
        try:
            data = await self._read_json(path)
            yield (data or {}).get("groups", {}), lease
        finally:
            await self._async_agfs.pathlock_release(lease)

    @asynccontextmanager
    async def _users_registry_lock(self, account_id: str):
        path = USERS_PATH_TEMPLATE.format(account_id=account_id)
        try:
            lease = await self._async_agfs.pathlock_acquire_exact(path, timeout_secs=10.0)
        except LockAcquisitionError as exc:
            raise ResourceBusyError(
                "Another user operation is in progress for this account. Please retry.",
                uri=path,
                conflict_type="user_registry_busy",
            ) from exc
        try:
            yield path, lease
        finally:
            await self._async_agfs.pathlock_release(lease)

    async def get_frozen_files(self, account_id: str, user_id: str) -> tuple[str, ...]:
        if error := validate_user_id(user_id):
            raise InvalidArgumentError(error)
        if error := validate_account_id(account_id):
            raise InvalidArgumentError(error)
        data = await self._read_json(USERS_PATH_TEMPLATE.format(account_id=account_id))
        user = (data or {}).get("users", {}).get(user_id, {})
        return validate_frozen_files(user.get("frozen_files", []), user_id)

    async def list_frozen_files(self, account_id: str) -> dict[str, tuple[str, ...]]:
        if error := validate_account_id(account_id):
            raise InvalidArgumentError(error)
        data = await self._read_json(USERS_PATH_TEMPLATE.format(account_id=account_id))
        return {
            user_id: validate_frozen_files(user.get("frozen_files", []), user_id)
            for user_id, user in (data or {}).get("users", {}).items()
        }

    async def set_frozen_file(
        self, account_id: str, user_id: str, path: str, frozen: bool
    ) -> tuple[str, ...]:
        self._require_writable()
        uri = frozen_file_uri(user_id, path)
        if error := validate_account_id(account_id):
            raise InvalidArgumentError(error)
        paths = await self._save_users_json(account_id, frozen_change=(user_id, uri, frozen))
        assert paths is not None
        return paths

    def _account_summary(self, account_id: str, info: AccountInfo) -> AccountSummary:
        """Credential-free metadata for one in-memory account (O(1))."""
        summary: AccountSummary = {
            "account_id": account_id,
            "created_at": info.created_at,
            "user_count": len(info.users),
            "status": "deleting" if info.deletion else "active",
        }
        if info.deletion:
            summary["task_id"] = info.deletion["task_id"]
        return summary

    async def get_user(self, account_id: str, user_id: str) -> UserSummary | None:
        account = self._accounts.get(account_id)
        if account is None:
            return None
        user = account.users.get(user_id)
        return UserSummary(user_id=user_id, role=user.get("role", Role.USER)) if user else None

    async def get_user_membership(self, account_id: str, user_id: str) -> UserSummary | None:
        """Refresh-first point read, symmetric with ``get_account``.

        The hot-path ``get_user`` reads in-memory state directly; this admin
        probe first honors the persisted registry when the watcher is off, so a
        user created or re-roled by a peer process is visible cross-instance
        instead of returning a stale 404 or role. Mirrors
        ``list_users_page(fresh=False)``: the refresh raises
        ``NotFoundError(account)`` for an unknown account and that bubbles up as
        a 404, matching the list endpoint.
        """
        await self._refresh_users_for_management_read(account_id)
        return await self.get_user(account_id, user_id)

    @deprecated(
        "get_user_for_management is a FileStore compatibility path and will be removed.",
        category=None,
    )
    async def get_user_for_management(self, account_id: str, user_id: str) -> UserSummary | None:
        await self._refresh_users_for_management_read(account_id)
        return await self.get_user(account_id, user_id)

    async def create_account_with_api_key(
        self,
        account_id: str,
        admin_user_id: str,
        api_key: str,
        *,
        lease_ref: object | None = None,
    ) -> None:
        self._require_writable()
        async with self._mutation_lock:
            await self._refresh_accounts_for_management_read_unlocked()
            await self._create_account_identity(
                account_id,
                admin_user_id,
                api_key,
                lease_ref=lease_ref,
            )

    async def create_account(
        self,
        account_id: str,
        admin_user_id: str,
        *,
        lease_ref: object | None = None,
    ) -> None:
        self._require_writable()
        async with self._mutation_lock:
            await self._refresh_accounts_for_management_read_unlocked()
            await self._create_account_identity(account_id, admin_user_id, lease_ref=lease_ref)

    async def create_user(self, account_id: str, user_id: str, role: str) -> None:
        self._require_writable()
        async with self._mutation_lock:
            await self._create_user_identity(account_id, user_id, role)

    async def create_user_with_api_key(
        self,
        account_id: str,
        user_id: str,
        role: str,
        api_key: str,
    ) -> None:
        self._require_writable()
        async with self._mutation_lock:
            await self._create_user_identity(
                account_id,
                user_id,
                role,
                api_key=api_key,
            )

    async def delete_account(self, account_id: str) -> None:
        self._require_writable()
        async with self._mutation_lock:
            await self._refresh_accounts_for_management_read_unlocked()
            await self._delete_account_identity(account_id)

    async def list_accounts(
        self,
        name_filter: str | None = None,
        limit: int | None = None,
        page: int = 1,
        query_filter: str | None = None,
    ) -> list[AccountSummary]:
        await self._refresh_accounts_for_management_read()
        return self._get_accounts(
            name_filter=name_filter,
            limit=limit,
            page=page,
            query_filter=query_filter,
        )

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
        if fresh:
            async with self._mutation_lock:
                async with self._reload_lock:
                    await self._refresh_account_users_from_store_unlocked(account_id)
        else:
            await self._refresh_users_for_management_read(account_id)
        return self._get_users_page(
            account_id,
            limit=limit,
            name_filter=name_filter,
            role_filter=role_filter,
            expose_key=True,
            page=page,
            query_filter=query_filter,
        )

    async def set_role(self, account_id: str, user_id: str, role: str) -> None:
        """Change only the persisted role, preserving current credentials under the lease."""
        self._require_writable()
        if error := validate_account_id(account_id):
            raise InvalidArgumentError(error)
        async with self._mutation_lock:
            await self._restore_batch_unlocked(
                account_id,
                "set_role",
                [{"user_id": user_id, "role": role}],
                protect_last_admin=False,
            )

    async def begin_deletion(
        self,
        account_id: str,
        user_id: str | None,
        *,
        task_id: str,
        owner_account_id: str,
        owner_user_id: str,
    ) -> tuple[DeletionRecord, bool]:
        self._require_writable()
        async with self._mutation_lock:
            await self._refresh_accounts_for_management_read_unlocked()
            if user_id is not None:
                await self._refresh_users_for_management_read_unlocked(account_id)
            return await self._begin_deletion(
                account_id,
                user_id,
                task_id=task_id,
                owner_account_id=owner_account_id,
                owner_user_id=owner_user_id,
            )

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
        self._require_writable()
        async with self._mutation_lock:
            return await self._replace_deletion_task(
                account_id,
                user_id,
                expected_task_id=expected_task_id,
                task_id=task_id,
                owner_account_id=owner_account_id,
                owner_user_id=owner_user_id,
            )

    async def finish_deletion(self, account_id: str, user_id: str | None, task_id: str) -> bool:
        self._require_writable()
        async with self._mutation_lock:
            return await self._finish_deletion(account_id, user_id, task_id)

    async def get_deletion(
        self, account_id: str, user_id: str | None = None
    ) -> DeletionRecord | None:
        return self._get_deletion(account_id) or (
            self._get_deletion(account_id, user_id) if user_id is not None else None
        )

    async def iter_deletions(
        self,
    ) -> list[tuple[str, str | None, DeletionRecord]]:
        return self._iter_deletions()

    async def create_group(self, account_id: str, group_id: str) -> GroupSummary:
        self._require_writable()
        return await self._create_group(account_id, group_id)

    async def get_groups(self, account_id: str) -> list[GroupSummary]:
        await self._refresh_accounts_for_management_read()
        await self._ensure_account_groups_loaded(account_id)
        return self._get_groups(account_id)

    async def get_group_members(self, account_id: str, group_id: str) -> list[str]:
        await self._refresh_accounts_for_management_read()
        await self._ensure_account_groups_loaded(account_id)
        return self._get_group_members(account_id, group_id)

    async def get_user_group_ids(self, account_id: str, user_id: str) -> tuple[str, ...]:
        account = self._accounts.get(account_id)
        if account is None or user_id not in account.users:
            return ()
        await self._ensure_account_groups_loaded(account_id)
        return self._get_user_group_ids(account_id, user_id)

    async def add_group_members(self, account_id: str, group_id: str, user_ids: list[str]) -> bool:
        self._require_writable()
        return await self._add_group_members(account_id, group_id, user_ids)

    async def remove_group_members(
        self, account_id: str, group_id: str, user_ids: list[str]
    ) -> bool:
        self._require_writable()
        return await self._remove_group_members(account_id, group_id, user_ids)

    async def delete_group(self, account_id: str, group_id: str) -> None:
        self._require_writable()
        await self._delete_group(account_id, group_id)

    async def replace_active_user_api_key(
        self,
        account_id: str,
        user_id: str,
        api_key: str,
        *,
        expected_api_key: str | None = None,
    ) -> None:
        self._require_writable()
        async with self._mutation_lock:
            await self._set_user_key(
                account_id,
                user_id,
                api_key,
                rotate=True,
                expected_api_key=expected_api_key,
            )

    @staticmethod
    async def _key_matches(material: str, api_key: str) -> bool:
        if not material:
            return False
        if not material.startswith("$argon2"):
            return hmac.compare_digest(material, api_key)
        try:
            return await asyncio.to_thread(PasswordHasher().verify, material, api_key)
        except VerificationError:
            return False

    async def verify_api_key(
        self,
        api_key: str,
        *,
        account_id_hint: str | None = None,
        user_id_hint: str | None = None,
    ) -> tuple[str, str] | None:
        indexes = (
            (self._account_key_indexes.get(account_id_hint, {}),)
            if account_id_hint is not None
            else tuple(self._account_key_indexes.values())
        )
        key_prefix = self._get_key_prefix(api_key)
        for key_index in indexes:
            for entry in key_index.get(key_prefix, []):
                if user_id_hint is not None and entry.user_id != user_id_hint:
                    continue
                account = self._accounts.get(entry.account_id)
                if account is None or account.deletion is not None:
                    continue
                user = account.users.get(entry.user_id)
                if user is None or user.get("deletion"):
                    continue
                if await self._key_matches(entry.key_or_hash, api_key):
                    return entry.account_id, entry.user_id
        return None

    async def revoke_active_api_keys(self, account_id: str, user_id: str | None = None) -> None:
        self._require_writable()
        async with self._mutation_lock:
            await self._revoke_user_keys(account_id, user_id)

    async def get_user_key_fingerprint(self, account_id: str, user_id: str) -> str | None:
        account = self._accounts.get(account_id)
        if account is None or account.deletion is not None:
            return None
        user = account.users.get(user_id)
        if user is None or user.get("deletion"):
            return None
        material = user.get("key", "")
        return hashlib.sha256(material.encode()).hexdigest() if material else None
