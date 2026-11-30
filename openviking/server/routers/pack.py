# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Pack endpoints for OpenViking HTTP Server."""

import os
import re
import tempfile
from typing import Annotated, Literal, Optional
from urllib.parse import quote

from fastapi import APIRouter, Depends, Header, Request
from fastapi.responses import FileResponse, StreamingResponse
from fastapi.responses import Response as HTTPResponse
from pydantic import BaseModel, ConfigDict, Field
from starlette.background import BackgroundTask

from openviking.core.path_variables import resolve_path_variables
from openviking.core.uri_validation import validate_request_viking_uri
from openviking.server.auth import (
    get_request_context,
    require_auth_role,
    require_auth_root_or_admin,
)
from openviking.server.dependencies import get_service
from openviking.server.error_mapping import map_exception
from openviking.server.identity import RequestContext, Role
from openviking.server.models import Response
from openviking.server.temp_upload_store import TempUploadStore

router = APIRouter(prefix="/api/v1/pack", tags=["pack"])
_SHA256_PATTERN = "^[0-9a-fA-F]{64}$"


class ExportRequest(BaseModel):
    """Request model for export."""

    model_config = ConfigDict(extra="forbid")

    uri: str
    include_vectors: bool = False
    wait: bool = True


class BackupRequest(BaseModel):
    """Request model for backup export."""

    model_config = ConfigDict(extra="forbid")

    include_vectors: bool = False
    wait: bool = True


class ImportRequest(BaseModel):
    """Request model for import.

    Attributes:
        temp_file_id: Temporary upload id returned by /api/v1/resources/temp_upload.
        parent: Parent URI under which the imported pack will be placed.
        on_conflict: Conflict policy: fail, overwrite, or skip.
    """

    model_config = ConfigDict(extra="forbid")

    temp_file_id: str
    parent: str
    on_conflict: Optional[Literal["fail", "overwrite", "skip"]] = None
    vector_mode: Optional[Literal["auto", "recompute", "require"]] = None
    wait: bool = True


class RestoreRequest(BaseModel):
    """Request model for backup restore."""

    model_config = ConfigDict(extra="forbid")

    temp_file_id: str
    on_conflict: Optional[Literal["fail", "overwrite", "skip"]] = None
    vector_mode: Optional[Literal["auto", "recompute", "require"]] = None
    wait: bool = True


class PackUploadRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    filename: str = Field(min_length=1, max_length=255)
    size: int = Field(gt=0)
    sha256: str = Field(pattern=_SHA256_PATTERN)


@router.post("/uploads")
@require_auth_role(Role.ROOT, Role.ADMIN, Role.USER)
async def create_pack_upload(
    request: Request, body: PackUploadRequest, ctx: RequestContext = Depends(get_request_context)
):
    store = TempUploadStore.build(request.app.state.config)
    result = await store.create_pack_upload(body.filename, body.size, body.sha256.lower(), ctx)
    return Response(status="ok", result=result)


@router.get("/uploads/{upload_id}")
@require_auth_role(Role.ROOT, Role.ADMIN, Role.USER)
async def get_pack_upload(
    request: Request, upload_id: str, ctx: RequestContext = Depends(get_request_context)
):
    store = TempUploadStore.build(request.app.state.config)
    return Response(status="ok", result=await store.pack_upload_status(upload_id, ctx))


@router.put("/uploads/{upload_id}/parts/{part_number}")
@require_auth_role(Role.ROOT, Role.ADMIN, Role.USER)
async def put_pack_upload_part(
    request: Request,
    upload_id: str,
    part_number: int,
    x_content_sha256: Annotated[str, Header(pattern=_SHA256_PATTERN)],
    ctx: RequestContext = Depends(get_request_context),
):
    store = TempUploadStore.build(request.app.state.config)
    await store.put_pack_upload_part(
        upload_id, part_number, x_content_sha256.lower(), request.stream(), ctx
    )
    return Response(status="ok", result={"part_number": part_number})


@router.post("/uploads/{upload_id}/complete")
@require_auth_role(Role.ROOT, Role.ADMIN, Role.USER)
async def complete_pack_upload(
    request: Request, upload_id: str, ctx: RequestContext = Depends(get_request_context)
):
    store = TempUploadStore.build(request.app.state.config)
    temp_file_id = await store.complete_pack_upload(upload_id, ctx)
    return Response(status="ok", result={"temp_file_id": temp_file_id})


@router.post("/export")
@require_auth_role(Role.ROOT, Role.ADMIN, Role.USER)
async def export_ovpack(
    request: Request,
    body: ExportRequest,
    ctx: RequestContext = Depends(get_request_context),
):
    """Export context as .ovpack file and stream it to client."""
    service = get_service()

    # Resolve path variables
    uri = validate_request_viking_uri(resolve_path_variables(body.uri), ctx)
    if not body.wait:
        result = await service.pack_tasks.submit(
            "export", {"uri": uri, "include_vectors": body.include_vectors}, ctx
        )
        return Response(status="ok", result=result)

    # Create temp file for export
    temp_dir = tempfile.gettempdir()
    temp_file = os.path.join(temp_dir, f"export_{os.urandom(16).hex()}.ovpack")

    try:
        # Export to temp file
        await service.pack.export_ovpack(
            uri,
            temp_file,
            ctx=ctx,
            include_vectors=body.include_vectors,
        )

        # Determine filename from URI
        base_name = uri.strip().rstrip("/").split("/")[-1]
        if not base_name:
            base_name = "export"
        filename = f"{base_name}.ovpack"

        # Create background task for cleanup
        def cleanup():
            if os.path.exists(temp_file):
                os.unlink(temp_file)

        # Stream file back to client with cleanup
        return FileResponse(
            path=temp_file,
            media_type="application/zip",
            filename=filename,
            background=BackgroundTask(cleanup),
        )
    except Exception as exc:
        # Clean up temp file on error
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
    """Back up the current account as a restore-only .ovpack file."""
    service = get_service()
    if body is not None and not body.wait:
        result = await service.pack_tasks.submit(
            "backup", {"include_vectors": body.include_vectors}, ctx
        )
        return Response(status="ok", result=result)
    temp_dir = tempfile.gettempdir()
    temp_file = os.path.join(temp_dir, f"backup_{os.urandom(16).hex()}.ovpack")

    try:
        await service.pack.backup_ovpack(
            temp_file,
            ctx=ctx,
            include_vectors=bool(body.include_vectors) if body is not None else False,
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
    """Import .ovpack file."""
    service = get_service()
    store = TempUploadStore.build(request.app.state.config)

    # Validate the target before materializing the upload. A shared upload is
    # copied into the server's temp directory by resolve_for_consume(); if the
    # parent URI is rejected afterwards, that copy would never be cleaned up.
    parent = validate_request_viking_uri(
        resolve_path_variables(body.parent), ctx, field_name="parent"
    )
    if not body.wait:
        args = body.model_dump(exclude={"wait"})
        args["parent"] = parent
        result = await service.pack_tasks.submit("import", args, ctx)
        return Response(status="ok", result=result)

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
    """Restore a backup .ovpack file."""
    service = get_service()
    if not body.wait:
        result = await service.pack_tasks.submit("restore", body.model_dump(exclude={"wait"}), ctx)
        return Response(status="ok", result=result)
    store = TempUploadStore.build(request.app.state.config)
    resolved = await store.resolve_for_consume(body.temp_file_id, ctx)

    try:
        result = await service.pack.restore_ovpack(
            resolved.local_path,
            ctx=ctx,
            on_conflict=body.on_conflict,
            vector_mode=body.vector_mode,
        )
    except Exception:
        raise
    finally:
        await resolved.cleanup()

    return Response(status="ok", result={"uri": result})


def _parse_download_range(header: str, size: int) -> range | None:
    """Parse a single HTTP byte range. An empty range is unsatisfiable."""
    match = re.fullmatch(r"bytes=([0-9]*)-([0-9]*)", header.strip(), re.IGNORECASE)
    if match is None:
        return None
    first, last = match.groups()
    try:
        if first:
            start = int(first)
            if not last:
                return range(start, size)
            end = int(last)
            return range(start, min(end + 1, size)) if end >= start else None
        if last:
            return range(size - min(int(last), size), size)
    except ValueError:
        # Excessively long numbers may be rejected by the interpreter.
        return None
    return None


@router.get("/download/{task_id}")
@require_auth_role(Role.ROOT, Role.ADMIN, Role.USER)
async def download_ovpack(
    request: Request, task_id: str, ctx: RequestContext = Depends(get_request_context)
):
    archive = await get_service().pack_tasks.download(task_id, ctx)
    headers = {"Accept-Ranges": "bytes"}
    etag = f'"{archive.sha256}"' if archive.sha256 is not None else None
    if etag is not None:
        headers["ETag"] = etag

    range_header = request.headers.get("range")
    if_range = request.headers.get("if-range")
    selected = None
    if range_header is not None and (if_range is None or if_range == etag):
        selected = _parse_download_range(range_header, archive.size)

    status = 200
    start, stop = 0, archive.size
    if selected is not None:
        start, stop = selected.start, selected.stop
        if start >= stop:
            headers["Content-Range"] = f"bytes */{archive.size}"
            return HTTPResponse(status_code=416, headers=headers)
        headers["Content-Range"] = f"bytes {start}-{stop - 1}/{archive.size}"
        status = 206

    headers["Content-Disposition"] = (
        f"attachment; filename*=UTF-8''{quote(archive.filename, safe='')}"
    )
    headers["Content-Length"] = str(stop - start)
    return StreamingResponse(
        await archive.open(start, stop),
        status_code=status,
        media_type="application/zip",
        headers=headers,
    )
