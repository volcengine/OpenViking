# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Pack endpoints for OpenViking HTTP Server."""

import os
import shutil
import tempfile
from typing import Literal, Optional
from urllib.parse import quote

import anyio
from fastapi import APIRouter, Depends, File, Form, Request, UploadFile
from fastapi.responses import FileResponse, StreamingResponse
from fastapi.responses import Response as FastAPIResponse
from pydantic import BaseModel, ConfigDict
from starlette.background import BackgroundTask

from openviking.core.path_variables import resolve_path_variables
from openviking.core.uri_validation import validate_request_viking_uri
from openviking.server.auth import (
    get_api_key_manager_or_raise,
    get_request_context,
    require_auth_role,
    require_auth_root_or_admin,
)
from openviking.server.dependencies import get_service
from openviking.server.error_mapping import map_exception
from openviking.server.identity import RequestContext, Role
from openviking.server.models import Response
from openviking.server.temp_upload_store import ResolvedTempUpload, TempUploadStore
from openviking.service.pack_tasks import build_store_part_resolver
from openviking.storage.ovpack.format import normalize_max_part_size
from openviking.storage.ovpack.full_dump import FullDump, _disk
from openviking.storage.ovpack.full_dump_archive import (
    extract_full_dump_archive,
    write_full_dump_archive,
)
from openviking_cli.exceptions import (
    InvalidArgumentError,
    PermissionDeniedError,
)

router = APIRouter(prefix="/api/v1/pack", tags=["pack"])


class FullDumpBackupRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    include_vectors: bool = True
    max_part_size: Optional[int] = None


class FullDumpRestoreRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    temp_file_id: str
    maintenance: Literal[True]


def _full_dump() -> FullDump:
    service = get_service()
    return FullDump(service.pack, service.runtime_config_manager, service.mcps)


async def _cleanup_full_dump(
    directory: Optional[str], resolved: Optional[ResolvedTempUpload] = None
) -> None:
    # Finish staging and shared-download cleanup before propagating request cancellation.
    with anyio.CancelScope(shield=True):
        try:
            if directory is not None:
                await _disk(shutil.rmtree, directory)
        finally:
            if resolved is not None:
                await resolved.cleanup()


class _FullDumpFileResponse(FileResponse):
    """Own staging until streaming finishes, fails or the client disconnects."""

    def __init__(self, path: str, directory: str):
        super().__init__(path, media_type="application/zip", filename="openviking-full-dump.zip")
        self._directory = directory

    async def __call__(self, scope, receive, send):
        # Stream bytes here rather than handing a temporary pathname to a server
        # extension that might consume it after our response lifetime.
        scope = {
            **scope,
            "extensions": {
                key: value
                for key, value in scope.get("extensions", {}).items()
                if key != "http.response.pathsend"
            },
        }

        async def unused_receive():
            # Only our watcher reads disconnects, across Starlette/ASGI versions.
            await anyio.sleep_forever()

        try:
            async with anyio.create_task_group() as group:

                async def watch_disconnect():
                    while True:
                        if (await receive())["type"] == "http.disconnect":
                            group.cancel_scope.cancel()
                            return

                group.start_soon(watch_disconnect)
                await super().__call__(scope, unused_receive, send)
                group.cancel_scope.cancel()
        finally:
            await _cleanup_full_dump(self._directory)


@router.post("/full-dump/backup")
@require_auth_role(Role.ROOT)
async def backup_full_dump(
    request: Request,
    body: FullDumpBackupRequest,
    ctx: RequestContext = Depends(get_request_context),
):
    """Download all registered accounts as a stored ZIP. Quiesce writers first."""
    limit = normalize_max_part_size(body.max_part_size)
    directory = await _disk(tempfile.mkdtemp, prefix="openviking-full-dump-")
    dump_path = os.path.join(directory, "dump")
    archive_path = os.path.join(directory, "full-dump.zip")
    try:
        await _full_dump().backup(
            dump_path, ctx, include_vectors=body.include_vectors, max_part_size=limit
        )
        await _disk(write_full_dump_archive, dump_path, archive_path)
        # The ZIP is complete and closed. Keep only it during the download.
        await _disk(shutil.rmtree, dump_path)
        return _FullDumpFileResponse(archive_path, directory)
    except BaseException:
        await _cleanup_full_dump(directory)
        raise


@router.post("/full-dump/upload")
@require_auth_role(Role.ROOT)
async def upload_full_dump(
    request: Request,
    file: UploadFile = File(...),
    upload_mode: Optional[Literal["local", "shared"]] = Form(None),
    ctx: RequestContext = Depends(get_request_context),
):
    """Upload a full dump ZIP using the configured temporary upload store."""
    config = request.app.state.config
    store = TempUploadStore.build(config)
    temp_file_id = await store.save_upload(
        file, upload_mode or config.temp_upload.default_mode, ctx
    )
    return Response(status="ok", result={"temp_file_id": temp_file_id})


@router.post("/full-dump/restore")
@require_auth_role(Role.ROOT)
async def restore_full_dump(
    request: Request,
    body: FullDumpRestoreRequest,
    ctx: RequestContext = Depends(get_request_context),
):
    """Restore every saved account. maintenance=True asserts writers are stopped."""
    if not body.temp_file_id.strip():
        raise InvalidArgumentError("temp_file_id must be a non-empty string")
    store = TempUploadStore.build(request.app.state.config)
    resolved = await store.resolve_for_consume(body.temp_file_id, ctx)
    directory = None
    try:
        directory = await _disk(tempfile.mkdtemp, prefix="openviking-full-restore-")
        await _disk(extract_full_dump_archive, resolved.local_path, directory)
        await _full_dump().restore(directory, ctx, maintenance=True)
        return Response(status="ok", result={"restored": True})
    finally:
        await _cleanup_full_dump(directory, resolved)


class ExportRequest(BaseModel):
    """Request model for export."""

    model_config = ConfigDict(extra="forbid")

    uri: str
    include_vectors: bool = False
    wait: bool = True
    max_part_size: Optional[int] = None


class BackupRequest(BaseModel):
    """Request model for backup export."""

    model_config = ConfigDict(extra="forbid")

    include_vectors: bool = False
    wait: bool = True
    max_part_size: Optional[int] = None


class ImportRequest(BaseModel):
    """Request model for import.

    Provide either ``temp_file_id`` (single-file .ovpack) or
    ``manifest_temp_file_id`` with ``part_temp_file_ids`` (multi-part v3 bundle).
    """

    model_config = ConfigDict(extra="forbid")

    temp_file_id: Optional[str] = None
    manifest_temp_file_id: Optional[str] = None
    part_temp_file_ids: Optional[list[str]] = None
    parent: str
    on_conflict: Optional[Literal["fail", "overwrite", "skip"]] = None
    vector_mode: Optional[Literal["auto", "recompute", "require"]] = None
    wait: bool = True


class RestoreRequest(BaseModel):
    """Request model for backup restore."""

    model_config = ConfigDict(extra="forbid")

    temp_file_id: Optional[str] = None
    manifest_temp_file_id: Optional[str] = None
    part_temp_file_ids: Optional[list[str]] = None
    on_conflict: Optional[Literal["fail", "overwrite", "skip"]] = None
    vector_mode: Optional[Literal["auto", "recompute", "require"]] = None
    wait: bool = True


def _validate_pack_upload_input(body: ImportRequest | RestoreRequest) -> bool:
    """Validate single-file vs multi-part upload fields; returns True for multi-part."""
    has_single = body.temp_file_id is not None
    has_manifest = body.manifest_temp_file_id is not None
    has_parts = body.part_temp_file_ids is not None

    if has_single and not has_manifest and not has_parts:
        if not body.temp_file_id or not body.temp_file_id.strip():
            raise InvalidArgumentError("temp_file_id must be a non-empty string.")
        return False

    if not has_single and has_manifest and has_parts:
        if not body.manifest_temp_file_id or not body.manifest_temp_file_id.strip():
            raise InvalidArgumentError("manifest_temp_file_id must be a non-empty string.")
        if not body.part_temp_file_ids or any(
            not isinstance(item, str) or not item.strip() for item in body.part_temp_file_ids
        ):
            raise InvalidArgumentError(
                "part_temp_file_ids must be a non-empty list of temp_file_id strings."
            )
        return True

    raise InvalidArgumentError(
        "Provide either temp_file_id or both manifest_temp_file_id and part_temp_file_ids."
    )


async def _require_single_admin_account(request: Request, ctx: RequestContext) -> None:
    """Restrict backup/restore endpoints to accounts with a single active admin."""
    manager = get_api_key_manager_or_raise(request)
    account = await manager.get_account(ctx.account_id)
    if account is None or account.get("user_count") != 1:
        raise PermissionDeniedError(
            "OVPack backup and restore are not supported for multi-user accounts"
        )
    if ctx.role != Role.ROOT:
        user = await manager.get_user_membership(ctx.account_id, ctx.user.user_id)
        if user is None or user.get("role") != Role.ADMIN:
            raise PermissionDeniedError(
                "OVPack backup and restore are not supported for multi-user accounts"
            )


@router.post("/export")
@require_auth_role(Role.ROOT, Role.ADMIN, Role.USER)
async def export_ovpack(
    request: Request,
    body: ExportRequest,
    ctx: RequestContext = Depends(get_request_context),
):
    """Export context as a single .ovpack stream or multi-part OVPack bundle."""
    service = get_service()

    uri = validate_request_viking_uri(resolve_path_variables(body.uri), ctx)
    max_part_size = normalize_max_part_size(body.max_part_size)
    if max_part_size is not None:
        args = {
            "uri": uri,
            "include_vectors": body.include_vectors,
            "max_part_size": max_part_size,
        }
        if not body.wait:
            result = await service.pack_tasks.submit("export", args, ctx)
            return Response(status="ok", result=result)
        result = await service.pack_tasks.run_archive_sync("export", args, ctx)
        return Response(status="ok", result=result)

    if not body.wait:
        result = await service.pack_tasks.submit(
            "export", {"uri": uri, "include_vectors": body.include_vectors}, ctx
        )
        return Response(status="ok", result=result)

    temp_dir = tempfile.gettempdir()
    temp_file = os.path.join(temp_dir, f"export_{os.urandom(16).hex()}.ovpack")

    try:
        await service.pack.export_ovpack(
            uri,
            temp_file,
            ctx=ctx,
            include_vectors=body.include_vectors,
        )

        base_name = uri.strip().rstrip("/").split("/")[-1]
        if not base_name:
            base_name = "export"
        filename = f"{base_name}.ovpack"

        def cleanup():
            if os.path.exists(temp_file):
                os.unlink(temp_file)

        return FileResponse(
            path=temp_file,
            media_type="application/zip",
            filename=filename,
            background=BackgroundTask(cleanup),
        )
    except Exception as exc:
        if os.path.exists(temp_file):
            os.unlink(temp_file)
        mapped = map_exception(exc, resource=uri, resource_type="resource")
        if mapped is not None:
            raise mapped from exc
        raise


@router.post("/backup")
@require_auth_root_or_admin
async def backup_ovpack(
    request: Request,
    body: BackupRequest | None = None,
    ctx: RequestContext = Depends(get_request_context),
):
    """Back up the current account as a single .ovpack stream or multi-part OVPack bundle."""
    await _require_single_admin_account(request, ctx)
    service = get_service()
    include_vectors = bool(body.include_vectors) if body is not None else False
    wait = body.wait if body is not None else True
    max_part_size = normalize_max_part_size(body.max_part_size) if body is not None else None

    if max_part_size is not None:
        args = {
            "include_vectors": include_vectors,
            "max_part_size": max_part_size,
        }
        if not wait:
            result = await service.pack_tasks.submit("backup", args, ctx)
            return Response(status="ok", result=result)
        result = await service.pack_tasks.run_archive_sync("backup", args, ctx)
        return Response(status="ok", result=result)

    if not wait:
        result = await service.pack_tasks.submit(
            "backup", {"include_vectors": include_vectors}, ctx
        )
        return Response(status="ok", result=result)

    temp_dir = tempfile.gettempdir()
    temp_file = os.path.join(temp_dir, f"backup_{os.urandom(16).hex()}.ovpack")

    try:
        await service.pack.backup_ovpack(
            temp_file,
            ctx=ctx,
            include_vectors=include_vectors,
        )

        def cleanup():
            if os.path.exists(temp_file):
                os.unlink(temp_file)

        return FileResponse(
            path=temp_file,
            media_type="application/zip",
            filename="openviking-backup.ovpack",
            background=BackgroundTask(cleanup),
        )
    except Exception as exc:
        if os.path.exists(temp_file):
            os.unlink(temp_file)
        mapped = map_exception(exc, resource="viking://", resource_type="resource")
        if mapped is not None:
            raise mapped from exc
        raise


@router.post("/import")
@require_auth_role(Role.ROOT, Role.ADMIN, Role.USER)
async def import_ovpack(
    request: Request,
    body: ImportRequest,
    ctx: RequestContext = Depends(get_request_context),
):
    """Import single .ovpack file or multi-part OVPack bundle."""
    service = get_service()
    store = TempUploadStore.build(request.app.state.config)

    is_bundle = _validate_pack_upload_input(body)
    parent = validate_request_viking_uri(
        resolve_path_variables(body.parent), ctx, field_name="parent"
    )
    if not body.wait:
        args = body.model_dump(exclude={"wait"}, exclude_none=True)
        args["parent"] = parent
        result = await service.pack_tasks.submit("import", args, ctx)
        return Response(status="ok", result=result)

    if is_bundle:
        assert body.manifest_temp_file_id is not None
        assert body.part_temp_file_ids is not None
        manifest_resolved = await store.resolve_for_consume(body.manifest_temp_file_id, ctx)
        try:
            part_resolver = build_store_part_resolver(store, body.part_temp_file_ids, ctx)
            result = await service.pack.import_ovpack_bundle(
                manifest_resolved.local_path,
                parent,
                ctx=ctx,
                resolve_part=part_resolver,
                expected_part_count=len(body.part_temp_file_ids),
                on_conflict=body.on_conflict,
                vector_mode=body.vector_mode,
            )
        finally:
            await manifest_resolved.cleanup()
        return Response(status="ok", result={"uri": result})

    assert body.temp_file_id is not None
    resolved = await store.resolve_for_consume(body.temp_file_id, ctx)
    try:
        result = await service.pack.import_ovpack(
            resolved.local_path,
            parent,
            ctx=ctx,
            on_conflict=body.on_conflict,
            vector_mode=body.vector_mode,
        )
    finally:
        await resolved.cleanup()

    return Response(status="ok", result={"uri": result})


@router.post("/restore")
@require_auth_root_or_admin
async def restore_ovpack(
    request: Request,
    body: RestoreRequest,
    ctx: RequestContext = Depends(get_request_context),
):
    """Restore single backup .ovpack file or multi-part backup OVPack bundle."""
    await _require_single_admin_account(request, ctx)
    service = get_service()
    is_bundle = _validate_pack_upload_input(body)
    if not body.wait:
        args = body.model_dump(exclude={"wait"}, exclude_none=True)
        args["backup_type"] = "data"
        result = await service.pack_tasks.submit("restore", args, ctx)
        return Response(status="ok", result=result)

    store = TempUploadStore.build(request.app.state.config)
    if is_bundle:
        assert body.manifest_temp_file_id is not None
        assert body.part_temp_file_ids is not None
        manifest_resolved = await store.resolve_for_consume(body.manifest_temp_file_id, ctx)
        try:
            part_resolver = build_store_part_resolver(store, body.part_temp_file_ids, ctx)
            result = await service.pack.restore_ovpack_bundle(
                manifest_resolved.local_path,
                ctx=ctx,
                resolve_part=part_resolver,
                expected_part_count=len(body.part_temp_file_ids),
                on_conflict=body.on_conflict,
                vector_mode=body.vector_mode,
                backup_type="data",
            )
        finally:
            await manifest_resolved.cleanup()
        return Response(status="ok", result={"uri": result})

    assert body.temp_file_id is not None
    resolved = await store.resolve_for_consume(body.temp_file_id, ctx)
    try:
        result = await service.pack.restore_ovpack(
            resolved.local_path,
            ctx=ctx,
            on_conflict=body.on_conflict,
            vector_mode=body.vector_mode,
            backup_type="data",
        )
    finally:
        await resolved.cleanup()

    return Response(status="ok", result={"uri": result})


@router.get("/download/{task_id}")
@require_auth_role(Role.ROOT, Role.ADMIN, Role.USER)
async def download_ovpack(
    request: Request, task_id: str, ctx: RequestContext = Depends(get_request_context)
):
    filename, size, stream = await get_service().pack_tasks.download(task_id, ctx)
    return StreamingResponse(
        stream,
        media_type="application/zip",
        headers={
            "Content-Disposition": f"attachment; filename*=UTF-8''{quote(filename, safe='')}",
            "Content-Length": str(size),
        },
    )


@router.get("/download/{task_id}/manifest")
@require_auth_role(Role.ROOT, Role.ADMIN, Role.USER)
async def download_ovpack_manifest(
    request: Request, task_id: str, ctx: RequestContext = Depends(get_request_context)
):
    filename, size, data = await get_service().pack_tasks.download_manifest(task_id, ctx)
    return FastAPIResponse(
        content=data,
        media_type="application/json",
        headers={
            "Content-Disposition": f"attachment; filename*=UTF-8''{quote(filename, safe='')}",
            "Content-Length": str(size),
        },
    )


@router.get("/download/{task_id}/parts/{part_index}")
@require_auth_role(Role.ROOT, Role.ADMIN, Role.USER)
async def download_ovpack_part(
    request: Request,
    task_id: str,
    part_index: int,
    ctx: RequestContext = Depends(get_request_context),
):
    filename, size, stream = await get_service().pack_tasks.download_part(task_id, part_index, ctx)
    return StreamingResponse(
        stream,
        media_type="application/zip",
        headers={
            "Content-Disposition": f"attachment; filename*=UTF-8''{quote(filename, safe='')}",
            "Content-Length": str(size),
        },
    )
