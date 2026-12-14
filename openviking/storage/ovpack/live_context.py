# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Portable live context bindings attached to their backed-up node files."""

from __future__ import annotations

import asyncio
import json
import re
import shutil
import tempfile
from contextlib import asynccontextmanager
from dataclasses import asdict, dataclass, field, fields
from functools import partial
from pathlib import Path
from typing import Any, AsyncIterator

from openviking.core.identifiers import validate_user_id
from openviking.core.namespace import relative_uri_path
from openviking.resource.watch_storage import is_watch_task_control_uri
from openviking.service.task_tracker_concurrency import run_to_completion
from openviking.storage.live_context_mount_store import (
    LiveContextMountRecord,
    LiveContextMountStore,
)
from openviking.storage.ovpack.policy import (
    OVPACK_SCOPES,
    is_excluded_rel_path,
    validate_ovpack_user_rel_path,
)
from openviking_cli.exceptions import InvalidArgumentError, NotFoundError


@dataclass
class MountBackupSnapshot:
    records: dict[str, LiveContextMountRecord]
    files: dict[str, Path]
    sizes: dict[str, int] = field(default_factory=dict)

    async def entries(self, source: AsyncIterator[dict[str, Any]]) -> AsyncIterator[dict[str, Any]]:
        """Keep captured nodes even if they are unmounted after the account lock is released."""
        wanted = set()
        for uri in self.files:
            segments = relative_uri_path("viking://", uri).split("/")
            wanted.update("/".join(segments[:depth]) for depth in range(1, len(segments) + 1))
        seen = set()
        async for entry in source:
            uri = entry["uri"]
            if uri in self.files:
                entry = {**entry, "isDir": False, "size": self.sizes[uri]}
            if entry["rel_path"] in wanted:
                seen.add(entry["rel_path"])
            yield entry
        for uri in self.files:
            rel = relative_uri_path("viking://", uri)
            if rel in seen:
                continue
            segments = rel.split("/")
            for depth in range(1, len(segments)):
                parent = "/".join(segments[:depth])
                if parent not in seen:
                    seen.add(parent)
                    yield {
                        "rel_path": parent,
                        "uri": f"viking://{parent}",
                        "isDir": True,
                        "size": 0,
                    }
            seen.add(rel)
            yield {"rel_path": rel, "uri": uri, "isDir": False, "size": self.sizes[uri]}


@asynccontextmanager
async def capture_mount_backup(
    viking_fs, store: LiveContextMountStore | None, ctx
) -> AsyncIterator[MountBackupSnapshot]:
    """Spool only mounted node files under the account lock, then archive without it."""
    snapshot = MountBackupSnapshot({}, {})
    if store is None:
        yield snapshot
        return
    directory = None

    def create_directory():
        nonlocal directory
        directory = tempfile.mkdtemp(prefix="ovpack-mounts-")

    try:
        # Retain the path even if cancellation arrives while the worker creates it.
        await run_to_completion(lambda: asyncio.to_thread(create_directory))
        assert directory is not None
        async with store.lock(ctx):
            for record in await store.snapshot(ctx):
                rel = relative_uri_path("viking://", record.node_uri)
                if (
                    rel.split("/", 1)[0] not in OVPACK_SCOPES
                    or is_excluded_rel_path(rel)
                    or is_watch_task_control_uri(record.node_uri)
                ):
                    continue
                validate_ovpack_user_rel_path(rel, operation="backup")
                validate_mount_record(asdict(record), record.node_uri)
                try:
                    data = await viking_fs.read_file_bytes(record.node_uri, ctx=ctx)
                except (NotFoundError, FileNotFoundError):
                    # A dangling record has no node file to attach to the archive.
                    continue
                path = Path(directory) / str(len(snapshot.files))
                # Spool one node at a time instead of retaining all node bytes in memory.
                await run_to_completion(partial(asyncio.to_thread, path.write_bytes, data))
                snapshot.sizes[record.node_uri] = len(data)
                del data
                snapshot.records[record.node_uri] = record
                snapshot.files[record.node_uri] = path
        yield snapshot
    finally:
        if directory is not None:
            await run_to_completion(lambda: asyncio.to_thread(shutil.rmtree, directory))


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
