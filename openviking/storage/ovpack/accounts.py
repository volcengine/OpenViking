# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Portable account registry snapshots, without authentication credentials."""

from __future__ import annotations

import json
import os
import tempfile
from pathlib import Path
from typing import Any

from openviking.core.identifiers import (
    validate_account_id,
    validate_identifier_length,
    validate_identifier_part,
)
from openviking.server.account_stores.models import (
    validate_frozen_files,
)
from openviking.server.identity import ACCOUNT_USER_CREATION_ROLES, RequestContext
from openviking_cli.exceptions import (
    FailedPreconditionError,
    InvalidArgumentError,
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
