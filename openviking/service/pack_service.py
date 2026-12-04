# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""
Pack Service for OpenViking.

Provides ovpack export/import and backup/restore operations.
"""

from typing import Optional

from openviking.core.namespace import classify_uri, context_type_for_uri
from openviking.server.identity import RequestContext, Role
from openviking.storage.acl import AclAction
from openviking.storage.index_consistency import IndexConsistencyReport
from openviking.storage.ovpack.operations import backup_ovpack as local_backup_ovpack
from openviking.storage.ovpack.operations import export_ovpack as local_export_ovpack
from openviking.storage.ovpack.operations import import_ovpack as local_import_ovpack
from openviking.storage.ovpack.operations import restore_ovpack as local_restore_ovpack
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
    ):
        self._viking_fs = viking_fs
        self._vector_store = vector_store
        self._vector_config_resolver = vector_config_resolver

    def set_viking_fs(self, viking_fs: VikingFS) -> None:
        """Set VikingFS instance (for deferred initialization)."""
        self._viking_fs = viking_fs

    def set_dependencies(
        self,
        viking_fs: VikingFS,
        vector_store=None,
        vector_config_resolver=None,
    ) -> None:
        """Set pack service dependencies."""
        self._viking_fs = viking_fs
        self._vector_store = vector_store
        self._vector_config_resolver = vector_config_resolver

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
        """Export specified context path as .ovpack file.

        Args:
            uri: Viking URI
            to: Target file path

        Returns:
            Exported file path
        """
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
        )

    async def backup_ovpack(
        self,
        to: str,
        ctx: RequestContext,
        include_vectors: bool = False,
        fix: bool = False,
    ) -> str:
        """Back up all public OpenViking scopes as a restore-only .ovpack file."""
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
        )

    async def _repair_indexes(self, report: IndexConsistencyReport, ctx: RequestContext) -> None:
        """Use normal, locked reindex jobs and wait for all model/index work."""
        from openviking.service.reindex_executor import ReindexExecutor

        levels_by_uri: dict[str, set[int]] = {}
        for record in report.missing_records:
            levels_by_uri.setdefault(record.uri, set()).add(record.level)
        executor = ReindexExecutor()
        viking_fs = self._ensure_initialized()
        for uri in levels_by_uri:
            await viking_fs._ensure_access(uri, ctx, action=AclAction.WRITE)
        for uri, levels in levels_by_uri.items():
            # Use semantic convergence as well: a missing index can accompany
            # missing/placeholder summaries. Memory files use their direct
            # vectorization contract; directories can regenerate sidecars.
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
            result = await executor.execute(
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
    ) -> str:
        """Import local .ovpack file to specified parent path.

        Args:
            file_path: Local .ovpack file path
            parent: Target parent URI (e.g., viking://user/alice/resources/references/)
            on_conflict: One of "fail", "overwrite", or "skip"

        Returns:
            Imported root resource URI
        """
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
        )

    async def restore_ovpack(
        self,
        file_path: str,
        ctx: RequestContext,
        on_conflict: Optional[str] = None,
        vector_mode: Optional[str] = None,
    ) -> str:
        """Restore a backup .ovpack file to its original public scope roots."""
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
        )
