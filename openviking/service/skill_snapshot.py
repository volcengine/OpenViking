# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Read a skill package under the same storage lock used by its writers."""

from contextlib import asynccontextmanager
from typing import Any, AsyncIterator

from openviking.server.identity import RequestContext
from openviking_cli.exceptions import ResourceExhaustedError


async def list_skill_files(
    service,
    ctx: RequestContext,
    root_uri: str,
    *,
    node_limit: int = 10000,
    level_limit: int | None = 10,
    require_complete: bool = False,
) -> list[dict[str, Any]]:
    """Walk a skill through authorized list operations, optionally requiring a complete view."""
    entries: list[dict[str, Any]] = []
    queue = [(root_uri, 0)]
    visited = {root_uri}
    while queue:
        current, depth = queue.pop(0)
        remaining = node_limit - len(entries)
        if remaining <= 0:
            if require_complete:
                raise ResourceExhaustedError("Skill publication exceeds the traversal limit")
            break
        page = await service.fs.ls(
            current, ctx=ctx, output="original", show_all_hidden=True, node_limit=remaining
        )
        if require_complete and page.has_more:
            raise ResourceExhaustedError("Skill publication exceeds the traversal limit")
        for entry in page.entries:
            uri = entry.get("uri", "")
            if not uri:
                continue
            entries.append(entry)
            if len(entries) >= node_limit and not require_complete:
                break
            if (
                entry.get("isDir", False)
                and (level_limit is None or depth + 1 < level_limit)
                and uri not in visited
            ):
                visited.add(uri)
                queue.append((uri, depth + 1))
    return entries


@asynccontextmanager
async def skill_snapshot_lock(service, ctx: RequestContext, root_uri: str) -> AsyncIterator[None]:
    """Keep a package's definition and file manifest in one storage snapshot."""
    viking_fs = service.fs._ensure_initialized()
    await viking_fs._ensure_access(root_uri, ctx)
    path = viking_fs._uri_to_path(root_uri, ctx=ctx)
    lease = await viking_fs._async_agfs.pathlock_acquire_tree(
        path, fs_ctx={"account_id": ctx.account_id}
    )
    try:
        yield
    finally:
        await viking_fs._async_agfs.pathlock_release(lease, fs_ctx={"account_id": ctx.account_id})
