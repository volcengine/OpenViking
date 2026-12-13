# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Data structures returned by account storage operations."""

from dataclasses import dataclass
from enum import Enum
from typing import Literal, TypedDict

from typing_extensions import NotRequired

from openviking.core.global_policy import GlobalPolicyError, validate_global_policy_path
from openviking.core.identifiers import (
    validate_identifier_length,
    validate_identifier_part,
    validate_user_id,
)
from openviking.storage.internal_names import is_storage_internal_name
from openviking_cli.exceptions import InvalidArgumentError


class _FrozenFilePolicy(Enum):
    """Internal policy; restore callers preflight account and authority."""

    USER_ONLY = "user_only"
    RESTORE = "restore"


MAX_FROZEN_FILES = 10
ACCOUNT_WRITE_BATCH_SIZE = 100


@dataclass(frozen=True)
class FrozenFileChange:
    user_id: str
    path: str
    frozen: bool


def validate_frozen_file_changes(changes: list[FrozenFileChange]) -> None:
    """Reject invalid batches before acquiring storage guards or invalidating caches."""
    if not isinstance(changes, list) or len(changes) > ACCOUNT_WRITE_BATCH_SIZE:
        raise InvalidArgumentError("Account write batches must contain at most 100 records")
    seen = set()
    for change in changes:
        if type(change) is not FrozenFileChange or type(change.frozen) is not bool:
            raise InvalidArgumentError("Invalid frozen file change")
        if not isinstance(change.user_id, str) or not isinstance(change.path, str):
            raise InvalidArgumentError("Frozen file user IDs and paths must be strings")
        uri = frozen_file_uri(change.user_id, change.path)
        if uri in seen:
            raise InvalidArgumentError("Duplicate path in frozen file batch")
        seen.add(uri)


@dataclass(frozen=True)
class UserCreate:
    """A new credential-free account identity."""

    user_id: str
    role: str


@dataclass(frozen=True)
class UserRoleChange:
    user_id: str
    role: str


@dataclass(frozen=True)
class GroupCreate:
    group_id: str


def validate_write_batch(
    records: list, record_type: type, *, user_id_max_length: int | None = None
) -> None:
    """Validate the whole typed batch before any persistence or cache changes."""
    from openviking.server.api_keys.models import (
        validate_account_user_creation_role,
        validate_account_user_role,
    )

    if not isinstance(records, list) or len(records) > ACCOUNT_WRITE_BATCH_SIZE:
        raise InvalidArgumentError("Account write batches must contain at most 100 records")
    identifiers = set()
    for record in records:
        if type(record) is not record_type:
            raise InvalidArgumentError("Invalid account write batch record")
        identifier = record.group_id if record_type is GroupCreate else record.user_id
        if not isinstance(identifier, str):
            raise InvalidArgumentError("Account identifiers must be strings")
        validator = (
            (lambda value: validate_identifier_part(value, "group_id"))
            if record_type is GroupCreate
            else validate_user_id
        )
        if error := validator(identifier):
            raise InvalidArgumentError(error)
        if record_type is UserCreate and len(identifier) > 64:
            raise InvalidArgumentError("user_id must not exceed 64 characters.")
        if record_type is UserRoleChange and user_id_max_length is not None:
            if len(identifier) > user_id_max_length:
                raise InvalidArgumentError(
                    f"user_id must not exceed {user_id_max_length} characters."
                )
        if record_type is GroupCreate:
            if error := validate_identifier_length(identifier, "group_id"):
                raise InvalidArgumentError(error)
        if identifier in identifiers:
            raise InvalidArgumentError("Duplicate identifier in account write batch")
        identifiers.add(identifier)
        try:
            if record_type is UserCreate:
                validate_account_user_creation_role(record.role)
            elif record_type is UserRoleChange:
                validate_account_user_role(record.role)
        except (ValueError, TypeError) as exc:
            raise InvalidArgumentError("Invalid account user role") from exc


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

    user_pk: NotRequired[int]

    account_id: str
    user_id: str
    role: str
    group_ids: tuple[str, ...]


class TrustedAuthSnapshot(TypedDict):
    """Current local authorization state for a gateway-asserted identity."""

    user_pk: NotRequired[int | None]

    account_id: str
    user_id: str
    user: UserSummary | None
    group_ids: tuple[str, ...]
    deletion: DeletionRecord | None
