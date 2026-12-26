# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Account backup registry and mount metadata orchestration."""

import json
from collections.abc import Awaitable, Callable, Sequence

from openviking.server.identity import RequestContext
from openviking.service.mcp.service import MCPService
from openviking.storage.live_context_mount_store import (
    LiveContextMountRecord,
    LiveContextMountStore,
)
from openviking.storage.ovpack.backup_files import (
    LIVE_CONTEXT_PATH,
    MCP_REGISTRY_PATH,
    validate_backup_path,
)
from openviking.storage.ovpack.live_context import parse_mounts, serialize_mounts
from openviking.storage.ovpack.policy import OVPACK_SCOPES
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
        self.registry_files: dict[str, bytes] | None = None
        self.records: list[LiveContextMountRecord] = []

    async def snapshot(self) -> dict[str, bytes]:
        if self.mcp is None or self.mounts is None:
            raise FailedPreconditionError("Account backup requires an MCP service and mount store")
        registry_files = await self.mcp.snapshot_registry_files(self.ctx.account_id, self.user_ids)
        documents = {}
        for path, raw in registry_files.items():
            owner = "agent" if path == MCP_REGISTRY_PATH else f"user/{path[5:-5]}"
            try:
                documents[owner] = json.loads(raw)
            except ValueError as exc:
                raise InvalidArgumentError(f"Invalid MCP registry {path}: {exc}") from exc
        files = {
            MCP_REGISTRY_PATH: json.dumps(
                documents, ensure_ascii=False, sort_keys=True, indent=2
            ).encode("utf-8")
        }
        async with self.mounts.lock(self.ctx):
            records = await self.mounts.snapshot(self.ctx)
        files[LIVE_CONTEXT_PATH] = serialize_mounts(records)
        self.prepare(files, list(OVPACK_SCOPES))
        await self._warn_orphans()
        return files

    def prepare(self, files: dict[str, bytes], scopes: Sequence[str]) -> None:
        for path in files:
            validate_backup_path(path)
        for path in (MCP_REGISTRY_PATH, LIVE_CONTEXT_PATH):
            if path not in files:
                raise InvalidArgumentError(f"Missing OVPack backup file: {path}")
        registry_files = self._parse_registries(files[MCP_REGISTRY_PATH])
        records = self._parse_mounts(files[LIVE_CONTEXT_PATH], scopes)
        if records and self.mounts is None:
            raise FailedPreconditionError("Backup restore requires a configured mount store")
        if registry_files and self.mcp is None:
            raise FailedPreconditionError("Backup restore requires a configured MCP service")
        self.registry_files = registry_files
        self.records = records

    def _parse_registries(self, raw: bytes) -> dict[str, bytes]:
        try:
            documents = json.loads(raw)
        except ValueError as exc:
            raise InvalidArgumentError(f"Invalid {MCP_REGISTRY_PATH}: {exc}") from exc
        if not isinstance(documents, dict):
            raise InvalidArgumentError(f"Invalid {MCP_REGISTRY_PATH}: expected an owner mapping")
        paths = {
            "agent": MCP_REGISTRY_PATH,
            **{f"user/{user_id}": f"mcps/{user_id}.json" for user_id in self.user_ids},
        }
        files = {}
        for owner, document in documents.items():
            if owner not in paths:
                raise InvalidArgumentError(
                    f"Unknown MCP registry owner in {MCP_REGISTRY_PATH}: {owner}"
                )
            data = json.dumps(document, ensure_ascii=False, sort_keys=True).encode("utf-8")
            MCPService.validate_registry_file(f"{MCP_REGISTRY_PATH}[{owner}]", data)
            files[paths[owner]] = data
        return files

    def _parse_mounts(self, raw: bytes, scopes: Sequence[str]) -> list[LiveContextMountRecord]:
        records = parse_mounts(raw)
        for record in records:
            node_path = record.node_uri.removeprefix("viking://").split("/")
            if node_path[0] == "user" and node_path[1] not in self.user_ids:
                raise InvalidArgumentError(f"Unknown node owner: {record.node_uri}")
            if node_path[0] not in scopes:
                raise InvalidArgumentError(f"Node is outside restored scopes: {record.node_uri}")
        return records

    async def exists(self) -> bool:
        if self.registry_files is None:
            return False
        files = await self.mcp.snapshot_registry_files(self.ctx.account_id) if self.mcp else {}
        return any(json.loads(raw).get("servers") for raw in files.values()) or bool(
            await self.mounts.snapshot(self.ctx) if self.mounts else []
        )

    async def restore(
        self, scopes: Sequence[str], on_write: Callable[[str, bool], Awaitable[None]] | None = None
    ) -> None:
        if self.registry_files is None:
            logger.warning(
                "Legacy backup has no registry or mount snapshot; re-backup for complete restore"
            )
            return
        if on_write is not None:
            await on_write("viking://", False)
        if self.mcp:
            await self.mcp.restore_registry_files(self.ctx.account_id, self.registry_files)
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
