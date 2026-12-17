# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Validate and rebuild live context mounts without invoking MCP tools."""

import json
from contextlib import asynccontextmanager
from typing import AsyncIterator

from openviking.server.identity import RequestContext
from openviking.service.mcp_service import MCPService, _now
from openviking.service.task_tracker_concurrency import run_to_completion
from openviking.storage.live_context_mount_store import LiveContextMountRecord
from openviking.storage.ovpack.import_files import FileImportHandler
from openviking.storage.viking_fs import VikingFS
from openviking_cli.exceptions import InvalidArgumentError, NotFoundError, NotInitializedError


class LiveContextImport(FileImportHandler):
    def __init__(self, mcp: MCPService | None, fs: VikingFS, ctx: RequestContext) -> None:
        self.mcp = mcp
        self.fs = fs
        self.ctx = ctx
        self.records: dict[str, LiveContextMountRecord] = {}

    async def prepare(self, uri: str, content: bytes) -> bool:
        if not content.startswith(b"---"):
            return False
        try:
            text = content.decode("utf-8")
        except UnicodeDecodeError:
            return False
        tool_uri = None
        try:
            metadata = MCPService._parse_live_context_metadata(text)
            if metadata is None:
                return False
            extension = metadata.get("x-openviking")
            if isinstance(extension, dict):
                tool_uri = extension.get("definition")
            invocation = MCPService._parse_live_context_invocation(metadata)
            if invocation is None:
                raise InvalidArgumentError("Live context node requires x-openviking.type=mcp")
            tool_uri, arguments, timeout = invocation
            if self.mcp is None:
                raise NotInitializedError("MCPService")
            self.mcp._validate_node_uri(uri, self.ctx)
            document = await self.mcp._tool(tool_uri, self.ctx)
            self.mcp._validate_tool_arguments(document, arguments)
            tool_uri, _, server_name, tool_name = self.mcp._parse_tool_uri(tool_uri, self.ctx)
            self.records[uri] = LiveContextMountRecord(
                node_uri=uri,
                mcp_name=server_name,
                tool_name=tool_name,
                tool_uri=tool_uri,
                input_revision=document["input_revision"],
                args_json=json.dumps(arguments, ensure_ascii=False, sort_keys=True),
                data=json.dumps(
                    {
                        "title": metadata.get("title"),
                        "description": metadata.get("description"),
                        "timeout_seconds": timeout,
                    },
                    ensure_ascii=False,
                    sort_keys=True,
                ),
                created_at=_now(),
                user_id=self.ctx.user.user_id,
            )
            return True
        except Exception as exc:
            raise InvalidArgumentError(
                f"Cannot import live context node {uri} (tool {tool_uri}): {exc}",
                details={"node_uri": uri, "tool_uri": tool_uri},
            ) from exc

    async def has_metadata(self, uri: str) -> bool:
        return self.mcp is not None and await self.mcp._mount_store.get(uri, self.ctx) is not None

    @asynccontextmanager
    async def writing(self, uri: str) -> AsyncIterator[None]:
        if self.mcp is None:
            yield
            return
        store = self.mcp._mount_store
        async with store.lock(self.ctx):
            previous = await store.get(uri, self.ctx)
            record = self.records.get(uri)
            if record is None:
                await store.remove(uri, self.ctx, recursive=False)
            else:
                await store.upsert(record, self.ctx)
            try:
                yield
            except BaseException:

                async def restore() -> None:
                    if previous is None:
                        await store.remove(uri, self.ctx, recursive=False)
                    else:
                        await store.upsert(previous, self.ctx)

                await run_to_completion(restore)
                raise

    async def finish(self, root_uri: str) -> None:
        if self.mcp is None:
            return
        store = self.mcp._mount_store
        async with store.lock(self.ctx):
            rows = await store.list(self.ctx, tools_roots=self.mcp._tools_roots(self.ctx))
            for row in rows:
                if (
                    row.node_uri == root_uri or row.node_uri.startswith(root_uri.rstrip("/") + "/")
                ) and row.node_uri not in self.records:
                    try:
                        stat = await self.fs.stat_raw(row.node_uri, ctx=self.ctx)
                    except (NotFoundError, FileNotFoundError):
                        stat = None
                    if stat is None or stat["isDir"]:
                        await store.remove(row.node_uri, self.ctx, recursive=False)
