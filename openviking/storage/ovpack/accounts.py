# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Portable account registry snapshots, without authentication credentials."""

from __future__ import annotations

from typing import Any

from openviking.core.identifiers import (
    validate_account_id,
    validate_identifier_length,
    validate_identifier_part,
)
from openviking.server.account_stores.models import validate_frozen_files
from openviking.server.identity import ACCOUNT_USER_CREATION_ROLES, RequestContext, Role
from openviking_cli.exceptions import (
    FailedPreconditionError,
    InvalidArgumentError,
    PermissionDeniedError,
)

MAX_ACCOUNT_IDENTITIES = 100_000
MAX_ACCOUNT_MEMBERSHIPS = 1_000_000
PAGE_SIZE = 1000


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
    if (
        not isinstance(users, list)
        or not isinstance(groups, list)
        or len(users) + len(groups) > MAX_ACCOUNT_IDENTITIES
    ):
        raise InvalidArgumentError("OVPack account snapshot exceeds the identity limit")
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
    membership_count = 0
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
        membership_count += len(members)
        if membership_count > MAX_ACCOUNT_MEMBERSHIPS:
            raise InvalidArgumentError("OVPack account snapshot exceeds the membership limit")
        seen = set()
        for member in members:
            member = _identifier(member, "user_id")
            if member not in user_ids or member in seen:
                raise InvalidArgumentError("Invalid or duplicate OVPack group member")
            seen.add(member)
    return value


async def capture_account_snapshot(manager, ctx: RequestContext) -> dict[str, Any]:
    """Read fresh, bounded registry pages; never serialize API keys or key hashes."""
    account = await manager.get_account(ctx.account_id)
    if account is None or account["status"] != "active":
        raise FailedPreconditionError("Backup requires an active registered account")
    users = []
    expected_total = None
    page = 1
    while True:
        result = await manager.list_users_page(
            ctx.account_id, limit=PAGE_SIZE, page=page, fresh=True, expose_key=False
        )
        if expected_total is None:
            expected_total = result["total"]
            if expected_total > MAX_ACCOUNT_IDENTITIES:
                raise InvalidArgumentError("OVPack account snapshot exceeds the identity limit")
        if result["total"] != expected_total:
            raise FailedPreconditionError("Account registry changed during backup; retry")
        for user in result["users"]:
            if await manager.get_deletion(ctx.account_id, user["user_id"]) is not None:
                raise FailedPreconditionError("Cannot back up a user pending deletion")
            users.append(
                {
                    "user_id": user["user_id"],
                    "role": user["role"],
                    "frozen_files": list(
                        await manager.get_frozen_files(ctx.account_id, user["user_id"])
                    ),
                }
            )
        if len(users) > MAX_ACCOUNT_IDENTITIES:
            raise InvalidArgumentError("OVPack account snapshot exceeds the identity limit")
        if len(users) >= expected_total:
            break
        if not result["users"]:
            raise FailedPreconditionError("Account registry changed during backup; retry")
        page += 1
    if len(users) != expected_total:
        raise FailedPreconditionError("Account registry changed during backup; retry")
    groups = []
    membership_count = 0
    for group_id, members in (await manager.get_group_memberships(ctx.account_id)).items():
        members = sorted(members)
        membership_count += len(members)
        if (
            len(users) + len(groups) + 1 > MAX_ACCOUNT_IDENTITIES
            or membership_count > MAX_ACCOUNT_MEMBERSHIPS
        ):
            raise InvalidArgumentError("OVPack account snapshot exceeds registry limits")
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
    Frozen settings are restored only after content writes finish.
    """

    def __init__(self, manager, ctx: RequestContext, snapshot: dict[str, Any]):
        self.manager = manager
        self.ctx = ctx
        self.snapshot = validate_account_snapshot(snapshot)

    async def preflight(self) -> None:
        manager, ctx = self.manager, self.ctx
        if ctx.role not in {Role.ADMIN, Role.ROOT}:
            raise PermissionDeniedError("Account restore requires ROOT or ADMIN")
        manager.require_writable()
        account = await manager.get_account(ctx.account_id)
        if account is None or account["status"] != "active":
            raise FailedPreconditionError("Restore requires an active registered target account")
        roles = {}
        for user in self.snapshot["users"]:
            user_id, role = user["user_id"], user["role"]
            if await manager.get_deletion(ctx.account_id, user_id) is not None:
                raise FailedPreconditionError("Cannot restore a user pending deletion")
            current = await manager.get_user_membership(ctx.account_id, user_id)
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
            current_frozen = (
                set(await manager.get_frozen_files(ctx.account_id, user_id)) if current else set()
            )
            if role != Role.USER and set(user["frozen_files"]) - current_frozen:
                raise FailedPreconditionError("New frozen file restrictions require a USER target")
            if (
                ctx.role != Role.ROOT
                and role == Role.GLOBAL
                and (current is None or current_frozen != set(user["frozen_files"]))
            ):
                raise PermissionDeniedError("Only ROOT can restore GLOBAL identities")
            if ctx.role != Role.ROOT and user_id == ctx.user.user_id and role != Role.ADMIN:
                raise FailedPreconditionError("Restore cannot demote the executing administrator")
        current_groups = await manager.get_group_memberships(ctx.account_id)
        for group in self.snapshot["groups"]:
            current = set(current_groups.get(group["group_id"], []))
            for member in current.symmetric_difference(group["members"]):
                role = roles.get(member)
                if role is None:
                    user = await manager.get_user_membership(ctx.account_id, member)
                    role = user["role"] if user else None
                if ctx.role != Role.ROOT and role == Role.GLOBAL:
                    raise PermissionDeniedError("Only ROOT can restore GLOBAL group memberships")

    async def restore_identities(self) -> None:
        # Recheck on replay: async jobs must use live privileges and registry state.
        await self.preflight()
        manager, account_id = self.manager, self.ctx.account_id
        for user in self.snapshot["users"]:
            current = await manager.get_user_membership(account_id, user["user_id"])
            if current is None:
                await manager.restore_user_without_key(account_id, user["user_id"], user["role"])
            elif current["role"] != user["role"]:
                await manager.set_role(account_id, user["user_id"], user["role"])
        current_groups = await manager.get_group_memberships(account_id)
        for group in self.snapshot["groups"]:
            group_id = group["group_id"]
            if group_id not in current_groups:
                await manager.create_group(account_id, group_id)
            current = set(current_groups.get(group_id, []))
            wanted = set(group["members"])
            if removed := sorted(current - wanted):
                await manager.remove_group_members(account_id, group_id, removed)
            if added := sorted(wanted - current):
                await manager.add_group_members(account_id, group_id, added)

    async def restore_frozen_files(self) -> None:
        manager, account_id = self.manager, self.ctx.account_id
        for user in self.snapshot["users"]:
            user_id = user["user_id"]
            current = set(await manager.get_frozen_files(account_id, user_id))
            wanted = set(user["frozen_files"])
            for frozen, paths in ((False, current - wanted), (True, wanted - current)):
                for uri in sorted(paths):
                    path = uri[len(f"viking://user/{user_id}/") :]
                    await manager.set_frozen_file(account_id, user_id, path, frozen)
