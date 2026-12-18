# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Portable account registry snapshots, without authentication credentials."""

from __future__ import annotations

import asyncio
import json
import os
import tempfile
from pathlib import Path
from typing import Any, Awaitable, Callable

from openviking.core.identifiers import (
    validate_account_id,
    validate_identifier_length,
    validate_identifier_part,
)
from openviking.server.account_stores.models import (
    ACCOUNT_WRITE_BATCH_SIZE,
    AccountUserState,
    FrozenFileChange,
    GroupCreate,
    UserCreate,
    UserRoleChange,
    validate_frozen_files,
)
from openviking.server.identity import ACCOUNT_USER_CREATION_ROLES, RequestContext, Role
from openviking_cli.exceptions import (
    FailedPreconditionError,
    InvalidArgumentError,
    PermissionDeniedError,
)

ACCOUNT_SNAPSHOT_KIND = "openviking.account"


def write_account_snapshot(to: str, snapshot: dict[str, Any]) -> str:
    """Write JSONL atomically; never publish a partial snapshot."""
    validate_account_snapshot(snapshot)
    path = Path(to)
    if path.is_dir():
        path /= "openviking-account.jsonl"
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, temporary = tempfile.mkstemp(prefix=f".{path.name}-", dir=path.parent)
    try:
        with os.fdopen(fd, "wb") as stream:

            def emit(record):
                line = (
                    json.dumps(record, ensure_ascii=False, separators=(",", ":")) + "\n"
                ).encode("utf-8")
                stream.write(line)

            emit(
                {
                    "kind": ACCOUNT_SNAPSHOT_KIND,
                    "version": snapshot["version"],
                    "account_id": snapshot["account_id"],
                }
            )
            for user in snapshot["users"]:
                emit({"type": "user", **user})
            for group in snapshot["groups"]:
                emit({"type": "group", "group_id": group["group_id"]})
                for user_id in group["members"]:
                    emit({"type": "membership", "group_id": group["group_id"], "user_id": user_id})
        os.replace(temporary, path)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)
    return str(path)


def read_account_snapshot(file_path: str) -> dict[str, Any]:
    """Read JSONL records and validate all references before registry writes."""
    users, groups = [], {}
    snapshot = None
    with open(file_path, "rb") as stream:
        for line in stream:
            try:
                record = json.loads(line)
            except (ValueError, UnicodeError) as exc:
                raise InvalidArgumentError("Invalid account snapshot JSONL record") from exc
            if not isinstance(record, dict):
                raise InvalidArgumentError("Account snapshot records must be objects")
            if snapshot is None:
                if (
                    set(record) != {"kind", "version", "account_id"}
                    or record["kind"] != ACCOUNT_SNAPSHOT_KIND
                ):
                    raise InvalidArgumentError("Invalid account snapshot header")
                snapshot = {
                    "version": record["version"],
                    "account_id": record["account_id"],
                    "users": users,
                    "groups": [],
                }
                continue
            record_type = record.get("type")
            if record_type == "user" and set(record) == {"type", "user_id", "role", "frozen_files"}:
                users.append({key: value for key, value in record.items() if key != "type"})
            elif record_type == "group" and set(record) == {"type", "group_id"}:
                group_id = _identifier(record["group_id"], "group_id")
                if group_id in groups:
                    raise InvalidArgumentError("Duplicate account snapshot group")
                groups[group_id] = []
            elif record_type == "membership" and set(record) == {"type", "group_id", "user_id"}:
                group_id = _identifier(record["group_id"], "group_id")
                if group_id not in groups:
                    raise InvalidArgumentError("Account snapshot membership precedes its group")
                groups[group_id].append(record["user_id"])
            else:
                raise InvalidArgumentError("Invalid account snapshot record fields")
    if snapshot is None:
        raise InvalidArgumentError("Empty account snapshot")
    snapshot["groups"] = [{"group_id": key, "members": value} for key, value in groups.items()]
    return validate_account_snapshot(snapshot)


def _identifier(value: object, name: str) -> str:
    error = validate_identifier_part(value, name)
    if error:
        raise InvalidArgumentError(error)
    if error := validate_identifier_length(value, name):
        raise InvalidArgumentError(error)
    return value


def validate_account_snapshot(value: object) -> dict[str, Any]:
    """Validate the complete snapshot before any registry or filesystem write."""
    if not isinstance(value, dict) or set(value) != {"version", "account_id", "users", "groups"}:
        raise InvalidArgumentError("Invalid OVPack account snapshot fields")
    if type(value["version"]) is not int or value["version"] != 1:
        raise InvalidArgumentError("Unsupported OVPack account snapshot version")
    account_id = _identifier(value["account_id"], "account_id")
    if error := validate_account_id(account_id):
        raise InvalidArgumentError(error)
    users, groups = value["users"], value["groups"]
    if not isinstance(users, list) or not isinstance(groups, list):
        raise InvalidArgumentError("OVPack account users and groups must be lists")
    user_ids = set()
    for user in users:
        if not isinstance(user, dict) or set(user) != {"user_id", "role", "frozen_files"}:
            raise InvalidArgumentError("Invalid OVPack account user fields")
        user_id = _identifier(user["user_id"], "user_id")
        if user_id in user_ids:
            raise InvalidArgumentError("Duplicate OVPack account user")
        user_ids.add(user_id)
        if not isinstance(user["role"], str) or user["role"] not in ACCOUNT_USER_CREATION_ROLES:
            raise InvalidArgumentError("OVPack account role must be user, admin, or global")
        validate_frozen_files(user["frozen_files"], user_id)
    group_ids = set()
    for group in groups:
        if not isinstance(group, dict) or set(group) != {"group_id", "members"}:
            raise InvalidArgumentError("Invalid OVPack account group fields")
        group_id = _identifier(group["group_id"], "group_id")
        if group_id in group_ids:
            raise InvalidArgumentError("Duplicate OVPack account group")
        group_ids.add(group_id)
        members = group["members"]
        if not isinstance(members, list):
            raise InvalidArgumentError("OVPack group members must be a list")
        seen = set()
        for member in members:
            member = _identifier(member, "user_id")
            if member not in user_ids or member in seen:
                raise InvalidArgumentError("Invalid or duplicate OVPack group member")
            seen.add(member)
    return value


async def capture_account_snapshot(manager, ctx: RequestContext) -> dict[str, Any]:
    """Read complete fresh maintenance metadata without credentials or point reads."""
    state = await manager.export_account_state(ctx.account_id)
    if state is None or state["status"] != "active":
        raise FailedPreconditionError("Backup requires an active registered account")
    users = []
    for user_id, user in state["users"].items():
        if user["deleting"]:
            raise FailedPreconditionError("Cannot back up a user pending deletion")
        users.append(
            {
                "user_id": user_id,
                "role": user["role"],
                "frozen_files": list(user["frozen_files"]),
            }
        )
    groups = []
    for group_id, members in state["groups"].items():
        members = sorted(members)
        groups.append({"group_id": group_id, "members": members})
    return validate_account_snapshot(
        {
            "version": 1,
            "account_id": ctx.account_id,
            "users": sorted(users, key=lambda user: user["user_id"]),
            "groups": sorted(groups, key=lambda group: group["group_id"]),
        }
    )


class AccountRestore:
    """Preflight and replay registry changes through the configured account provider.

    Target-only users/groups and existing credentials survive. Groups present in
    the snapshot regain exactly their saved membership. New users have no API key.
    Frozen settings are restored after identities and memberships.
    """

    def __init__(
        self,
        manager,
        ctx: RequestContext,
        snapshot: dict[str, Any],
        *,
        before_write: Callable[[], Awaitable[None]] | None = None,
    ):
        self.manager = manager
        self.ctx = ctx
        self.snapshot = validate_account_snapshot(snapshot)
        self._before_write = before_write

    async def restore(self) -> None:
        """Replay serially; retries recompute changes from authoritative state."""
        users = await self.restore_identities()
        await self.restore_frozen_files(users)

    async def preflight(self):
        manager, ctx = self.manager, self.ctx
        if ctx.role not in {Role.ADMIN, Role.ROOT}:
            raise PermissionDeniedError("Account restore requires ROOT or ADMIN")
        if self.snapshot["account_id"] != ctx.account_id:
            raise InvalidArgumentError("Account restore requires the same account_id")
        manager.require_writable()
        state = await manager.export_account_state(ctx.account_id)
        if state is None or state["status"] != "active":
            raise FailedPreconditionError("Restore requires an active registered target account")
        current_users = state["users"]
        roles = {}
        for user in self.snapshot["users"]:
            user_id, role = user["user_id"], user["role"]
            current = current_users.get(user_id)
            if current is None and len(user_id) > 64:
                raise InvalidArgumentError("user_id must not exceed 64 characters.")
            if current and current["deleting"]:
                raise FailedPreconditionError("Cannot restore a user pending deletion")
            current_role = current["role"] if current else None
            roles[user_id] = current_role or role
            if (
                current_role is not None
                and current_role != role
                and (current_role == Role.GLOBAL or role == Role.GLOBAL)
            ):
                raise FailedPreconditionError(
                    "GLOBAL identities cannot change roles; delete and recreate first"
                )
            current_frozen = set(current["frozen_files"]) if current else set()
            if (
                ctx.role != Role.ROOT
                and role == Role.GLOBAL
                and (current is None or current_frozen != set(user["frozen_files"]))
            ):
                raise PermissionDeniedError("Only ROOT can restore GLOBAL identities")
            # Gateway authority can be ADMIN even if the stored user is not.
            if (
                ctx.role != Role.ROOT
                and user_id == ctx.user.user_id
                and current_role == Role.ADMIN
                and role != Role.ADMIN
            ):
                raise FailedPreconditionError("Restore cannot demote the executing administrator")
        active_admins = {
            user_id
            for user_id, state in current_users.items()
            if not state["deleting"] and state["role"] == Role.ADMIN
        }
        if active_admins:
            final_roles = {user["user_id"]: user["role"] for user in self.snapshot["users"]}
            if active_admins <= final_roles.keys() and Role.ADMIN not in final_roles.values():
                raise FailedPreconditionError("Cannot demote the last active account admin")
        current_groups = state["groups"]
        for group in self.snapshot["groups"]:
            current = set(current_groups.get(group["group_id"], []))
            for member in current.symmetric_difference(group["members"]):
                role = roles.get(member)
                if role is None:
                    user = current_users.get(member)
                    role = user["role"] if user else None
                if ctx.role != Role.ROOT and role == Role.GLOBAL:
                    raise PermissionDeniedError("Only ROOT can restore GLOBAL group memberships")
        return current_users, current_groups

    async def restore_identities(self) -> dict[str, AccountUserState]:
        # Read authoritative target state once, immediately before registry mutation.
        current_users, current_groups = await self.preflight()

        creations, promotions, demotions = [], [], []
        for user in self.snapshot["users"]:
            current = current_users.get(user["user_id"])
            if current is None:
                creations.append(UserCreate(user["user_id"], user["role"]))
            elif current["role"] != user["role"]:
                change = UserRoleChange(user["user_id"], user["role"])
                (promotions if user["role"] == Role.ADMIN else demotions).append(change)

        # Finish every creation and promotion before demoting any administrator.
        account_id = self.ctx.account_id
        await self._write_batches(
            lambda batch: self.manager._create_user_identities(account_id, batch), creations
        )
        for changes in (promotions, demotions):
            await self._write_batches(
                lambda batch: self.manager.set_roles(account_id, batch), changes
            )
        await self._write_batches(
            lambda batch: self.manager.create_groups(account_id, batch),
            [
                GroupCreate(group["group_id"])
                for group in self.snapshot["groups"]
                if group["group_id"] not in current_groups
            ],
        )
        for group in self.snapshot["groups"]:
            group_id = group["group_id"]
            current = set(current_groups.get(group_id, []))
            wanted = set(group["members"])
            await self._write_batches(
                lambda batch, group_id=group_id: self.manager.remove_group_members(
                    account_id, group_id, batch
                ),
                sorted(current - wanted),
            )
            await self._write_batches(
                lambda batch, group_id=group_id: self.manager.add_group_members(
                    account_id, group_id, batch
                ),
                sorted(wanted - current),
            )
        return current_users

    async def _before_mutation(self) -> None:
        if self._before_write is not None:
            callback, self._before_write = self._before_write, None
            await callback()

    async def _write_batches(self, write, records) -> None:
        """Commit at most 100 records; pause outside transactions only between batches."""
        for offset in range(0, len(records), ACCOUNT_WRITE_BATCH_SIZE):
            await self._before_mutation()
            await write(records[offset : offset + ACCOUNT_WRITE_BATCH_SIZE])
            if offset + ACCOUNT_WRITE_BATCH_SIZE < len(records):
                await asyncio.sleep(0.1)

    async def restore_frozen_files(self, current_users: dict[str, AccountUserState]) -> None:
        """Remove obsolete restrictions before restoring missing paths in atomic batches."""
        from openviking.server.account_stores.models import _FrozenFilePolicy

        removals, additions = [], []
        for user in self.snapshot["users"]:
            user_id = user["user_id"]
            current_user = current_users.get(user_id)
            current = set(current_user["frozen_files"]) if current_user else set()
            wanted = set(user["frozen_files"])
            for frozen, paths in ((False, current - wanted), (True, wanted - current)):
                for uri in sorted(paths):
                    (additions if frozen else removals).append(
                        FrozenFileChange(
                            user_id,
                            uri[len(f"viking://user/{user_id}/") :],
                            frozen,
                        )
                    )
        for changes in (removals, additions):
            await self._write_batches(
                lambda batch: self.manager.set_frozen_files(
                    self.ctx.account_id, batch, _policy=_FrozenFilePolicy.RESTORE
                ),
                changes,
            )
