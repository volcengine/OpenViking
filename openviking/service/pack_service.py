# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""
Pack Service for OpenViking.

Provides ovpack export/import and backup/restore operations (single-file and multi-part).
"""

from __future__ import annotations

from typing import Any, AsyncContextManager, Awaitable, Callable, Optional

from openviking.core.namespace import classify_uri, context_type_for_uri
from openviking.server.identity import RequestContext, Role
from openviking.storage.acl import AclAction
from openviking.storage.index_consistency import IndexConsistencyReport
from openviking.storage.ovpack.format import (
    OVPACK_DEFAULT_MAX_SINGLE_FILE_BYTES,
    OVPACK_DEFAULT_PART_SIZE_BYTES,
)
from openviking.storage.ovpack.operations import (
    backup_ovpack as local_backup_ovpack,
)
from openviking.storage.ovpack.operations import (
    backup_ovpack_bundle as local_backup_ovpack_bundle,
)
from openviking.storage.ovpack.operations import (
    export_ovpack as local_export_ovpack,
)
from openviking.storage.ovpack.operations import (
    export_ovpack_bundle as local_export_ovpack_bundle,
)
from openviking.storage.ovpack.operations import (
    import_ovpack as local_import_ovpack,
)
from openviking.storage.ovpack.operations import (
    import_ovpack_bundle as local_import_ovpack_bundle,
)
from openviking.storage.ovpack.operations import (
    restore_ovpack as local_restore_ovpack,
)
from openviking.storage.ovpack.operations import (
    restore_ovpack_bundle as local_restore_ovpack_bundle,
)
from openviking.storage.viking_fs import VikingFS
from openviking_cli.exceptions import NotInitializedError, OpenVikingError, PermissionDeniedError
from openviking_cli.utils import get_logger

logger = get_logger(__name__)


class PackService:
    """OVPack export/import and backup/restore service."""

    def __init__(
        self,
        viking_fs: Optional[VikingFS] = None,
        vector_store=None,
        vector_config_resolver=None,
        max_single_file_bytes: int = OVPACK_DEFAULT_MAX_SINGLE_FILE_BYTES,
        default_part_size_bytes: int = OVPACK_DEFAULT_PART_SIZE_BYTES,
        reindex: Callable[..., Awaitable[dict[str, Any]]] | None = None,
    ):
        self._viking_fs = viking_fs
        self._vector_store = vector_store
        self._vector_config_resolver = vector_config_resolver
        self.max_single_file_bytes = max_single_file_bytes
        self.default_part_size_bytes = default_part_size_bytes
        self._reindex = reindex

    def set_viking_fs(self, viking_fs: VikingFS) -> None:
        """Set VikingFS instance (for deferred initialization)."""
        self._viking_fs = viking_fs

    def set_dependencies(
        self,
        viking_fs: VikingFS,
        vector_store=None,
        vector_config_resolver=None,
        reindex: Callable[..., Awaitable[dict[str, Any]]] | None = None,
    ) -> None:
        """Set pack service dependencies."""
        self._viking_fs = viking_fs
        self._vector_store = vector_store
        self._vector_config_resolver = vector_config_resolver
        self._reindex = reindex

    def set_pack_config(self, pack_config: Any) -> None:
        """Apply PackConfig sizing thresholds."""
        if pack_config is None:
            return
        self.max_single_file_bytes = pack_config.max_single_file_bytes
        self.default_part_size_bytes = pack_config.default_part_size_bytes

    def _ensure_initialized(self) -> VikingFS:
        """Ensure VikingFS is initialized."""
        if not self._viking_fs:
            raise NotInitializedError("VikingFS")
        return self._viking_fs

    @staticmethod
    def _account_maintenance_ctx(ctx: RequestContext) -> RequestContext:
        """Use account-wide authority for backup/restore without changing URI ownership."""
        if ctx.role not in {Role.ROOT, Role.ADMIN}:
            raise PermissionDeniedError("OVPack backup and restore require ROOT or ADMIN role")
        return RequestContext(
            user=ctx.user,
            role=Role.ROOT,
            from_oauth=ctx.from_oauth,
            # ROOT opens user namespaces but does not inherit ADMIN's resource
            # ACL authority. Account maintenance must include restricted resources.
            bypass_acl=True,
        )

    async def export_ovpack(
        self,
        uri: str,
        to: str,
        ctx: RequestContext,
        include_vectors: bool = False,
        fix: bool = False,
    ) -> str:
        """Export specified context path as a single .ovpack file."""
        viking_fs = self._ensure_initialized()
        return await local_export_ovpack(
            viking_fs,
            uri,
            to,
            ctx=ctx,
            vector_store=self._vector_store,
            vector_config_resolver=self._vector_config_resolver,
            include_vectors=include_vectors,
            fix=fix,
            index_repair=self._repair_indexes,
            max_single_file_bytes=self.max_single_file_bytes,
        )

    async def export_ovpack_bundle(
        self,
        uri: str,
        ctx: RequestContext,
        *,
        max_part_size: Optional[int] = None,
        include_vectors: bool = False,
        fix: bool = False,
        on_part_ready: Callable[[dict[str, Any], str], Awaitable[None]] | None = None,
        output_dir: str | None = None,
    ) -> dict[str, Any]:
        """Export specified context path as a multi-part OVPack v3 bundle."""
        viking_fs = self._ensure_initialized()
        return await local_export_ovpack_bundle(
            viking_fs,
            uri,
            ctx=ctx,
            max_part_size=max_part_size or self.default_part_size_bytes,
            vector_store=self._vector_store,
            vector_config_resolver=self._vector_config_resolver,
            include_vectors=include_vectors,
            fix=fix,
            index_repair=self._repair_indexes,
            on_part_ready=on_part_ready,
            output_dir=output_dir,
        )

    async def backup_ovpack(
        self,
        to: str,
        ctx: RequestContext,
        include_vectors: bool = False,
        fix: bool = False,
    ) -> str:
        """Back up the current account as a single restore-only .ovpack file."""
        viking_fs = self._ensure_initialized()
        maintenance_ctx = self._account_maintenance_ctx(ctx)
        return await local_backup_ovpack(
            viking_fs,
            to,
            ctx=maintenance_ctx,
            vector_store=self._vector_store,
            vector_config_resolver=self._vector_config_resolver,
            include_vectors=include_vectors,
            fix=fix,
            index_repair=self._repair_indexes,
            max_single_file_bytes=self.max_single_file_bytes,
        )

    async def backup_ovpack_bundle(
        self,
        ctx: RequestContext,
        *,
        max_part_size: Optional[int] = None,
        include_vectors: bool = False,
        fix: bool = False,
        on_part_ready: Callable[[dict[str, Any], str], Awaitable[None]] | None = None,
        output_dir: str | None = None,
    ) -> dict[str, Any]:
        """Back up the current account as a multi-part OVPack v3 bundle."""
        viking_fs = self._ensure_initialized()
        maintenance_ctx = self._account_maintenance_ctx(ctx)
        return await local_backup_ovpack_bundle(
            viking_fs,
            ctx=maintenance_ctx,
            max_part_size=max_part_size or self.default_part_size_bytes,
            vector_store=self._vector_store,
            vector_config_resolver=self._vector_config_resolver,
            include_vectors=include_vectors,
            fix=fix,
            index_repair=self._repair_indexes,
            on_part_ready=on_part_ready,
            output_dir=output_dir,
        )

    async def _repair_indexes(self, report: IndexConsistencyReport, ctx: RequestContext) -> None:
        """Use normal, locked reindex jobs and wait for all model/index work."""
        levels_by_uri: dict[str, set[int]] = {}
        for record in report.missing_records:
            levels_by_uri.setdefault(record.uri, set()).add(record.level)
        if not levels_by_uri:
            return
        if self._reindex is None:
            raise NotInitializedError("OVPack index repair")
        viking_fs = self._ensure_initialized()
        for uri in levels_by_uri:
            await viking_fs._ensure_access(uri, ctx, action=AclAction.WRITE)
        for uri, levels in levels_by_uri.items():
            # Memory files use direct vectorization; other targets also regenerate summaries.
            mode = (
                "vectors_only"
                if 2 in levels and context_type_for_uri(uri) == "memory"
                else "semantic_and_vectors"
            )
            logger.info("[ovpack] Repairing missing index for %s (%s)", uri, mode)
            target = classify_uri(uri)
            namespace = (
                not target.parts
                or target.parts == ("user",)
                or target.is_user_namespace_root
                or target.is_skill_namespace
            )
            result = await self._reindex(
                uri=uri, mode=mode, wait=True, recursive=namespace, ctx=ctx
            )
            if result.get("failed_records"):
                raise OpenVikingError(
                    f"OVPack index repair failed for {uri}",
                    code="PROCESSING_ERROR",
                    details={"uri": uri, "reindex": result},
                )

    async def import_ovpack(
        self,
        file_path: str,
        parent: str,
        ctx: RequestContext,
        on_conflict: Optional[str] = None,
        vector_mode: Optional[str] = None,
        on_write: Callable[[str, bool], Awaitable[None]] | None = None,
    ) -> str:
        """Import local single .ovpack file to specified parent path."""
        viking_fs = self._ensure_initialized()
        return await local_import_ovpack(
            viking_fs,
            file_path,
            parent,
            on_conflict=on_conflict,
            vector_mode=vector_mode,
            vector_store=self._vector_store,
            vector_config_resolver=self._vector_config_resolver,
            ctx=ctx,
            on_write=on_write,
        )

    async def import_ovpack_bundle(
        self,
        manifest_path: str,
        parent: str,
        ctx: RequestContext,
        *,
        resolve_part: Callable[[int], AsyncContextManager[str]] | None = None,
        expected_part_count: int | None = None,
        on_conflict: Optional[str] = None,
        vector_mode: Optional[str] = None,
        on_write: Callable[[str, bool], Awaitable[None]] | None = None,
    ) -> str:
        """Import a multi-part OVPack v3 bundle to specified parent path."""
        viking_fs = self._ensure_initialized()
        return await local_import_ovpack_bundle(
            viking_fs,
            manifest_path,
            parent,
            ctx=ctx,
            resolve_part=resolve_part,
            expected_part_count=expected_part_count,
            on_conflict=on_conflict,
            vector_mode=vector_mode,
            vector_store=self._vector_store,
            vector_config_resolver=self._vector_config_resolver,
            on_write=on_write,
        )

    async def restore_ovpack(
        self,
        file_path: str,
        ctx: RequestContext,
        on_conflict: Optional[str] = None,
        vector_mode: Optional[str] = None,
        on_write: Callable[[str, bool], Awaitable[None]] | None = None,
    ) -> str:
        """Restore a single backup .ovpack file to its original public scope roots."""
        viking_fs = self._ensure_initialized()
        maintenance_ctx = self._account_maintenance_ctx(ctx)
        return await local_restore_ovpack(
            viking_fs,
            file_path,
            ctx=maintenance_ctx,
            on_conflict=on_conflict,
            vector_mode=vector_mode,
            vector_store=self._vector_store,
            vector_config_resolver=self._vector_config_resolver,
            on_write=on_write,
        )

    async def restore_ovpack_bundle(
        self,
        manifest_path: str,
        ctx: RequestContext,
        *,
        resolve_part: Callable[[int], AsyncContextManager[str]] | None = None,
        expected_part_count: int | None = None,
        on_conflict: Optional[str] = None,
        vector_mode: Optional[str] = None,
        on_write: Callable[[str, bool], Awaitable[None]] | None = None,
    ) -> str:
        """Restore a multi-part backup OVPack v3 bundle to its original public scope roots."""
        viking_fs = self._ensure_initialized()
        maintenance_ctx = self._account_maintenance_ctx(ctx)
        return await local_restore_ovpack_bundle(
            viking_fs,
            manifest_path,
            ctx=maintenance_ctx,
            resolve_part=resolve_part,
            expected_part_count=expected_part_count,
            on_conflict=on_conflict,
            vector_mode=vector_mode,
            vector_store=self._vector_store,
            vector_config_resolver=self._vector_config_resolver,
            on_write=on_write,
        )
