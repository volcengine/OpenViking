# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Asynchronous account and API key persistence contract."""

from abc import ABC, abstractmethod

from typing_extensions import deprecated

from openviking.server.account_stores.models import (
    AccountRestoreOperation,
    AccountRestoreRecord,
    AccountSummary,
    AccountUserState,
    AuthSnapshot,
    DeletionRecord,
    GroupSummary,
    TrustedAuthSnapshot,
    UsersPage,
    UserSummary,
    validate_restore_batch,
)


class AccountStore(ABC):
    """Nominal contract implemented by every complete account store provider."""

    @property
    def read_only(self) -> bool:
        """Whether management writes must be rejected before acquiring locks."""
        return False

    async def restore_batch(
        self,
        account_id: str,
        operation: AccountRestoreOperation,
        records: list[AccountRestoreRecord],
    ) -> None:
        """Replay at most 100 mutations; relational stores commit one transaction."""
        validate_restore_batch(operation, records)
        for record in records:
            if operation == "create_user":
                await self.create_user(account_id, record["user_id"], record["role"])
            elif operation == "set_role":
                await self.set_role(account_id, record["user_id"], record["role"])
            elif operation == "create_group":
                await self.create_group(account_id, record["group_id"])
            elif operation == "add_member":
                await self.add_group_members(account_id, record["group_id"], [record["user_id"]])
            elif operation == "set_frozen_file":
                await self.set_frozen_file(
                    account_id, record["user_id"], record["path"], record["frozen"]
                )
            else:
                await self.remove_group_members(account_id, record["group_id"], [record["user_id"]])

    @abstractmethod
    async def load(self) -> None: ...

    @abstractmethod
    async def close(self) -> None: ...

    # Account
    @abstractmethod
    async def get_account(self, account_id: str) -> AccountSummary | None: ...

    async def get_account_status(self, account_id: str) -> str | None:
        """Fresh maintenance status; SQL providers avoid the summary's user count."""
        account = await self.get_account(account_id)
        return account["status"] if account is not None else None

    async def get_frozen_files(self, account_id: str, user_id: str) -> tuple[str, ...]:
        """Read one user's write restrictions."""
        return ()

    async def list_frozen_files(self, account_id: str) -> dict[str, tuple[str, ...]]:
        """Return all registered user snapshots, including empty lists, for account-wide checks."""
        return {}

    async def set_frozen_file(
        self, account_id: str, user_id: str, path: str, frozen: bool
    ) -> tuple[str, ...]:
        """Atomically change one path; providers without this capability reject it."""
        from openviking_cli.exceptions import FailedPreconditionError

        raise FailedPreconditionError("Account store does not support frozen files")

    @abstractmethod
    async def create_account(
        self,
        account_id: str,
        admin_user_id: str,
        *,
        lease_ref: object | None = None,
    ) -> None: ...

    @abstractmethod
    async def create_account_with_api_key(
        self,
        account_id: str,
        admin_user_id: str,
        api_key: str,
        *,
        lease_ref: object | None = None,
    ) -> None: ...

    @abstractmethod
    async def delete_account(self, account_id: str) -> None: ...

    @abstractmethod
    async def list_accounts(
        self,
        name_filter: str | None = None,
        limit: int | None = None,
        page: int = 1,
        query_filter: str | None = None,
    ) -> list[AccountSummary]: ...

    # User
    @abstractmethod
    async def get_user(self, account_id: str, user_id: str) -> UserSummary | None: ...

    async def get_user_membership(self, account_id: str, user_id: str) -> UserSummary | None:
        """Point-read one user for the admin membership probe.

        Mirrors ``get_account``: stores whose in-memory state can lag a peer
        process (FileStore with the watcher off) override this to refresh from
        the persisted registry first. Query-per-call stores (MySQL) are always
        fresh and keep the default delegation.
        """
        return await self.get_user(account_id, user_id)

    async def get_account_user_states(self, account_id: str) -> dict[str, AccountUserState]:
        """Read complete maintenance metadata directly from authoritative storage.

        Include deleting users and empty frozen lists; never return credentials.
        Cache-backed providers must bypass their authentication caches here.
        """
        from openviking_cli.exceptions import FailedPreconditionError

        raise FailedPreconditionError(
            "Account store does not support fresh account-wide user state"
        )

    @deprecated(
        "get_user_for_management is a FileStore compatibility path and will be removed.",
        category=None,
    )
    async def get_user_for_management(self, account_id: str, user_id: str) -> UserSummary | None:
        """Return one user for an explicit management read."""
        return await self.get_user(account_id, user_id)

    @abstractmethod
    async def create_user(self, account_id: str, user_id: str, role: str) -> None: ...

    @abstractmethod
    async def create_user_with_api_key(
        self,
        account_id: str,
        user_id: str,
        role: str,
        api_key: str,
    ) -> None: ...

    @abstractmethod
    async def list_users_page(
        self,
        account_id: str,
        limit: int | None = 100,
        name_filter: str | None = None,
        role_filter: str | None = None,
        page: int = 1,
        query_filter: str | None = None,
        fresh: bool = False,
    ) -> UsersPage: ...

    @abstractmethod
    async def set_role(self, account_id: str, user_id: str, role: str) -> None: ...

    # Group
    @abstractmethod
    async def create_group(self, account_id: str, group_id: str) -> GroupSummary: ...

    @abstractmethod
    async def get_groups(self, account_id: str) -> list[GroupSummary]: ...

    @abstractmethod
    async def get_group_members(self, account_id: str, group_id: str) -> list[str]: ...

    async def get_group_memberships(self, account_id: str) -> dict[str, list[str]]:
        """Read account-wide membership; cached/batch-capable providers must override."""
        return {
            group["group_id"]: await self.get_group_members(account_id, group["group_id"])
            for group in await self.get_groups(account_id)
        }

    @abstractmethod
    async def get_user_group_ids(self, account_id: str, user_id: str) -> tuple[str, ...]: ...

    @abstractmethod
    async def add_group_members(self, account_id: str, group_id: str, user_ids: list[str]) -> bool:
        """Atomically add existing active users, ignoring duplicate memberships."""
        ...

    @abstractmethod
    async def remove_group_members(
        self, account_id: str, group_id: str, user_ids: list[str]
    ) -> bool:
        """Atomically remove memberships, returning whether any member was removed."""
        ...

    @abstractmethod
    async def delete_group(self, account_id: str, group_id: str) -> None: ...

    # Provisioning
    @abstractmethod
    async def ensure_trusted_identities(
        self, identities: dict[str, set[str]]
    ) -> dict[str, int]: ...

    # Deletion
    @abstractmethod
    async def begin_deletion(
        self,
        account_id: str,
        user_id: str | None,
        *,
        task_id: str,
        owner_account_id: str,
        owner_user_id: str,
    ) -> tuple[DeletionRecord, bool]: ...

    @abstractmethod
    async def replace_deletion_task(
        self,
        account_id: str,
        user_id: str | None,
        *,
        expected_task_id: str,
        task_id: str,
        owner_account_id: str,
        owner_user_id: str,
    ) -> DeletionRecord: ...

    @abstractmethod
    async def finish_deletion(self, account_id: str, user_id: str | None, task_id: str) -> bool: ...

    @abstractmethod
    async def get_deletion(
        self, account_id: str, user_id: str | None = None
    ) -> DeletionRecord | None: ...

    @abstractmethod
    async def iter_deletions(
        self,
    ) -> list[tuple[str, str | None, DeletionRecord]]: ...

    # Authentication
    async def get_trusted_auth_snapshot(self, account_id: str, user_id: str) -> TrustedAuthSnapshot:
        """Read gateway authorization live; providers may combine these reads."""
        user = await self.get_user(account_id, user_id)
        groups = await self.get_user_group_ids(account_id, user_id)
        deletion = await self.get_deletion(account_id, user_id)
        return TrustedAuthSnapshot(
            account_id=account_id,
            user_id=user_id,
            user=user,
            group_ids=tuple(groups),
            deletion=deletion,
        )

    async def get_auth_snapshot(
        self,
        api_key: str,
        *,
        account_id_hint: str | None = None,
        user_id_hint: str | None = None,
    ) -> AuthSnapshot | None:
        """Resolve authentication; providers may aggregate these reads into one query."""
        binding = await self.verify_api_key(
            api_key, account_id_hint=account_id_hint, user_id_hint=user_id_hint
        )
        if binding is None:
            return None
        account_id, user_id = binding
        user = await self.get_user(account_id, user_id)
        if user is None or await self.get_deletion(account_id, user_id) is not None:
            return None
        return AuthSnapshot(
            account_id=account_id,
            user_id=user_id,
            role=user["role"],
            group_ids=tuple(await self.get_user_group_ids(account_id, user_id)),
        )

    @abstractmethod
    async def verify_api_key(
        self,
        api_key: str,
        *,
        account_id_hint: str | None = None,
        user_id_hint: str | None = None,
    ) -> tuple[str, str] | None: ...

    # Credentials
    @abstractmethod
    async def replace_active_user_api_key(
        self,
        account_id: str,
        user_id: str,
        api_key: str,
        *,
        expected_api_key: str | None = None,
    ) -> None:
        """Replace the key, atomically checking the active key when supplied.

        A revoked or superseded expected key must raise UnauthenticatedError.
        """
        ...

    @abstractmethod
    async def revoke_active_api_keys(self, account_id: str, user_id: str | None = None) -> None: ...

    @abstractmethod
    async def get_user_key_fingerprint(self, account_id: str, user_id: str) -> str | None: ...
