# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Pack endpoints for OpenViking HTTP Server."""

import os
import tempfile
from typing import Literal, Optional
from urllib.parse import quote

from fastapi import APIRouter, Depends, File, Request, UploadFile
from fastapi.responses import FileResponse, StreamingResponse
from fastapi.responses import Response as FastAPIResponse
from pydantic import BaseModel, ConfigDict, Field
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
from openviking.server.temp_upload_store import TempUploadStore
from openviking.service.pack_tasks import build_store_part_resolver
from openviking.storage.ovpack.format import normalize_max_part_size
from openviking_cli.exceptions import (
    InvalidArgumentError,
    PermissionDeniedError,
)

router = APIRouter(prefix="/api/v1/pack", tags=["pack"])


class FullDumpBackupRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    max_part_size: Optional[int] = None


class FullDumpUpload(BaseModel):
    model_config = ConfigDict(extra="forbid")

    path: str = Field(min_length=1, max_length=1024)
    temp_file_id: str = Field(min_length=1, max_length=128)


class FullDumpRestoreRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    files: list[FullDumpUpload] = Field(min_length=1, max_length=100_000)


@router.post("/backup-full", status_code=202)
@require_auth_role(Role.ROOT)
async def backup_full_dump(
    request: Request,
    body: Optional[FullDumpBackupRequest] = None,
    ctx: RequestContext = Depends(get_request_context),
):
    result = await get_service().pack_tasks.submit(
        "backup_full", {"max_part_size": body.max_part_size if body else None}, ctx
    )
    return Response(status="ok", result=result)


@router.post("/upload-full")
@require_auth_role(Role.ROOT)
async def upload_full_dump_file(
    request: Request,
    file: UploadFile = File(...),
    ctx: RequestContext = Depends(get_request_context),
):
    # The transport path comes from the restore request, never the multipart filename.
    file.filename = "full-dump-part"
    upload_id = await get_service().pack_tasks.upload_full_file(file, ctx)
    return Response(status="ok", result={"temp_file_id": upload_id})


@router.post("/restore-full", status_code=202)
@require_auth_role(Role.ROOT)
async def restore_full_dump(
    request: Request,
    body: FullDumpRestoreRequest,
    ctx: RequestContext = Depends(get_request_context),
):
    result = await get_service().pack_tasks.submit("restore_full", body.model_dump(), ctx)
    return Response(status="ok", result=result)


@router.get("/download-full/{task_id}")
@require_auth_role(Role.ROOT)
async def download_full_dump_index(
    request: Request,
    task_id: str,
    ctx: RequestContext = Depends(get_request_context),
):
    result = await get_service().pack_tasks.full_index(task_id, ctx)
    return Response(status="ok", result=result)


@router.get("/download-full/{task_id}/{position}")
@require_auth_role(Role.ROOT)
async def download_full_dump_file(
    request: Request,
    task_id: str,
    position: int,
    ctx: RequestContext = Depends(get_request_context),
):
    size, stream = await get_service().pack_tasks.download_full_file(task_id, position, ctx)
    return StreamingResponse(
        stream, media_type="application/octet-stream", headers={"Content-Length": str(size)}
    )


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

    full: bool = False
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

    full: bool = False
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
    service = get_service()
    if body is not None and body.full:
        if ctx.role != Role.ROOT:
            raise PermissionDeniedError("Full dump requires ROOT")
        result = await service.pack_tasks.submit(
            "backup_full", {"max_part_size": body.max_part_size}, ctx
        )
        return FastAPIResponse(
            Response(status="ok", result=result).model_dump_json(),
            status_code=202,
            media_type="application/json",
        )
    await _require_single_admin_account(request, ctx)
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
    service = get_service()
    if body.full:
        if ctx.role != Role.ROOT:
            raise PermissionDeniedError("Full dump requires ROOT")
        if (
            body.temp_file_id is not None
            or body.manifest_temp_file_id is None
            or body.part_temp_file_ids is None
        ):
            raise InvalidArgumentError(
                "Full restore requires manifest_temp_file_id and part_temp_file_ids"
            )
        result = await service.pack_tasks.submit_full_restore(
            body.manifest_temp_file_id, body.part_temp_file_ids, ctx
        )
        return FastAPIResponse(
            Response(status="ok", result=result).model_dump_json(),
            status_code=202,
            media_type="application/json",
        )
    await _require_single_admin_account(request, ctx)
    is_bundle = _validate_pack_upload_input(body)
    if not body.wait:
        args = body.model_dump(exclude={"wait"}, exclude_none=True)
        args.pop("full", None)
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
    handler = get_service().pack_tasks
    index = await handler.artifact_index(task_id, ctx)
    if index is not None:
        return Response(status="ok", result=index)
    filename, size, stream = await handler.download(task_id, ctx)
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
