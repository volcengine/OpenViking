# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Complete AccountStore backed by ciphertext-only internal HTTP persistence."""

import hmac
from typing import Any, Literal

import httpx
from pydantic import SecretStr, ValidationError, field_validator, model_validator

from openviking.core.identifiers import (
    MAX_IDENTIFIER_LENGTH,
    validate_identifier_part,
    validate_user_id,
)
from openviking.server.account_stores.base import AccountStore
from openviking.server.account_stores.credential_codec import (
    DIGEST_CREDENTIAL_PREFIX,
    AccountCredentialCodec,
)
from openviking.server.account_stores.models import (
    AccountStateExport,
    AccountSummary,
    AuthSnapshot,
    DeletionRecord,
    FrozenFileChange,
    GroupCreate,
    GroupSummary,
    TrustedAuthSnapshot,
    UserCreate,
    UserRoleChange,
    UsersPage,
    UserSummary,
    _FrozenFilePolicy,
    validate_frozen_file_changes,
    validate_frozen_files,
    validate_write_batch,
)
from openviking.server.identity import Role
from openviking.storage.account_service import protocol as wire
from openviking.storage.account_service.http_client import HTTPAccountService
from openviking.storage.internal_http import InternalServiceError, WireModel
from openviking_cli.exceptions import InvalidArgumentError, PermissionDeniedError
from openviking_cli.utils.config.http_store_config import HTTPStoreConfig


class HTTPAccountStoreConfig(HTTPStoreConfig):
    # Account uses the deployed SQL codec; never apply Task field encryption.
    field_encryption_key: None = None
    credential_storage: Literal["encrypted"] = "encrypted"
    credential_encryption_key: SecretStr | None = None
    read_only: bool = False

    @field_validator("credential_encryption_key")
    @classmethod
    def validate_credential_encryption_key(cls, value: SecretStr | None) -> SecretStr | None:
        if value is not None:
            try:
                AccountCredentialCodec.new_cipher(value.get_secret_value())
            except InvalidArgumentError:
                raise ValueError(
                    "credential_encryption_key must be base64-encoded 32 bytes"
                ) from None
        return value

    @model_validator(mode="after")
    def require_encryption_key(self) -> "HTTPAccountStoreConfig":
        if self.credential_encryption_key is None:
            raise ValueError("encrypted account storage requires credential_encryption_key")
        return self


class HTTPAccountStore(AccountStore):
    def __init__(
        self,
        params: dict[str, object] | None = None,
        *,
        bootstrap_default_account: bool = True,
        transport: httpx.AsyncBaseTransport | None = None,
    ):
        try:
            endpoint = HTTPAccountStoreConfig.model_validate(params or {})
        except ValidationError:
            raise InvalidArgumentError(
                "HTTP account storage requires valid base_url, token, encrypted credential_storage "
                "and a base64-encoded 32-byte credential_encryption_key; "
                "check account_store.params"
            ) from None
        self._service = HTTPAccountService(endpoint, transport)
        self._credential_codec = AccountCredentialCodec(
            endpoint.credential_storage,
            endpoint.credential_encryption_key.get_secret_value()
            if endpoint.credential_encryption_key is not None
            else None,
            provider_name="HTTP account",
        )
        self._read_only = endpoint.read_only
        self._bootstrap_default_account = bootstrap_default_account
        self._loaded = False

    @property
    def read_only(self) -> bool:
        return self._read_only

    async def load(self) -> None:
        await self._service.load()
        if not self._loaded:
            try:
                if self._bootstrap_default_account and not self.read_only:
                    # Explicit idempotent business provisioning, not discovery.
                    await self._call("ensure_default_account", wire.EmptyRequest())
            except BaseException:
                await self.close()
                raise
            self._loaded = True

    async def close(self) -> None:
        await self._service.close()

    async def _call(self, operation: str, request: WireModel) -> Any:
        route = wire.OPERATIONS[operation]
        if route.mutating and self.read_only:
            raise PermissionDeniedError("Account store is read-only.")
        return await self._service.request(route, request)

    def _seal(self, account_id: str, user_id: str, api_key: str) -> wire.StoredCredential:
        return wire.StoredCredential(
            lookup_digest=self._credential_codec.lookup_digest(api_key),
            material=self._credential_codec.encode(account_id, user_id, api_key),
            prefix=api_key[:8],
        )

    def _unseal(self, account_id: str, user_id: str, stored: wire.StoredCredential) -> str | None:
        if stored.material.startswith(DIGEST_CREDENTIAL_PREFIX):
            if not hmac.compare_digest(
                stored.material, DIGEST_CREDENTIAL_PREFIX + stored.lookup_digest
            ):
                raise InternalServiceError("invalid_response", 200, False)
            # Existing hashed credentials authenticate but cannot reveal the key.
            return None
        plaintext = self._credential_codec.decrypt(account_id, user_id, stored.material)
        if (
            plaintext is None
            or stored.lookup_digest not in self._credential_codec.lookup_candidates(plaintext)
        ):
            raise InternalServiceError("invalid_response", 200, False) from None
        return plaintext

    def _user(self, account_id: str, row: wire.UserRow) -> UserSummary:
        result = UserSummary(user_id=row.user_id, role=row.role)
        if row.credential is not None:
            api_key = self._unseal(account_id, row.user_id, row.credential)
            if api_key is not None:
                result["api_key"] = api_key
            elif row.credential.prefix is not None:
                result["key_prefix"] = row.credential.prefix
        return result

    @staticmethod
    def _frozen(paths: tuple[str, ...], user_id: str, *, mutating: bool = False) -> tuple[str, ...]:
        try:
            return validate_frozen_files(paths, user_id)
        except InvalidArgumentError:
            raise InternalServiceError("invalid_response", 200, mutating) from None

    async def get_account(self, account_id: str) -> AccountSummary | None:
        row = await self._call("get_account", wire.AccountRequest(account_id=account_id))
        if row is None:
            return None
        if row.account_id != account_id:
            raise InternalServiceError("invalid_response", 200, False)
        return row.model_dump(exclude_none=True)

    async def export_account_state(self, account_id: str) -> AccountStateExport | None:
        row = await self._call("export_account_state", wire.AccountRequest(account_id=account_id))
        if row is None:
            return None
        if row.account_id != account_id or (row.status == "deleting" and (row.users or row.groups)):
            raise InternalServiceError("invalid_response", 200, False)
        try:
            for user_id, state in row.users.items():
                if validate_user_id(user_id) or Role.parse(state.role) == Role.ROOT:
                    raise ValueError("Invalid account identity")
            for group_id, members in row.groups.items():
                if validate_identifier_part(group_id, "group_id") or any(
                    user_id not in row.users for user_id in members
                ):
                    raise ValueError("Invalid account group")
        except ValueError:
            raise InternalServiceError("invalid_response", 200, False) from None
        return AccountStateExport(
            status=row.status,
            users={
                user_id: {
                    "role": state.role,
                    "frozen_files": self._frozen(state.frozen_files, user_id),
                    "deleting": state.deleting,
                }
                for user_id, state in row.users.items()
            },
            groups=row.groups,
        )

    async def get_frozen_files(self, account_id: str, user_id: str) -> tuple[str, ...]:
        return self._frozen(
            await self._call(
                "get_frozen_files", wire.UserRequest(account_id=account_id, user_id=user_id)
            ),
            user_id,
        )

    async def list_frozen_files(self, account_id: str) -> dict[str, tuple[str, ...]]:
        rows = await self._call("list_frozen_files", wire.AccountRequest(account_id=account_id))
        return {user_id: self._frozen(paths, user_id) for user_id, paths in rows.items()}

    async def set_frozen_file(
        self, account_id: str, user_id: str, path: str, frozen: bool
    ) -> tuple[str, ...]:
        validate_frozen_file_changes([FrozenFileChange(user_id, path, frozen)])
        result = await self._call(
            "set_frozen_file",
            wire.FrozenFileRequest(
                account_id=account_id, user_id=user_id, path=path, frozen=frozen
            ),
        )
        return self._frozen(result, user_id, mutating=True)

    async def set_frozen_files(
        self,
        account_id: str,
        changes: list[FrozenFileChange],
        *,
        _policy: _FrozenFilePolicy = _FrozenFilePolicy.USER_ONLY,
    ) -> None:
        validate_frozen_file_changes(changes)
        if not isinstance(_policy, _FrozenFilePolicy):
            raise InvalidArgumentError("Invalid frozen file policy")
        if changes:
            await self._call(
                "set_frozen_files",
                wire.SetFrozenFilesRequest(
                    account_id=account_id,
                    changes=changes,
                    policy=_policy.value,
                ),
            )

    async def create_account(
        self, account_id: str, admin_user_id: str, *, lease_ref: object | None = None
    ) -> None:
        await self._call(
            "create_account",
            wire.CreateAccountRequest(account_id=account_id, admin_user_id=admin_user_id),
        )

    async def create_account_with_api_key(
        self, account_id: str, admin_user_id: str, api_key: str, *, lease_ref: object | None = None
    ) -> None:
        await self._call(
            "create_account",
            wire.CreateAccountRequest(
                account_id=account_id,
                admin_user_id=admin_user_id,
                credential=self._seal(account_id, admin_user_id, api_key),
            ),
        )

    async def delete_account(self, account_id: str) -> None:
        await self._call("delete_account", wire.AccountRequest(account_id=account_id))

    async def list_accounts(
        self,
        name_filter: str | None = None,
        limit: int | None = None,
        page: int = 1,
        query_filter: str | None = None,
    ) -> list[AccountSummary]:
        rows = await self._call(
            "list_accounts",
            wire.ListAccountsRequest(
                name_filter=name_filter, limit=limit, page=page, query_filter=query_filter
            ),
        )
        return [row.model_dump(exclude_none=True) for row in rows]

    async def get_user(self, account_id: str, user_id: str) -> UserSummary | None:
        row = await self._call("get_user", wire.UserRequest(account_id=account_id, user_id=user_id))
        if row is None:
            return None
        if row.user_id != user_id:
            raise InternalServiceError("invalid_response", 200, False)
        return self._user(account_id, row)

    async def create_user(self, account_id: str, user_id: str, role: str) -> None:
        validate_write_batch([UserCreate(user_id, role)], UserCreate)
        await self._call(
            "create_user", wire.CreateUserRequest(account_id=account_id, user_id=user_id, role=role)
        )

    async def create_users(self, account_id: str, users: list[UserCreate]) -> None:
        validate_write_batch(users, UserCreate)
        if users:
            await self._call(
                "create_users",
                wire.CreateUsersRequest(account_id=account_id, users=users),
            )

    async def create_user_with_api_key(
        self, account_id: str, user_id: str, role: str, api_key: str
    ) -> None:
        validate_write_batch([UserCreate(user_id, role)], UserCreate)
        await self._call(
            "create_user",
            wire.CreateUserRequest(
                account_id=account_id,
                user_id=user_id,
                role=role,
                credential=self._seal(account_id, user_id, api_key),
            ),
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
        result = await self._call(
            "list_users_page",
            wire.ListUsersRequest(
                account_id=account_id,
                limit=limit,
                name_filter=name_filter,
                role_filter=role_filter,
                page=page,
                query_filter=query_filter,
                fresh=fresh,
            ),
        )
        return UsersPage(
            users=[self._user(account_id, row) for row in result.users],
            total=result.total,
            account_total=result.account_total,
            manager_count=result.manager_count,
            key_count=result.key_count,
        )

    async def set_role(self, account_id: str, user_id: str, role: str) -> None:
        validate_write_batch(
            [UserRoleChange(user_id, role)],
            UserRoleChange,
            user_id_max_length=MAX_IDENTIFIER_LENGTH,
        )
        await self._call(
            "set_role", wire.SetRoleRequest(account_id=account_id, user_id=user_id, role=role)
        )

    async def set_roles(self, account_id: str, changes: list[UserRoleChange]) -> None:
        validate_write_batch(changes, UserRoleChange, user_id_max_length=MAX_IDENTIFIER_LENGTH)
        if changes:
            await self._call(
                "set_roles",
                wire.SetRolesRequest(account_id=account_id, changes=changes),
            )

    async def create_group(self, account_id: str, group_id: str) -> GroupSummary:
        validate_write_batch([GroupCreate(group_id)], GroupCreate)
        row = await self._call(
            "create_group", wire.GroupRequest(account_id=account_id, group_id=group_id)
        )
        if row.group_id != group_id:
            raise InternalServiceError("invalid_response", 200, True)
        return row.model_dump()

    async def create_groups(self, account_id: str, groups: list[GroupCreate]) -> None:
        validate_write_batch(groups, GroupCreate)
        if groups:
            await self._call(
                "create_groups",
                wire.CreateGroupsRequest(account_id=account_id, groups=groups),
            )

    async def get_groups(self, account_id: str) -> list[GroupSummary]:
        return [
            row.model_dump()
            for row in await self._call("get_groups", wire.AccountRequest(account_id=account_id))
        ]

    async def get_group_members(self, account_id: str, group_id: str) -> list[str]:
        return await self._call(
            "get_group_members", wire.GroupRequest(account_id=account_id, group_id=group_id)
        )

    async def get_user_group_ids(self, account_id: str, user_id: str) -> tuple[str, ...]:
        return await self._call(
            "get_user_group_ids", wire.UserRequest(account_id=account_id, user_id=user_id)
        )

    async def add_group_members(self, account_id: str, group_id: str, user_ids: list[str]) -> bool:
        return await self._call(
            "add_group_members",
            wire.GroupMembersRequest(account_id=account_id, group_id=group_id, user_ids=user_ids),
        )

    async def remove_group_members(
        self, account_id: str, group_id: str, user_ids: list[str]
    ) -> bool:
        return await self._call(
            "remove_group_members",
            wire.GroupMembersRequest(account_id=account_id, group_id=group_id, user_ids=user_ids),
        )

    async def delete_group(self, account_id: str, group_id: str) -> None:
        await self._call(
            "delete_group", wire.GroupRequest(account_id=account_id, group_id=group_id)
        )

    async def ensure_trusted_identities(self, identities: dict[str, set[str]]) -> dict[str, int]:
        result = await self._call(
            "ensure_trusted_identities",
            wire.ProvisionRequest(
                identities={account: sorted(users) for account, users in identities.items()}
            ),
        )
        return result.model_dump()

    async def begin_deletion(
        self,
        account_id: str,
        user_id: str | None,
        *,
        task_id: str,
        owner_account_id: str,
        owner_user_id: str,
    ) -> tuple[DeletionRecord, bool]:
        result = await self._call(
            "begin_deletion",
            wire.BeginDeletionRequest(
                account_id=account_id,
                user_id=user_id,
                task_id=task_id,
                owner_account_id=owner_account_id,
                owner_user_id=owner_user_id,
            ),
        )
        return result.deletion.model_dump(), result.created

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
        result = await self._call(
            "replace_deletion_task",
            wire.ReplaceDeletionRequest(
                account_id=account_id,
                user_id=user_id,
                expected_task_id=expected_task_id,
                task_id=task_id,
                owner_account_id=owner_account_id,
                owner_user_id=owner_user_id,
            ),
        )
        return result.model_dump()

    async def finish_deletion(self, account_id: str, user_id: str | None, task_id: str) -> bool:
        return await self._call(
            "finish_deletion",
            wire.FinishDeletionRequest(account_id=account_id, user_id=user_id, task_id=task_id),
        )

    async def get_deletion(
        self, account_id: str, user_id: str | None = None
    ) -> DeletionRecord | None:
        row = await self._call(
            "get_deletion", wire.DeletionRequest(account_id=account_id, user_id=user_id)
        )
        return row.model_dump() if row is not None else None

    async def iter_deletions(self) -> list[tuple[str, str | None, DeletionRecord]]:
        return [
            (row.account_id, row.user_id, row.deletion.model_dump())
            for row in await self._call("iter_deletions", wire.EmptyRequest())
        ]

    async def get_trusted_auth_snapshot(self, account_id: str, user_id: str) -> TrustedAuthSnapshot:
        row = await self._call(
            "get_trusted_auth_snapshot", wire.UserRequest(account_id=account_id, user_id=user_id)
        )
        if (
            row.account_id != account_id
            or row.user_id != user_id
            or (row.user is not None and row.user.user_id != user_id)
        ):
            raise InternalServiceError("invalid_response", 200, False)
        if row.user is not None:
            try:
                if Role.parse(row.user.role) == Role.ROOT:
                    raise ValueError("ROOT cannot be an account role")
            except ValueError:
                raise InternalServiceError("invalid_response", 200, False) from None
        return TrustedAuthSnapshot(
            account_id=account_id,
            user_id=user_id,
            user=row.user.model_dump() if row.user is not None else None,
            group_ids=row.group_ids,
            deletion=row.deletion.model_dump() if row.deletion is not None else None,
        )

    async def get_auth_snapshot(
        self, api_key: str, *, account_id_hint: str | None = None, user_id_hint: str | None = None
    ) -> AuthSnapshot | None:
        row = await self._get_auth_row(
            api_key, account_id_hint=account_id_hint, user_id_hint=user_id_hint
        )
        if row is None:
            return None
        return AuthSnapshot(
            account_id=row.account_id, user_id=row.user_id, role=row.role, group_ids=row.group_ids
        )

    async def _get_auth_row(
        self, api_key: str, *, account_id_hint: str | None = None, user_id_hint: str | None = None
    ) -> wire.AuthResult | None:
        # Keep the deployed single-digest protocol. Only a lookup miss falls back
        # to the legacy index; transport failures are not retried.
        for digest in self._credential_codec.lookup_candidates(api_key):
            row = await self._call(
                "get_auth_snapshot",
                wire.AuthRequest(
                    lookup_digest=digest,
                    account_id_hint=account_id_hint,
                    user_id_hint=user_id_hint,
                ),
            )
            if row is not None:
                break
        else:
            return None
        stored_key = self._unseal(row.account_id, row.user_id, row.credential)
        matches = (
            hmac.compare_digest(stored_key.encode(), api_key.encode())
            if stored_key is not None
            else self._credential_codec.matches(
                row.account_id, row.user_id, row.credential.material, api_key
            )
        )
        if (
            not matches
            or (account_id_hint is not None and account_id_hint != row.account_id)
            or (user_id_hint is not None and user_id_hint != row.user_id)
        ):
            return None
        try:
            if Role.parse(row.role) == Role.ROOT:
                raise ValueError("ROOT cannot be an account role")
        except ValueError:
            raise InternalServiceError("invalid_response", 200, False) from None
        return row

    async def verify_api_key(
        self, api_key: str, *, account_id_hint: str | None = None, user_id_hint: str | None = None
    ) -> tuple[str, str] | None:
        snapshot = await self.get_auth_snapshot(
            api_key, account_id_hint=account_id_hint, user_id_hint=user_id_hint
        )
        return (snapshot["account_id"], snapshot["user_id"]) if snapshot else None

    async def replace_active_user_api_key(
        self, account_id: str, user_id: str, api_key: str, *, expected_api_key: str | None = None
    ) -> None:
        expected_digest = None
        if expected_api_key is not None:
            expected_digest = self._credential_codec.lookup_digest(expected_api_key)
            row = await self._get_auth_row(
                expected_api_key, account_id_hint=account_id, user_id_hint=user_id
            )
            if row is not None:
                expected_digest = row.credential.lookup_digest
        # The service atomically compares the observed digest. A reset between
        # the lookup and this write still rejects the stale credential.
        await self._call(
            "replace_active_user_api_key",
            wire.ReplaceKeyRequest(
                account_id=account_id,
                user_id=user_id,
                credential=self._seal(account_id, user_id, api_key),
                expected_lookup_digest=expected_digest,
            ),
        )

    async def revoke_active_api_keys(self, account_id: str, user_id: str | None = None) -> None:
        await self._call(
            "revoke_active_api_keys", wire.DeletionRequest(account_id=account_id, user_id=user_id)
        )

    async def get_user_key_fingerprint(self, account_id: str, user_id: str) -> str | None:
        stored = await self._call(
            "get_user_key_fingerprint", wire.UserRequest(account_id=account_id, user_id=user_id)
        )
        if stored is None:
            return None
        self._unseal(account_id, user_id, stored)
        return self._credential_codec.fingerprint(stored.material)
