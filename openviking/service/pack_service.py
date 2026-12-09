# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""
Pack Service for OpenViking.

Provides ovpack export/import and backup/restore operations (single-file and multi-part).
"""

from __future__ import annotations

import asyncio
import os
import zipfile
from typing import Any, AsyncContextManager, Awaitable, Callable, Optional

from openviking.server.identity import RequestContext, Role
from openviking.storage.ovpack.accounts import (
    capture_account_snapshot,
)
from openviking.storage.ovpack.domains import normalize_backup_type, restore_type
from openviking.storage.ovpack.format import (
    OVPACK_DEFAULT_MAX_SINGLE_FILE_BYTES,
    OVPACK_DEFAULT_PART_SIZE_BYTES,
)
from openviking.storage.ovpack.manifest import parse_bundle_manifest, read_manifest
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
from openviking.storage.ovpack.validation import base_name_from_entries
from openviking.storage.viking_fs import VikingFS
from openviking_cli.exceptions import (
    FailedPreconditionError,
    InvalidArgumentError,
    NotInitializedError,
    PermissionDeniedError,
)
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
    ):
        self._viking_fs = viking_fs
        self._vector_store = vector_store
        self._vector_config_resolver = vector_config_resolver
        self.max_single_file_bytes = max_single_file_bytes
        self.default_part_size_bytes = default_part_size_bytes
        self._account_manager = None

    def set_account_manager(self, manager) -> None:
        """Bind the configured registry; embedded/dev deployments may have none."""
        self._account_manager = manager

    async def _capture_account(self, ctx: RequestContext):
        if self._account_manager is None:
            raise FailedPreconditionError("Account backup requires a configured account store")
        return await capture_account_snapshot(self._account_manager, ctx)

    def _restore_fs(self, path, backup_type, data_options, *, bundle=False):
        if backup_type is not None:
            normalize_backup_type(backup_type)
        if bundle:
            if os.path.isdir(path):
                path = os.path.join(path, "manifest.json")
            with open(path, "rb") as stream:
                manifest = parse_bundle_manifest(stream.read(), path)
        else:
            try:
                with zipfile.ZipFile(path) as archive:
                    manifest = read_manifest(archive, base_name_from_entries(archive.infolist()))
            except zipfile.BadZipFile as exc:
                raise InvalidArgumentError("Invalid OVPack ZIP archive.") from exc
        selected = restore_type(manifest, backup_type, data_options)
        return None if selected == "account" else self._ensure_initialized()

    def set_viking_fs(self, viking_fs: VikingFS) -> None:
        """Set VikingFS instance (for deferred initialization)."""
        self._viking_fs = viking_fs

    @staticmethod
    async def _restore_archive(operation, *args, **kwargs):
        """Map ZIP errors from manifest inspection and payload validation alike."""
        try:
            return await operation(*args, **kwargs)
        except zipfile.BadZipFile as exc:
            raise InvalidArgumentError("Invalid OVPack ZIP archive.") from exc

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
            max_single_file_bytes=self.max_single_file_bytes,
        )

    async def export_ovpack_bundle(
        self,
        uri: str,
        ctx: RequestContext,
        *,
        max_part_size: Optional[int] = None,
        include_vectors: bool = False,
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
            on_part_ready=on_part_ready,
            output_dir=output_dir,
        )

    async def backup_ovpack(
        self,
        to: str,
        ctx: RequestContext,
        include_vectors: bool | None = None,
        backup_type: str = "data",
    ) -> str:
        """Back up the current account as a single restore-only .ovpack file."""
        maintenance_ctx = self._account_maintenance_ctx(ctx)
        normalize_backup_type(backup_type)
        if backup_type == "account" and include_vectors is not None:
            raise InvalidArgumentError("include_vectors is not valid for type account")
        viking_fs = None if backup_type == "account" else self._ensure_initialized()
        snapshot = await self._capture_account(ctx) if backup_type == "account" else None
        return await local_backup_ovpack(
            viking_fs,
            to,
            ctx=maintenance_ctx,
            vector_store=self._vector_store,
            vector_config_resolver=self._vector_config_resolver,
            include_vectors=bool(include_vectors),
            max_single_file_bytes=self.max_single_file_bytes,
            backup_type=backup_type,
            account_snapshot=snapshot,
        )

    async def backup_ovpack_bundle(
        self,
        ctx: RequestContext,
        *,
        max_part_size: Optional[int] = None,
        include_vectors: bool | None = None,
        backup_type: str = "data",
        on_part_ready: Callable[[dict[str, Any], str], Awaitable[None]] | None = None,
        output_dir: str | None = None,
    ) -> dict[str, Any]:
        """Back up the current account as a multi-part OVPack v3 bundle."""
        maintenance_ctx = self._account_maintenance_ctx(ctx)
        normalize_backup_type(backup_type)
        if backup_type == "account" and include_vectors is not None:
            raise InvalidArgumentError("include_vectors is not valid for type account")
        viking_fs = None if backup_type == "account" else self._ensure_initialized()
        snapshot = await self._capture_account(ctx) if backup_type == "account" else None
        return await local_backup_ovpack_bundle(
            viking_fs,
            ctx=maintenance_ctx,
            max_part_size=max_part_size or self.default_part_size_bytes,
            vector_store=self._vector_store,
            vector_config_resolver=self._vector_config_resolver,
            include_vectors=bool(include_vectors),
            on_part_ready=on_part_ready,
            output_dir=output_dir,
            backup_type=backup_type,
            account_snapshot=snapshot,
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
        backup_type: str | None = None,
        data_options=(),
    ) -> str:
        """Restore a single backup .ovpack file to its original public scope roots."""
        maintenance_ctx = self._account_maintenance_ctx(ctx)
        data_options = set(data_options) | {
            key
            for key, value in (("on_conflict", on_conflict), ("vector_mode", vector_mode))
            if value is not None
        }
        viking_fs = await asyncio.to_thread(self._restore_fs, file_path, backup_type, data_options)
        return await self._restore_archive(
            local_restore_ovpack,
            viking_fs,
            file_path,
            ctx=maintenance_ctx,
            on_conflict=on_conflict,
            vector_mode=vector_mode,
            vector_store=self._vector_store,
            vector_config_resolver=self._vector_config_resolver,
            on_write=on_write,
            backup_type=backup_type,
            account_manager=self._account_manager,
            account_ctx=ctx,
            data_options=data_options,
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
        backup_type: str | None = None,
        data_options=(),
    ) -> str:
        """Restore a multi-part backup OVPack v3 bundle to its original public scope roots."""
        maintenance_ctx = self._account_maintenance_ctx(ctx)
        data_options = set(data_options) | {
            key
            for key, value in (("on_conflict", on_conflict), ("vector_mode", vector_mode))
            if value is not None
        }
        viking_fs = await asyncio.to_thread(
            self._restore_fs, manifest_path, backup_type, data_options, bundle=True
        )
        return await self._restore_archive(
            local_restore_ovpack_bundle,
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
            backup_type=backup_type,
            account_manager=self._account_manager,
            account_ctx=ctx,
            data_options=data_options,
        )
