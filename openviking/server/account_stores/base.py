# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Asynchronous account and API key persistence contract."""

from abc import ABC, abstractmethod
from collections.abc import Sequence

from typing_extensions import deprecated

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
)


class AccountStore(ABC):
    """Nominal contract implemented by every complete account store provider."""

    @property
    def read_only(self) -> bool:
        """Whether management writes must be rejected before acquiring locks."""
        return False

    @abstractmethod
    async def create_users(self, account_id: str, users: list[UserCreate]) -> None:
        """Create at most 100 identities atomically, without credentials."""

    @abstractmethod
    async def set_roles(self, account_id: str, changes: list[UserRoleChange]) -> None:
        """Update at most 100 roles atomically, protecting the last active admin."""

    @abstractmethod
    async def create_groups(self, account_id: str, groups: list[GroupCreate]) -> None:
        """Create at most 100 empty groups atomically."""

    @abstractmethod
    async def load(self) -> None: ...

    @abstractmethod
    async def close(self) -> None: ...

    # Account
    @abstractmethod
    async def get_account(self, account_id: str) -> AccountSummary | None: ...

    @abstractmethod
    async def export_account_state(self, account_id: str) -> AccountStateExport | None:
        """Read credential-free state; missing returns None, deleting skips scans."""
        ...

    async def get_frozen_files(self, account_id: str, user_id: str) -> tuple[str, ...]:
        """Read one user's write restrictions."""
        return ()

    async def list_frozen_files(self, account_id: str) -> dict[str, tuple[str, ...]]:
        """Return all registered user snapshots, including empty lists, for account-wide checks."""
        return {}

    async def set_frozen_file(
        self,
        account_id: str,
        user_id: str,
        path: str,
        frozen: bool,
    ) -> tuple[str, ...]:
        """Atomically change one path; providers without this capability reject it."""
        from openviking_cli.exceptions import FailedPreconditionError

        raise FailedPreconditionError("Account store does not support frozen files")

    async def set_frozen_files(
        self,
        account_id: str,
        changes: list[FrozenFileChange],
        *,
        _policy: _FrozenFilePolicy = _FrozenFilePolicy.USER_ONLY,
    ) -> None:
        """Apply at most 100 frozen-file changes atomically."""
        from openviking.server.account_stores.models import validate_frozen_file_changes
        from openviking_cli.exceptions import FailedPreconditionError

        validate_frozen_file_changes(changes)
        if changes:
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

    async def get_user_memberships(
        self, account_id: str, user_ids: Sequence[str]
    ) -> dict[str, UserSummary]:
        """Point-read one or more users for admin membership probes.

        Mirrors ``get_account``: stores whose in-memory state can lag a peer
        process (FileStore with the watcher off) override this to refresh from
        the persisted registry once per batch. Query-per-call stores (SQL)
        override this with a single chunked ``IN`` query. Stores backed by
        single-user RPCs inherit this default delegation.
        """
        result: dict[str, UserSummary] = {}
        for user_id in dict.fromkeys(user_ids):
            user = await self.get_user(account_id, user_id)
            if user is not None:
                result[user_id] = user
        return result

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
