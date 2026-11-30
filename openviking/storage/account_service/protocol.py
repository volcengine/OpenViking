# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Explicit ciphertext-only AccountService v1 wire contract.

The service token selects the library. Mutations are atomic, including credential
index updates, deletion receipts, group changes and trusted provisioning. Auth
lookup returns one consistent snapshot of an active account/user and its groups.
"""

from typing import Annotated, Literal

from pydantic import Field

from openviking.storage.internal_http import Route, WireModel

PROTOCOL_VERSION = "1.0.0"
Count = Annotated[int, Field(ge=0)]
Digest = Annotated[str, Field(pattern=r"^[0-9a-f]{64}$")]
Identifier = Annotated[str, Field(min_length=1)]


class StoredCredential(WireModel):
    """Original SQL material and index, stored and returned without conversion."""

    lookup_digest: Digest
    material: Annotated[
        str,
        Field(
            pattern=r"^(aesgcm:v1:[A-Za-z0-9_-]+={0,2}|sha256:v1:[0-9a-f]{64})$",
            repr=False,
        ),
    ]
    prefix: Annotated[str, Field(max_length=8)] | None = None


class AccountRow(WireModel):
    account_id: Identifier
    created_at: str
    user_count: Count
    status: Literal["active", "deleting"]
    task_id: str | None = None


class UserRow(WireModel):
    user_id: Identifier
    role: Identifier
    credential: StoredCredential | None = None


class UsersResult(WireModel):
    users: list[UserRow]
    total: Count
    account_total: Count
    manager_count: Count
    key_count: Count


class GroupRow(WireModel):
    group_id: Identifier
    member_count: Count


class DeletionRow(WireModel):
    task_id: Identifier
    owner_account_id: Identifier
    owner_user_id: Identifier


class DeletionItem(WireModel):
    account_id: Identifier
    user_id: str | None
    deletion: DeletionRow


class BeginDeletionResult(WireModel):
    deletion: DeletionRow
    created: bool


class AuthResult(WireModel):
    account_id: Identifier
    user_id: Identifier
    role: Identifier
    group_ids: tuple[str, ...]
    credential: StoredCredential


class ProvisionResult(WireModel):
    created_accounts: Count
    created_users: Count


class EmptyRequest(WireModel):
    pass


class AccountRequest(WireModel):
    account_id: str


class UserRequest(AccountRequest):
    user_id: str


class CreateAccountRequest(AccountRequest):
    admin_user_id: str
    credential: StoredCredential | None = None


class CreateUserRequest(UserRequest):
    role: str
    credential: StoredCredential | None = None


class ListAccountsRequest(WireModel):
    name_filter: str | None = None
    limit: int | None = None
    page: int = 1
    query_filter: str | None = None


class ListUsersRequest(AccountRequest):
    limit: int | None = 100
    name_filter: str | None = None
    role_filter: str | None = None
    page: int = 1
    query_filter: str | None = None
    fresh: bool = False


class SetRoleRequest(UserRequest):
    role: str


class FrozenFileRequest(UserRequest):
    path: str
    frozen: bool


class GroupRequest(AccountRequest):
    group_id: str


class GroupMembersRequest(GroupRequest):
    user_ids: list[str]


class ProvisionRequest(WireModel):
    identities: dict[str, list[str]]


class DeletionRequest(AccountRequest):
    user_id: str | None = None


class BeginDeletionRequest(DeletionRequest):
    task_id: str
    owner_account_id: str
    owner_user_id: str


class ReplaceDeletionRequest(BeginDeletionRequest):
    expected_task_id: str


class FinishDeletionRequest(DeletionRequest):
    task_id: str


class AuthRequest(WireModel):
    lookup_digest: Digest
    account_id_hint: str | None = None
    user_id_hint: str | None = None


class ReplaceKeyRequest(UserRequest):
    credential: StoredCredential
    expected_lookup_digest: Digest | None = None


def _route(path: str, request: type[WireModel], response, *, mutating: bool = False) -> Route:
    # The Account adapter uses its SQL-compatible codec, not Task field encryption.
    return Route(f"/api/v1/inner/accounts/{path}", request, response, mutating)


OPERATIONS = {
    "ensure_default_account": _route("ensure-default", EmptyRequest, type(None), mutating=True),
    "get_account": _route("get", AccountRequest, AccountRow | None),
    "create_account": _route("create", CreateAccountRequest, type(None), mutating=True),
    "delete_account": _route("delete", AccountRequest, type(None), mutating=True),
    "list_accounts": _route("list", ListAccountsRequest, list[AccountRow]),
    "get_frozen_files": _route("frozen-files/get", AccountRequest, tuple[str, ...]),
    "set_frozen_file": _route(
        "frozen-files/set", FrozenFileRequest, tuple[str, ...], mutating=True
    ),
    "get_user": _route("users/get", UserRequest, UserRow | None),
    "create_user": _route("users/create", CreateUserRequest, type(None), mutating=True),
    "list_users_page": _route("users/list", ListUsersRequest, UsersResult),
    "set_role": _route("users/set-role", SetRoleRequest, type(None), mutating=True),
    "create_group": _route("groups/create", GroupRequest, GroupRow, mutating=True),
    "get_groups": _route("groups/list", AccountRequest, list[GroupRow]),
    "get_group_members": _route("groups/members/list", GroupRequest, list[str]),
    "get_user_group_ids": _route("users/groups", UserRequest, tuple[str, ...]),
    "add_group_members": _route("groups/members/add", GroupMembersRequest, bool, mutating=True),
    "remove_group_members": _route(
        "groups/members/remove", GroupMembersRequest, bool, mutating=True
    ),
    "delete_group": _route("groups/delete", GroupRequest, type(None), mutating=True),
    "ensure_trusted_identities": _route(
        "trusted/ensure", ProvisionRequest, ProvisionResult, mutating=True
    ),
    "begin_deletion": _route(
        "deletions/begin", BeginDeletionRequest, BeginDeletionResult, mutating=True
    ),
    "replace_deletion_task": _route(
        "deletions/replace", ReplaceDeletionRequest, DeletionRow, mutating=True
    ),
    "finish_deletion": _route("deletions/finish", FinishDeletionRequest, bool, mutating=True),
    "get_deletion": _route("deletions/get", DeletionRequest, DeletionRow | None),
    "iter_deletions": _route("deletions/list", EmptyRequest, list[DeletionItem]),
    "get_auth_snapshot": _route("auth/lookup", AuthRequest, AuthResult | None),
    "get_user_key_fingerprint": _route(
        "credentials/get-active", UserRequest, StoredCredential | None
    ),
    "replace_active_user_api_key": _route(
        "credentials/replace", ReplaceKeyRequest, type(None), mutating=True
    ),
    "revoke_active_api_keys": _route(
        "credentials/revoke", DeletionRequest, type(None), mutating=True
    ),
}
