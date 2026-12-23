# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Account backup registry and mount metadata orchestration."""

import json
from collections.abc import Awaitable, Callable, Sequence
from dataclasses import asdict

from openviking.server.identity import RequestContext
from openviking.service.mcp.service import MCPService
from openviking.storage.live_context_mount_store import (
    LiveContextMountRecord,
    LiveContextMountStore,
)
from openviking.storage.ovpack.backup_files import LIVE_CONTEXT_PATH, validate_backup_path
from openviking.storage.ovpack.live_context import validate_mount_record
from openviking.storage.ovpack.policy import OVPACK_SCOPES, validate_import_target_uri
from openviking.storage.viking_fs import VikingFS
from openviking_cli.exceptions import FailedPreconditionError, InvalidArgumentError, NotFoundError
from openviking_cli.utils import get_logger

logger = get_logger(__name__)


class BackupMetadata:
    """Preserve original registrations and mount records without contacting MCP servers."""

    def __init__(
        self,
        mcp: MCPService | None,
        mounts: LiveContextMountStore | None,
        fs: VikingFS,
        ctx: RequestContext,
        user_ids: list[str],
    ) -> None:
        self.mcp = mcp
        self.mounts = mounts
        self.fs = fs
        self.ctx = ctx
        self.user_ids = user_ids
        self.files: dict[str, bytes] | None = None
        self.records: list[LiveContextMountRecord] = []

    async def snapshot(self) -> dict[str, bytes]:
        if self.mcp is None or self.mounts is None:
            raise FailedPreconditionError("Account backup requires an MCP service and mount store")
        files = await self.mcp.snapshot_registry_files(self.ctx.account_id, self.user_ids)
        async with self.mounts.lock(self.ctx):
            records = await self.mounts.snapshot(self.ctx)
        files[LIVE_CONTEXT_PATH] = "".join(
            json.dumps(asdict(record), ensure_ascii=False, sort_keys=True) + "\n"
            for record in sorted(records, key=lambda record: record.node_uri)
        ).encode("utf-8")
        self.prepare(files, list(OVPACK_SCOPES))
        await self._warn_orphans()
        return files

    def prepare(self, files: dict[str, bytes], scopes: Sequence[str]) -> None:
        self._validate_registries(files)
        records = self._parse_mounts(files[LIVE_CONTEXT_PATH], scopes)
        if records and self.mounts is None:
            raise FailedPreconditionError("Backup restore requires a configured mount store")
        if any(path != LIVE_CONTEXT_PATH for path in files) and self.mcp is None:
            raise FailedPreconditionError("Backup restore requires a configured MCP service")
        self.files = files
        self.records = records

    def _validate_registries(self, files: dict[str, bytes]) -> None:
        for path, raw in files.items():
            validate_backup_path(path)
            if path == LIVE_CONTEXT_PATH:
                continue
            owner = None if path == "mcps.json" else path[5:-5]
            if owner is not None and owner not in self.user_ids:
                raise InvalidArgumentError(f"Unknown MCP registry owner: {path}")
            MCPService.validate_registry_file(path, raw)

    def _parse_mounts(self, raw: bytes, scopes: Sequence[str]) -> list[LiveContextMountRecord]:
        records = []
        seen = set()
        for line_number, line in enumerate(raw.splitlines(), 1):
            node_uri = "<unknown>"
            try:
                value = json.loads(line)
                node_uri = value.get("node_uri", node_uri) if isinstance(value, dict) else node_uri
                record = validate_mount_record(value, node_uri)
                validate_import_target_uri(node_uri)
                node_path = node_uri.removeprefix("viking://").split("/")
                if node_path[0] == "user" and node_path[1] not in self.user_ids:
                    raise InvalidArgumentError("Unknown node owner")
                if node_uri.removeprefix("viking://").split("/", 1)[0] not in scopes:
                    raise InvalidArgumentError("Node is outside restored scopes")
                if node_uri in seen:
                    raise InvalidArgumentError("Duplicate node URI")
                seen.add(node_uri)
                records.append(record)
            except (ValueError, InvalidArgumentError) as exc:
                raise InvalidArgumentError(
                    f"Invalid {LIVE_CONTEXT_PATH} line {line_number}, node {node_uri}: {exc}"
                ) from exc
        return records

    async def exists(self) -> bool:
        if self.files is None:
            return False
        files = await self.mcp.snapshot_registry_files(self.ctx.account_id) if self.mcp else {}
        return any(json.loads(raw).get("servers") for raw in files.values()) or bool(
            await self.mounts.snapshot(self.ctx) if self.mounts else []
        )

    async def restore(
        self, scopes: Sequence[str], on_write: Callable[[str, bool], Awaitable[None]] | None = None
    ) -> None:
        if self.files is None:
            logger.warning(
                "Legacy backup has no registry or mount snapshot; re-backup for complete restore"
            )
            return
        if on_write is not None:
            await on_write("viking://", False)
        if self.mcp:
            await self.mcp.restore_registry_files(
                self.ctx.account_id,
                {path: raw for path, raw in self.files.items() if path != LIVE_CONTEXT_PATH},
            )
        if self.mounts:
            async with self.mounts.lock(self.ctx):
                try:
                    await self.mounts.restore_snapshot(self.records, list(scopes), self.ctx)
                except Exception as exc:
                    raise RuntimeError(
                        f"Failed restoring {LIVE_CONTEXT_PATH} for account {self.ctx.account_id}: {exc}"
                    ) from exc
        await self._warn_orphans()

    async def _warn_orphans(self) -> None:
        for record in self.records:
            try:
                await self.fs.stat_raw(record.node_uri, ctx=self.ctx)
            except (NotFoundError, FileNotFoundError):
                logger.warning("Preserving orphaned live context record: %s", record.node_uri)
