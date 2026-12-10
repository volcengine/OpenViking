# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Data structures returned by account storage operations."""

from typing import Literal, TypedDict

from openviking.core.global_policy import GlobalPolicyError, validate_global_policy_path
from openviking.core.identifiers import (
    validate_identifier_length,
    validate_identifier_part,
    validate_user_id,
)
from openviking.storage.internal_names import is_storage_internal_name
from openviking_cli.exceptions import InvalidArgumentError

MAX_FROZEN_FILES = 10
ACCOUNT_RESTORE_BATCH_SIZE = 100
AccountRestoreOperation = Literal[
    "create_user",
    "set_role",
    "create_group",
    "add_member",
    "remove_member",
    "set_frozen_file",
    "restore_frozen_file",
]


class AccountRestoreRecord(TypedDict, total=False):
    """One credential-free identity or membership mutation."""

    user_id: str
    role: str
    group_id: str
    path: str
    frozen: bool


def validate_restore_batch(
    operation: AccountRestoreOperation, records: list[AccountRestoreRecord]
) -> None:
    fields = {
        "create_user": {"user_id", "role"},
        "set_role": {"user_id", "role"},
        "create_group": {"group_id"},
        "add_member": {"group_id", "user_id"},
        "remove_member": {"group_id", "user_id"},
        "set_frozen_file": {"user_id", "path", "frozen"},
        "restore_frozen_file": {"user_id", "path", "frozen"},
    }
    if operation not in fields:
        raise InvalidArgumentError("Unknown account restore operation")
    if not isinstance(records, list) or len(records) > ACCOUNT_RESTORE_BATCH_SIZE:
        raise InvalidArgumentError("Account restore batches must contain at most 100 records")
    if any(
        not isinstance(record, dict)
        or set(record) != fields[operation]
        or any(
            type(value) is not bool if key == "frozen" else not isinstance(value, str)
            for key, value in record.items()
        )
        for record in records
    ):
        raise InvalidArgumentError("Invalid account restore batch record")
    for record in records:
        if "group_id" in record:
            group_id = record["group_id"]
            if error := validate_identifier_part(group_id, "group_id"):
                raise InvalidArgumentError(error)
            if error := validate_identifier_length(group_id, "group_id"):
                raise InvalidArgumentError(error)


def frozen_file_uri(user_id: str, path: str) -> str:
    """Validate one literal user-relative file path without inspecting user data."""
    if error := validate_user_id(user_id):
        raise InvalidArgumentError(error)
    try:
        validate_global_policy_path(path)
        if any(len(part.encode("utf-8")) > 255 for part in path.split("/")):
            raise InvalidArgumentError("Frozen file path components must not exceed 255 bytes")
        if any(is_storage_internal_name(part.casefold()) for part in path.split("/")):
            raise InvalidArgumentError("Frozen files cannot target storage-internal paths")
    except GlobalPolicyError as exc:
        raise InvalidArgumentError(str(exc)) from exc
    return f"viking://user/{user_id}/{path}"


def validate_frozen_files(value: object, user_id: str) -> tuple[str, ...]:
    """Reject corrupt authorization metadata instead of treating it as empty."""
    if not isinstance(value, (list, tuple)) or len(value) > MAX_FROZEN_FILES:
        raise InvalidArgumentError(f"Each user may freeze at most {MAX_FROZEN_FILES} files")
    for uri in value:
        if not isinstance(uri, str) or not uri.startswith("viking://user/"):
            raise InvalidArgumentError("Frozen files require canonical user file URIs")
        owner_id, separator, path = uri[len("viking://user/") :].partition("/")
        if owner_id != user_id or not separator or frozen_file_uri(user_id, path) != uri:
            raise InvalidArgumentError("Frozen files must belong to the target user")
    return tuple(sorted(set(value)))


def update_frozen_files(value: object, user_id: str, uri: str, frozen: bool) -> tuple[str, ...]:
    """Apply an idempotent change to a persisted snapshot under its storage guard."""
    paths = set(validate_frozen_files(value, user_id))
    if frozen:
        paths.add(uri)
    else:
        paths.discard(uri)
    return validate_frozen_files(tuple(paths), user_id)


class DeletionRecord(TypedDict, total=False):
    task_id: str
    owner_account_id: str
    owner_user_id: str


class AccountSummary(TypedDict, total=False):
    account_id: str
    created_at: str
    user_count: int
    status: str
    task_id: str


class UserSummary(TypedDict, total=False):
    user_id: str
    role: str
    api_key: str
    key_prefix: str


class AccountUserState(TypedDict):
    """Credential-free maintenance state, including users pending deletion."""

    role: str
    frozen_files: tuple[str, ...]
    deleting: bool


class AccountStateExport(TypedDict):
    """Credential-free account state from authoritative storage."""

    status: Literal["active", "deleting"]
    users: dict[str, AccountUserState]
    groups: dict[str, list[str]]


class UsersPage(TypedDict):
    users: list[UserSummary]
    total: int
    account_total: int
    manager_count: int
    key_count: int


class GroupSummary(TypedDict):
    group_id: str
    member_count: int


class AuthSnapshot(TypedDict):
    """Verified account identity and authorization state from one storage read."""

    account_id: str
    user_id: str
    role: str
    group_ids: tuple[str, ...]


class TrustedAuthSnapshot(TypedDict):
    """Current local authorization state for a gateway-asserted identity."""

    account_id: str
    user_id: str
    user: UserSummary | None
    group_ids: tuple[str, ...]
    deletion: DeletionRecord | None
