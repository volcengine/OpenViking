# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""API key operations over a complete account store."""

import base64
import hashlib
import hmac
import secrets
from typing import TYPE_CHECKING, Optional, Tuple, TypeGuard

from typing_extensions import deprecated

from openviking.observability.reporting.facts import (
    report_registry_change as _report_registry_change,
)
from openviking.server.account_stores.base import AccountStore
from openviking.server.account_stores.models import (
    AccountStateExport,
    DeletionRecord,
    FrozenFileChange,
    GroupCreate,
    TrustedAuthSnapshot,
    UserCreate,
    UserRoleChange,
    UserSummary,
    _FrozenFilePolicy,
    validate_frozen_file_changes,
)
from openviking.server.identity import ResolvedIdentity, Role
from openviking_cli.exceptions import (
    FailedPreconditionError,
    InvalidArgumentError,
    NotFoundError,
    PermissionDeniedError,
    UnauthenticatedError,
)

if TYPE_CHECKING:
    from openviking.privacy.data_policy import UserDataPolicyService


def _encode_segment(data: str) -> str:
    encoded = base64.urlsafe_b64encode(data.encode("utf-8"))
    return encoded.decode("utf-8").rstrip("=")


def _decode_segment(encoded: str) -> str:
    padding_needed = 4 - (len(encoded) % 4)
    if padding_needed != 4:
        encoded += "=" * padding_needed
    return base64.urlsafe_b64decode(encoded.encode("utf-8")).decode("utf-8")


def is_valid_format_key(api_key: str) -> bool:
    return bool(api_key) and len(api_key.split(".")) == 3


def parse_api_key(api_key: str) -> Tuple[str, str, str]:
    if not is_valid_format_key(api_key):
        raise ValueError("Invalid API key format")
    account_id, user_id, secret = api_key.split(".")
    return (
        _decode_segment(account_id),
        _decode_segment(user_id),
        _decode_segment(secret),
    )


def derive_seeded_api_key_secret(user_id: str, seed: str) -> str:
    if not isinstance(seed, str) or seed == "":
        raise InvalidArgumentError("seed must not be empty")
    return hashlib.sha256(f"{user_id}\0{seed}".encode("utf-8")).hexdigest()


def generate_api_key(account_id: str, user_id: str, seed: Optional[str] = None) -> str:
    secret = (
        derive_seeded_api_key_secret(user_id, seed) if seed is not None else secrets.token_hex(32)
    )
    return ".".join(map(_encode_segment, (account_id, user_id, secret)))


def mask_api_key(api_key: str) -> str:
    """Mask every secret character except the last four; fully hide malformed keys."""
    if not is_valid_format_key(api_key):
        return "*" * len(api_key)
    account, user, secret = api_key.split(".")
    visible_length = 4 if len(secret) > 4 else 0
    hidden_length = len(secret) - visible_length
    return f"{account}.{user}.{'*' * hidden_length}{secret[hidden_length:]}"


class APIKeyManager:
    """Coordinate API key operations over an already-constructed account store."""

    def __init__(
        self,
        root_key: str,
        store: AccountStore,
        *,
        issue_user_keys: bool = True,
    ) -> None:
        self._store = store
        self._root_api_key = root_key
        self._issue_user_keys = issue_user_keys
        self._data_policies: UserDataPolicyService | None = None

    def bind_data_policy_service(self, service: "UserDataPolicyService") -> None:
        self._data_policies = service
        service.bind_account_store(self._store)

    def require_writable(self) -> None:
        """Reject management writes before handlers acquire filesystem leases."""
        if self._store.read_only:
            raise PermissionDeniedError("Account store is read-only.")

    async def load(self) -> None:
        try:
            await self._store.load()
        except BaseException:
            await self.close()
            raise

    async def close(self) -> None:
        await self._store.close()

    async def _get_registered_identity(
        self, account_id: str, user_id: str
    ) -> ResolvedIdentity | None:
        """Read and validate the registered identity, or return None if missing.

        Freshness follows the store contract; deletion state is checked separately.
        """
        user = await self.get_user(account_id, user_id)
        if user is None:
            return None
        try:
            registered_role = Role.parse(user["role"])
            if registered_role == Role.ROOT:
                raise ValueError("ROOT is not an account role")
        except (KeyError, ValueError):
            raise UnauthenticatedError("Registered account identity has an invalid role") from None
        return ResolvedIdentity(role=registered_role, account_id=account_id, user_id=user_id)

    async def get_trusted_auth_snapshot(self, account_id: str, user_id: str) -> TrustedAuthSnapshot:
        return await self._store.get_trusted_auth_snapshot(account_id, user_id)

    @staticmethod
    def _is_authenticatable_identity(
        identity: ResolvedIdentity | None, deletion: DeletionRecord | None
    ) -> TypeGuard[ResolvedIdentity]:
        """Check whether the identity exists and has no account or user deletion record."""
        return identity is not None and deletion is None

    @staticmethod
    def _is_manageable_user(user: UserSummary | None, deletion: DeletionRecord | None) -> bool:
        """Check whether the user exists and has no deletion record.

        The caller must first confirm that the account exists and is active.
        """
        return user is not None and deletion is None

    async def resolve_identity(self, api_key: str) -> ResolvedIdentity:
        if self._root_api_key and hmac.compare_digest(api_key, self._root_api_key):
            return ResolvedIdentity(role=Role.ROOT)
        account_id, user_id = self._key_hints(api_key)
        snapshot = await self._store.get_auth_snapshot(
            api_key, account_id_hint=account_id, user_id_hint=user_id
        )
        if snapshot is None:
            raise UnauthenticatedError("Invalid API key")
        try:
            registered_role = Role.parse(snapshot["role"])
            if registered_role == Role.ROOT:
                raise ValueError("ROOT is not an account role")
        except (KeyError, ValueError):
            raise UnauthenticatedError("Registered account identity has an invalid role") from None
        return ResolvedIdentity(
            role=registered_role,
            account_id=snapshot["account_id"],
            user_id=snapshot["user_id"],
            group_ids=tuple(snapshot["group_ids"]),
        )

    @staticmethod
    def _key_hints(key: str) -> tuple[str, str]:
        if not is_valid_format_key(key):
            raise UnauthenticatedError("Invalid API key format")
        try:
            account_id, user_id, _ = parse_api_key(key)
        except (ValueError, UnicodeError):
            raise UnauthenticatedError("Invalid API key format") from None
        return account_id, user_id

    async def create_restore_account(self, account_id: str, admin_user_id: str) -> None:
        """Credential-free maintenance creation; retries use authoritative registry state."""
        self.require_writable()
        state = await self.export_account_state(account_id)
        if state is None:
            await self._store.create_account(account_id, admin_user_id)

    async def create_account(
        self,
        account_id: str,
        admin_user_id: str,
        seed: Optional[str] = None,
        *,
        lease_ref: object | None = None,
    ) -> str | None:
        if not self._issue_user_keys:
            await self._store.create_account(account_id, admin_user_id, lease_ref=lease_ref)
            key = None
        else:
            key = generate_api_key(account_id, admin_user_id, seed)
            await self._store.create_account_with_api_key(
                account_id, admin_user_id, key, lease_ref=lease_ref
            )
        _report_registry_change(
            "space_change", account_id, "", "created", registration_source="admin_api"
        )
        _report_registry_change(
            "membership_change",
            account_id,
            admin_user_id,
            "created",
            role="admin",
            registration_source="admin_api",
        )
        return key

    async def delete_account(self, account_id: str) -> None:
        try:
            await self._store.delete_account(account_id)
            _report_registry_change("space_change", account_id, "", "deleted")
        finally:
            if self._data_policies is not None:
                self._data_policies.invalidate_account(account_id)

    async def register_user(
        self,
        account_id: str,
        user_id: str,
        role: str = "user",
        seed: Optional[str] = None,
    ) -> str | None:
        if not self._issue_user_keys:
            await self._store.create_user(account_id, user_id, role)
            key = None
        else:
            key = generate_api_key(account_id, user_id, seed)
            await self._store.create_user_with_api_key(account_id, user_id, role, key)
        _report_registry_change(
            "membership_change",
            account_id,
            user_id,
            "created",
            role=str(role),
            registration_source="admin_api",
        )
        return key

    async def _create_user_identities(self, account_id: str, users: list[UserCreate]) -> None:
        """Internal backup replay entry: create identities without issuing API keys."""
        self.require_writable()
        await self._store.create_users(account_id, users)
        for user in users:
            _report_registry_change(
                "membership_change",
                account_id,
                user.user_id,
                "created",
                role=str(user.role),
                registration_source="backup_restore",
            )

    async def set_roles(self, account_id: str, changes: list[UserRoleChange]) -> None:
        self.require_writable()
        await self._store.set_roles(account_id, changes)
        for change in changes:
            _report_registry_change(
                "membership_change", account_id, change.user_id, "updated", role=str(change.role)
            )

    async def create_groups(self, account_id: str, groups: list[GroupCreate]) -> None:
        self.require_writable()
        await self._store.create_groups(account_id, groups)

    async def regenerate_key(self, account_id, user_id, seed=None, *, expected_api_key=None):
        if not self._issue_user_keys:
            raise FailedPreconditionError("Personal API keys are disabled in trusted mode")
        account = await self.get_account(account_id)
        if account is None:
            raise NotFoundError(account_id, "account")
        if account["status"] != "active":
            raise FailedPreconditionError(
                "Account deletion is in progress",
                details={"task_id": account.get("task_id")},
            )
        user = await self.get_user_for_management(account_id, user_id)
        if user is None:
            raise NotFoundError(user_id, "user")
        deletion = await self.get_deletion(account_id, user_id)
        if not self._is_manageable_user(user, deletion):
            raise FailedPreconditionError(
                "User deletion is in progress",
                details={"task_id": deletion.get("task_id")},
            )
        key = generate_api_key(account_id, user_id, seed)
        await self._store.replace_active_user_api_key(
            account_id, user_id, key, expected_api_key=expected_api_key
        )
        return key

    async def get_registered_user_role(self, account_id: str, user_id: str) -> Role | None:
        identity = await self._get_registered_identity(account_id, user_id)
        return identity.role if identity is not None else None

    async def resolve_oauth_identity(
        self, account_id: str, user_id: str, role: Role
    ) -> ResolvedIdentity:
        registered_identity = await self._get_registered_identity(account_id, user_id)
        deletion = (
            await self.get_deletion(account_id, user_id)
            if registered_identity is not None
            else None
        )
        if not self._is_authenticatable_identity(registered_identity, deletion):
            raise UnauthenticatedError("Account identity does not exist or is being deleted")
        try:
            authorized_account_role = Role.parse(role)
        except ValueError:
            raise UnauthenticatedError("Invalid OAuth authorization role") from None
        if not registered_identity.role.allows_token_role(authorized_account_role):
            raise UnauthenticatedError(
                "OAuth token's embedded role exceeds the user's current role; "
                "please re-authorize the client."
            )
        return ResolvedIdentity(
            role=authorized_account_role,
            account_id=account_id,
            user_id=user_id,
            from_oauth=True,
        )

    async def ensure_trusted_identities(self, identities):
        return await self._store.ensure_trusted_identities(identities)

    async def begin_deletion(self, account_id, user_id, **owner):
        deletion, created = await self._store.begin_deletion(account_id, user_id, **owner)
        if created:
            if user_id is None:
                _report_registry_change("space_change", account_id, "", "deleted")
            else:
                _report_registry_change("membership_change", account_id, user_id, "deleted")
        return deletion, created

    async def replace_deletion_task(self, account_id, user_id, **owner):
        return await self._store.replace_deletion_task(account_id, user_id, **owner)

    async def finish_deletion(self, account_id, user_id, task_id):
        try:
            return await self._store.finish_deletion(account_id, user_id, task_id)
        finally:
            if self._data_policies is not None:
                if user_id is None:
                    self._data_policies.invalidate_account(account_id)
                else:
                    self._data_policies.invalidate_user(account_id, user_id)

    async def is_creation_blocked(self, account_id: str, user_id: str) -> bool:
        """Use a store's combined check when available, preserving legacy stores."""
        check = getattr(self._store, "is_creation_blocked", None)
        if check is not None:
            return await check(account_id, user_id)
        if await self.get_deletion(account_id, user_id) is not None:
            return True
        return await self.get_user(account_id, user_id) is None

    async def get_deletion(self, account_id, user_id=None):
        return await self._store.get_deletion(account_id, user_id)

    async def iter_deletions(self):
        return await self._store.iter_deletions()

    async def get_account(self, account_id):
        return await self._store.get_account(account_id)

    async def get_frozen_files(self, account_id: str, user_id: str) -> tuple[str, ...]:
        return await self._store.get_frozen_files(account_id, user_id)

    async def list_frozen_files(self, account_id: str) -> dict[str, tuple[str, ...]]:
        return {
            owner: paths
            for owner, paths in (await self._store.list_frozen_files(account_id)).items()
            if paths
        }

    async def set_frozen_file(
        self,
        account_id: str,
        user_id: str,
        path: str,
        frozen: bool,
    ) -> tuple[str, ...]:
        self.require_writable()
        if self._data_policies is not None:
            self._data_policies.invalidate_frozen(account_id, user_id)
        try:
            return await self._store.set_frozen_file(account_id, user_id, path, frozen)
        finally:
            if self._data_policies is not None:
                self._data_policies.invalidate_frozen(account_id, user_id)

    async def set_frozen_files(
        self,
        account_id: str,
        changes: list[FrozenFileChange],
        *,
        _policy: _FrozenFilePolicy = _FrozenFilePolicy.USER_ONLY,
    ) -> None:
        self.require_writable()
        validate_frozen_file_changes(changes)
        if not changes:
            return
        user_ids = {change.user_id for change in changes}
        if self._data_policies is not None:
            for user_id in user_ids:
                self._data_policies.invalidate_frozen(account_id, user_id)
        try:
            await self._store.set_frozen_files(account_id, changes, _policy=_policy)
        finally:
            if self._data_policies is not None:
                for user_id in user_ids:
                    self._data_policies.invalidate_frozen(account_id, user_id)

    async def get_user(self, account_id, user_id):
        return await self._store.get_user(account_id, user_id)

    async def get_user_membership(self, account_id, user_id):
        return await self._store.get_user_membership(account_id, user_id)

    async def export_account_state(self, account_id: str) -> AccountStateExport | None:
        return await self._store.export_account_state(account_id)

    @deprecated(
        "get_user_for_management is a FileStore compatibility path and will be removed.",
        category=None,
    )
    async def get_user_for_management(self, account_id, user_id):
        return await self._store.get_user_for_management(account_id, user_id)

    async def list_accounts(self, **filters):
        return await self._store.list_accounts(**filters)

    async def list_users_page(self, account_id, **filters):
        expose_key = filters.pop("expose_key", True)
        mask_keys = filters.pop("mask_keys", False)
        hide_other_keys = filters.pop("hide_other_keys", False)
        # The masked view still shows the caller's own stored key in plaintext,
        # but only when account and user match the key's embedded identity.
        viewer_account_id = filters.pop("viewer_account_id", None)
        viewer_user_id = filters.pop("viewer_user_id", None)
        store_filters = {
            name: filters[name]
            for name in (
                "limit",
                "name_filter",
                "role_filter",
                "page",
                "query_filter",
                "fresh",
            )
            if name in filters
        }
        page = await self._store.list_users_page(account_id, **store_filters)
        if not expose_key or not self._issue_user_keys:
            page["key_count"] = 0
            for user in page["users"]:
                user.pop("api_key", None)
                user.pop("key_prefix", None)
        elif mask_keys or hide_other_keys:
            for user in page["users"]:
                # GLOBAL identities are ROOT-only to manage. Other roles may
                # observe that the identity exists, never its credentials.
                if str(user.get("role")) == Role.GLOBAL:
                    api_key = user.pop("api_key", None)
                    user.pop("key_prefix", None)
                    if not hide_other_keys:
                        user["api_key_available"] = bool(api_key)
                    continue
                if hide_other_keys and (
                    account_id != viewer_account_id or user.get("user_id") != viewer_user_id
                ):
                    user.pop("api_key", None)
                    user.pop("key_prefix", None)
                    continue
                if api_key := user.pop("api_key", None):
                    if self._is_viewer_own_key(
                        api_key,
                        account_id,
                        user.get("user_id"),
                        viewer_account_id,
                        viewer_user_id,
                    ):
                        user["api_key"] = api_key
                    elif not hide_other_keys:
                        user["key_prefix"] = mask_api_key(api_key)
                    else:
                        user.pop("key_prefix", None)
        return page

    @staticmethod
    def _is_viewer_own_key(
        api_key,
        account_id,
        row_user_id,
        viewer_account_id,
        viewer_user_id,
    ) -> bool:
        """Strict account/user match between the caller and a listed key."""
        if not viewer_account_id or not viewer_user_id:
            return False
        if account_id != viewer_account_id or row_user_id != viewer_user_id:
            return False
        try:
            key_account_id, key_user_id, _ = parse_api_key(api_key)
        except (ValueError, UnicodeError):
            return False
        return key_account_id == viewer_account_id and key_user_id == viewer_user_id

    async def has_user(self, account_id, user_id):
        return await self.get_user(account_id, user_id) is not None

    async def get_user_group_ids(self, account_id, user_id):
        return await self._store.get_user_group_ids(account_id, user_id)

    async def set_role(self, account_id, user_id, role):
        await self._store.set_role(account_id, user_id, role)
        _report_registry_change("membership_change", account_id, user_id, "updated", role=str(role))

    async def create_group(self, account_id, group_id):
        return await self._store.create_group(account_id, group_id)

    async def get_groups(self, account_id):
        return await self._store.get_groups(account_id)

    async def get_group_members(self, account_id, group_id):
        return await self._store.get_group_members(account_id, group_id)

    async def add_group_members(self, account_id, group_id, user_ids):
        return await self._store.add_group_members(account_id, group_id, user_ids)

    async def remove_group_members(self, account_id, group_id, user_ids):
        return await self._store.remove_group_members(account_id, group_id, user_ids)

    async def delete_group(self, account_id, group_id):
        await self._store.delete_group(account_id, group_id)

    async def get_user_key_fingerprint(self, account_id, user_id):
        return await self._store.get_user_key_fingerprint(account_id, user_id)
