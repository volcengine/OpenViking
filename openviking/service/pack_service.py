# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""
Pack Service for OpenViking.

Provides ovpack export/import and backup/restore operations (single-file and multi-part).
"""

from __future__ import annotations

import asyncio
import zipfile
from typing import Any, AsyncContextManager, Awaitable, Callable, Optional

from openviking.server.identity import RequestContext, Role
from openviking.storage.live_context_mount_store import LiveContextMountStore
from openviking.storage.ovpack.accounts import (
    capture_account_snapshot,
)
from openviking.storage.ovpack.domains import normalize_backup_type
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
        mount_store: LiveContextMountStore | None = None,
    ):
        self._viking_fs = viking_fs
        self._vector_store = vector_store
        self._vector_config_resolver = vector_config_resolver
        self.max_single_file_bytes = max_single_file_bytes
        self.default_part_size_bytes = default_part_size_bytes
        self._account_manager = None
        self._mount_store = mount_store
        self._full_dump_lock = asyncio.Lock()

    @property
    def account_manager(self):
        """Account provider for internal maintenance composition."""
        return self._account_manager

    def full_dump_maintenance(self):
        """Serialize full restores sharing this service; callers must quiesce other writers."""
        return self._full_dump_lock

    def require_full_dump(self, mcp) -> None:
        self._ensure_initialized()
        if self._account_manager is None or self._mount_store is None:
            raise FailedPreconditionError("Full dump requires account and mount providers")
        mcp.require_mount_store(self._mount_store)

    async def snapshot_full_dump_mounts(self, ctx):
        async with self._mount_store.lock(ctx):
            return await self._mount_store.snapshot(ctx)

    def prepare_full_dump_bundle(self, directory, bundle, verified_parts):
        """Keep OVPack preparation and provider details inside the pack service."""
        from openviking.storage.ovpack.operations import (
            _local_dir_part_resolver,
            _prepared_bundle_parts,
        )

        return _prepared_bundle_parts(
            bundle,
            "viking://",
            _local_dir_part_resolver(str(directory), bundle),
            verified_parts=verified_parts,
        )

    async def restore_full_dump_bundle(self, bundle, prepared, ctx, *, acl_enabled):
        """Reuse validation held by the full dump's preparation context."""
        from openviking.storage.ovpack.operations import restore_prepared_ovpack_bundle

        return await self._restore_archive(
            restore_prepared_ovpack_bundle,
            self._viking_fs,
            bundle,
            prepared,
            self._account_maintenance_ctx(ctx),
            use_mounts=True,
            on_conflict="overwrite",
            acl_mode="restore" if acl_enabled else "preserve",
            vector_store=self._vector_store,
            vector_config_resolver=self._vector_config_resolver,
        )

    def require_full_dump_acl(self):
        if getattr(self._vector_store, "acl_manager", None) is None:
            raise FailedPreconditionError("Full dump ACL restore requires an ACL provider")

    async def prepare_full_dump_settings(self, account_id, settings, *, creating=False):
        """Reject routing changes and inspect the actual provisioned collection."""
        if self._vector_config_resolver is None:
            if self._vector_store is not None and hasattr(
                self._vector_store, "get_account_backend"
            ):
                raise FailedPreconditionError("Full dump requires a vector config resolver")
            return
        candidate = await self._vector_config_resolver.resolve_restore(
            account_id, settings, creating=creating
        )
        current = await self._vector_config_resolver.resolve(account_id)
        if (
            candidate.vectordb != current.vectordb
            or candidate.dedicated_vectordb != current.dedicated_vectordb
        ):
            raise FailedPreconditionError(
                "Full dump vector backend differs from target; provision matching target settings first"
            )
        if self._vector_store is None:
            raise FailedPreconditionError("Full dump requires the configured vector backend")
        await self._vector_store.validate_restore_contract(account_id, candidate)

    async def _mount_operation(self, operation, *args, use_mounts=False, **kwargs):
        """Pass the mount store only for opt-in backup and restore operations."""
        store = self._mount_store if use_mounts else None
        if use_mounts and store is None:
            raise FailedPreconditionError("Live context handling requires a configured mount store")
        return await operation(*args, mount_store=store, **kwargs)

    def set_account_manager(self, manager) -> None:
        """Bind the configured registry; embedded/dev deployments may have none."""
        self._account_manager = manager

    async def _capture_account(self, ctx: RequestContext):
        if self._account_manager is None:
            raise FailedPreconditionError("Account backup requires a configured account store")
        return await capture_account_snapshot(self._account_manager, ctx)

    def set_viking_fs(self, viking_fs: VikingFS) -> None:
        """Set VikingFS instance (for deferred initialization)."""
        self._viking_fs = viking_fs

    async def _restore_archive(self, operation, *args, **kwargs):
        """Map ZIP errors from manifest inspection and payload validation alike."""
        try:
            return await self._mount_operation(operation, *args, **kwargs)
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
        include_acl: bool = False,
        *,
        include_live_context: bool = False,
    ) -> str:
        """Back up the current account as a single restore-only .ovpack file."""
        maintenance_ctx = self._account_maintenance_ctx(ctx)
        normalize_backup_type(backup_type)
        if backup_type == "account" and include_vectors:
            raise InvalidArgumentError("include_vectors is not valid for type account")
        if backup_type == "account" and include_live_context:
            raise InvalidArgumentError("include_live_context is not valid for type account")
        if backup_type == "account" and include_acl:
            raise InvalidArgumentError("include_acl is not valid for type account")
        viking_fs = None if backup_type == "account" else self._ensure_initialized()
        snapshot = await self._capture_account(ctx) if backup_type == "account" else None
        return await self._mount_operation(
            local_backup_ovpack,
            viking_fs,
            to,
            use_mounts=include_live_context,
            ctx=maintenance_ctx,
            vector_store=self._vector_store,
            vector_config_resolver=self._vector_config_resolver,
            include_vectors=bool(include_vectors),
            max_single_file_bytes=self.max_single_file_bytes,
            backup_type=backup_type,
            account_snapshot=snapshot,
            include_acl=include_acl,
        )

    async def backup_ovpack_bundle(
        self,
        ctx: RequestContext,
        *,
        max_part_size: Optional[int] = None,
        include_vectors: bool | None = None,
        backup_type: str = "data",
        include_live_context: bool = False,
        include_acl: bool = False,
        on_part_ready: Callable[[dict[str, Any], str], Awaitable[None]] | None = None,
        output_dir: str | None = None,
    ) -> dict[str, Any]:
        """Back up the current account as a multi-part OVPack v3 bundle."""
        maintenance_ctx = self._account_maintenance_ctx(ctx)
        normalize_backup_type(backup_type)
        if backup_type == "account" and include_vectors:
            raise InvalidArgumentError("include_vectors is not valid for type account")
        if backup_type == "account" and include_live_context:
            raise InvalidArgumentError("include_live_context is not valid for type account")
        if backup_type == "account" and include_acl:
            raise InvalidArgumentError("include_acl is not valid for type account")
        viking_fs = None if backup_type == "account" else self._ensure_initialized()
        snapshot = await self._capture_account(ctx) if backup_type == "account" else None
        return await self._mount_operation(
            local_backup_ovpack_bundle,
            viking_fs,
            use_mounts=include_live_context,
            ctx=maintenance_ctx,
            max_part_size=max_part_size or self.default_part_size_bytes,
            vector_store=self._vector_store,
            vector_config_resolver=self._vector_config_resolver,
            include_vectors=bool(include_vectors),
            on_part_ready=on_part_ready,
            output_dir=output_dir,
            backup_type=backup_type,
            account_snapshot=snapshot,
            include_acl=include_acl,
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
        acl_mode: Optional[str] = None,
        *,
        backup_type: str | None = None,
        restore_live_context: bool = False,
    ) -> str:
        """Restore a single backup .ovpack file to its original public scope roots."""
        maintenance_ctx = self._account_maintenance_ctx(ctx)
        return await self._restore_archive(
            local_restore_ovpack,
            self._viking_fs,
            file_path,
            use_mounts=restore_live_context,
            ctx=maintenance_ctx,
            on_conflict=on_conflict,
            vector_mode=vector_mode,
            acl_mode=acl_mode,
            vector_store=self._vector_store,
            vector_config_resolver=self._vector_config_resolver,
            on_write=on_write,
            account_manager=self._account_manager,
            account_ctx=ctx,
            backup_type=backup_type,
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
        acl_mode: Optional[str] = None,
        backup_type: str | None = None,
        restore_live_context: bool = False,
    ) -> str:
        """Restore a multi-part backup OVPack v3 bundle to its original public scope roots."""
        maintenance_ctx = self._account_maintenance_ctx(ctx)
        return await self._restore_archive(
            local_restore_ovpack_bundle,
            self._viking_fs,
            manifest_path,
            use_mounts=restore_live_context,
            ctx=maintenance_ctx,
            resolve_part=resolve_part,
            expected_part_count=expected_part_count,
            on_conflict=on_conflict,
            vector_mode=vector_mode,
            acl_mode=acl_mode,
            vector_store=self._vector_store,
            vector_config_resolver=self._vector_config_resolver,
            on_write=on_write,
            account_manager=self._account_manager,
            account_ctx=ctx,
            backup_type=backup_type,
        )
