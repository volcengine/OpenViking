# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Import archived live context mounts without invoking MCP tools."""

import asyncio
from contextlib import asynccontextmanager
from dataclasses import replace
from typing import AsyncIterator

from openviking.server.identity import RequestContext
from openviking.service.mcp.service import MCPService
from openviking.service.task.tracker_concurrency import run_to_completion
from openviking.storage.live_context_mount_store import (
    LiveContextMountRecord,
    LiveContextMountStore,
)
from openviking.storage.ovpack.backup_files import LIVE_CONTEXT_PATH
from openviking.storage.ovpack.format import join_uri
from openviking.storage.ovpack.import_files import FileImportHandler
from openviking.storage.ovpack.live_context import parse_mounts
from openviking.storage.viking_fs import VikingFS
from openviking_cli.exceptions import FailedPreconditionError, InvalidArgumentError, NotFoundError


class LiveContextImport(FileImportHandler):
    metadata_path = LIVE_CONTEXT_PATH

    def __init__(
        self, store: LiveContextMountStore | None, fs: VikingFS, ctx: RequestContext
    ) -> None:
        self.store = store
        self.fs = fs
        self.ctx = ctx
        self.records: dict[str, LiveContextMountRecord] = {}
        self.previous: dict[str, LiveContextMountRecord] = {}

    async def prepare(
        self,
        data: bytes | None,
        *,
        source_root: str,
        target_root: str,
        file_paths: set[str],
    ) -> None:
        records = parse_mounts(data or b"")
        if records and self.store is None:
            raise FailedPreconditionError("Live context import requires a configured mount store")
        prepared = {}
        prefix = source_root.rstrip("/") + "/"
        for record in records:
            rel = record.node_uri.removeprefix(prefix)
            if not record.node_uri.startswith(prefix) or rel not in file_paths:
                raise InvalidArgumentError(
                    f"Live context node is not an archived file: {record.node_uri}"
                )
            record = replace(record, node_uri=join_uri(target_root, rel))
            try:
                MCPService._validate_node_uri(record.node_uri, self.ctx)
                MCPService._parse_tool_uri(record.tool_uri, self.ctx)
            except Exception as exc:
                raise InvalidArgumentError(
                    f"Cannot import live context node {record.node_uri} "
                    f"(tool {record.tool_uri}): {exc}"
                ) from exc
            prepared[record.node_uri] = record
        self.records = prepared
        if self.store is not None:
            async with self.store.lock(self.ctx):
                rows = await self.store.list(
                    self.ctx,
                    tools_roots=("viking://user", "viking://agent/tools"),
                    node_uri=target_root,
                )
            self.previous = {row.node_uri: row for row in rows}

    @asynccontextmanager
    async def writing(self, uri: str) -> AsyncIterator[None]:
        previous = self.previous.get(uri)
        record = self.records.get(uri)
        if self.store is None or record == previous:
            yield
            self.previous.pop(uri, None)
            return
        store = self.store
        async with store.lock(self.ctx):
            try:
                await self._replace_record(uri, previous, record)
                yield
            except (Exception, asyncio.CancelledError):

                async def restore() -> None:
                    await self._replace_record(uri, record, previous)

                await run_to_completion(restore)
                raise
            self.previous.pop(uri, None)

    async def _replace_record(
        self,
        uri: str,
        previous: LiveContextMountRecord | None,
        record: LiveContextMountRecord | None,
    ) -> None:
        # Upsert preserves the creator, so ownership changes require replacement.
        assert self.store is not None
        if previous is not None and (record is None or previous.user_id != record.user_id):
            await self.store.remove(uri, self.ctx, recursive=False)
        if record is not None:
            await self.store.upsert(record, self.ctx)

    async def finish(self, root_uri: str) -> None:
        if self.store is None:
            return
        store = self.store
        async with store.lock(self.ctx):
            for row in self.previous.values():
                try:
                    stat = await self.fs.stat_raw(row.node_uri, ctx=self.ctx)
                except (NotFoundError, FileNotFoundError):
                    stat = None
                if stat is None or stat["isDir"]:
                    await store.remove(row.node_uri, self.ctx, recursive=False)
