# Copyright (c) 2026 Beijing Volcano Engine Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Use the context index to enumerate resource subtrees."""

import asyncio
from contextlib import nullcontext
from typing import TYPE_CHECKING, Any, Optional

from openviking.concurrency import AsyncSemaphore
from openviking.core.namespace import uri_parts
from openviking.server.identity import RequestContext
from openviking.service.task.tracker_concurrency import run_to_completion
from openviking.storage.expr import And, Eq, PathScope
from openviking.storage.internal_names import is_storage_internal_name
from openviking_cli.utils.logger import get_logger

if TYPE_CHECKING:
    from openviking.storage.viking_fs import VikingFS

logger = get_logger(__name__)

# Safety bound for one depth-limited indexed subtree scan.
_MAX_INDEXED_TREE_RECORDS = 40_000
# Admission is based on raw records, not the number of visible nodes requested.
_LARGE_INDEXED_TREE_RECORDS = 1_000
_LARGE_TREE_SLOT = AsyncSemaphore(1)


async def read_indexed_tree(
    fs: "VikingFS",
    uri: str,
    *,
    level_limit: Optional[int],
    node_limit: Optional[int],
    show_all_hidden: bool,
    sort_by: Optional[str],
    sort_order: str,
    directories_only: bool,
    ctx: RequestContext,
) -> Optional[list[dict[str, Any]]]:
    """Return AGFS-shaped tree candidates, or None to use the filesystem."""
    config = fs.tree_config
    root = uri.rstrip("/")
    if (
        config is None
        or config.engine != "auto"
        or ctx.data_access is not None
        or level_limit is None
        or level_limit <= 0
        or node_limit == 0
        or show_all_hidden
        or sort_by is not None
        or sort_order != "asc"
        or not root.startswith("viking://resources/")
    ):
        return None

    store = fs._get_vector_store()
    if store is None:
        return None
    try:
        backend = await store.get_account_backend(ctx.account_id)
        if not backend.supports_indexed_tree:
            return None
        scope = And([Eq("account_id", ctx.account_id), PathScope("uri", root, depth=level_limit)])
        expected = await backend.strict_count(filter=scope)
        if not 0 < expected <= _MAX_INDEXED_TREE_RECORDS:
            return None
        # Queue large scans before fetching rows, without pinning a retiring backend.
        slot = _LARGE_TREE_SLOT if expected >= _LARGE_INDEXED_TREE_RECORDS else nullcontext()
        async with slot:
            async with backend.operation():
                records = await backend.strict_query(
                    filter=scope,
                    limit=expected,
                    order_by="updated_at",
                    output_fields=["id", "uri", "level", "account_id"],
                )
                # A full page cannot distinguish an exact fit from growth after the first count.
                if len(records) != expected or await backend.strict_count(filter=scope) != expected:
                    return None
            # Cancellation cannot stop a running thread: retain the slot until it actually exits.
            candidates = await run_to_completion(
                lambda: asyncio.to_thread(
                    _to_tree_candidates, fs, root, level_limit, directories_only, records, ctx
                )
            )
            return candidates or None
    except Exception as exc:
        logger.info("Viking tree lookup failed, using AGFS: %s", type(exc).__name__)
        return None


def _to_tree_candidates(
    fs: "VikingFS",
    root: str,
    level_limit: int,
    directories_only: bool,
    records: list[dict[str, Any]],
    ctx: RequestContext,
) -> list[dict[str, Any]]:
    root_path = fs._uri_to_path(root, ctx=ctx)
    root_parts = uri_parts(root)
    by_path: dict[str, bool] = {}
    seen_ids: set[str] = set()
    root_is_directory = False

    for record in records:
        record_id = record.get("id")
        uri = record.get("uri")
        level = record.get("level")
        if (
            record.get("account_id") != ctx.account_id
            or not isinstance(record_id, str)
            or not record_id
            or record_id in seen_ids
            or not isinstance(uri, str)
            or not uri.startswith("viking://")
            or type(level) is not int
            or level not in (0, 1, 2)
        ):
            raise ValueError("invalid indexed tree record")
        seen_ids.add(record_id)
        if uri.rstrip("/") == root:
            if level == 2:
                raise ValueError("indexed tree root is a file")
            root_is_directory = True
            continue

        parts = uri_parts(uri)
        relative = parts[len(root_parts) :]
        if parts[: len(root_parts)] != root_parts or not relative or len(relative) > level_limit:
            raise ValueError("indexed tree record is outside its scope")
        if any(is_storage_internal_name(part) for part in relative):
            continue
        is_dir = level != 2
        if not is_dir and relative[-1].startswith("."):
            continue

        path = fs._uri_to_path(uri, ctx=ctx)
        if not path.startswith(root_path + "/"):
            raise ValueError("indexed tree path is outside its scope")
        if path in by_path and by_path[path] != is_dir:
            raise ValueError("conflicting indexed tree node types")
        by_path[path] = is_dir

    if not root_is_directory:
        raise ValueError("indexed tree root has no directory record")

    children: dict[str, list[str]] = {}
    for path in by_path:
        parent = path.rsplit("/", 1)[0]
        if parent != root_path and not by_path.get(parent):
            raise ValueError("indexed tree has an unindexed ancestor")
        children.setdefault(parent, []).append(path)

    def sort_key(path: str) -> tuple[bool, str, str]:
        name = path.rsplit("/", 1)[-1]
        return not by_path[path], name.lower(), name

    result = []
    pending = sorted(children.get(root_path, []), key=sort_key, reverse=True)
    while pending:
        path = pending.pop()
        is_dir = by_path[path]
        if is_dir or not directories_only:
            result.append(
                {
                    "path": path,
                    "rel_path": path[len(root_path) + 1 :],
                    "info": {"name": path.rsplit("/", 1)[-1], "isDir": is_dir},
                }
            )
        pending.extend(sorted(children.get(path, []), key=sort_key, reverse=True))
    return result
