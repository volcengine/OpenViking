# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Portable live context bindings attached to their backed-up node files."""

from __future__ import annotations

import json
import re
from dataclasses import fields
from typing import Any

from openviking.core.identifiers import validate_user_id
from openviking.storage.live_context_mount_store import LiveContextMountRecord
from openviking_cli.exceptions import InvalidArgumentError


def validate_mount_record(value: Any, node_uri: str) -> LiveContextMountRecord:
    """Validate a binding before restore performs any filesystem mutation."""
    names = {field.name for field in fields(LiveContextMountRecord)}
    if not isinstance(value, dict) or set(value) != names:
        raise InvalidArgumentError("Invalid ovpack live context mount fields")
    if any(not isinstance(value[name], str) for name in names - {"user_id"}):
        raise InvalidArgumentError("Invalid ovpack live context mount field type")
    user_id = value["user_id"]
    if user_id is not None and (not isinstance(user_id, str) or validate_user_id(user_id)):
        raise InvalidArgumentError("Invalid ovpack live context mount user_id")
    if value["node_uri"] != node_uri or not node_uri.endswith(".md"):
        raise InvalidArgumentError("ovpack live context mount does not match its node file")
    tool = re.fullmatch(
        r"viking://(agent|user/[^/]+)/tools/([A-Za-z0-9_-]{1,64})/"
        r"([A-Za-z0-9_.-]{1,128})\.json",
        value["tool_uri"],
    )
    if (
        tool is None
        or tool[2] != value["mcp_name"]
        or tool[3] != value["tool_name"]
        or (tool[1].startswith("user/") and tool[1] != f"user/{user_id}")
    ):
        raise InvalidArgumentError("Invalid ovpack live context tool binding")
    try:
        arguments = json.loads(value["args_json"])
        data = json.loads(value["data"])
    except (ValueError, TypeError) as exc:
        raise InvalidArgumentError("Invalid ovpack live context mount JSON") from exc
    if not isinstance(arguments, dict) or not isinstance(data, dict):
        raise InvalidArgumentError("Invalid ovpack live context mount JSON object")
    # The mount store contains display and execution settings, not MCP credentials
    # or a snapshot of the remote tool's output.
    if (
        set(data) != {"title", "description", "timeout_seconds"}
        or not isinstance(data["title"], str)
        or not data["title"].strip()
        or (data["description"] is not None and not isinstance(data["description"], str))
        or type(data["timeout_seconds"]) is not int
        or data["timeout_seconds"] <= 0
    ):
        raise InvalidArgumentError("Invalid ovpack live context mount settings")
    return LiveContextMountRecord(**value)
