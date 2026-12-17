# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Resource endpoints for OpenViking HTTP Server."""

from typing import Any, Dict, Literal, Optional
from urllib.parse import unquote

from fastapi import APIRouter, Depends, HTTPException, Query, Request, UploadFile
from fastapi.exceptions import RequestValidationError
from pydantic import BaseModel, ConfigDict, Field, StrictBool, ValidationError, model_validator
from starlette.datastructures import UploadFile as StarletteUploadFile
from starlette.exceptions import HTTPException as StarletteHTTPException

from openviking.core.path_variables import resolve_path_variables
from openviking.core.uri_validation import validate_content_target_uri, validate_request_viking_uri
from openviking.server.auth import get_request_context, get_upload_request_context
from openviking.server.dependencies import get_service
from openviking.server.identity import RequestContext
from openviking.server.resource_ingest import (
    AddResourceRequest,
    ingest_resource_request,
    ingest_temp_upload,
)
from openviking.server.responses import response_from_result
from openviking.server.routers.filesystem import CpRequest, MvRequest
from openviking.server.routers.filesystem import cp as copy_filesystem_entry
from openviking.server.routers.filesystem import mv as move_filesystem_entry
from openviking.server.routers.filesystem import rm as remove_filesystem_entry
from openviking.server.skill_ingest import ingest_temp_upload_skill, install_skills
from openviking.server.telemetry import run_operation
from openviking.server.temp_upload_store import TempUploadStore
from openviking.telemetry import TelemetryRequest
from openviking_cli.exceptions import InvalidArgumentError, PermissionDeniedError

router = APIRouter(prefix="/api/v1", tags=["resources"])

_SHARED_RESOURCES_ROOT = "viking://resources"


def _validate_shared_resource_uri(
    uri: str,
    ctx: RequestContext,
    *,
    field_name: str = "uri",
) -> str:
    resolved = validate_request_viking_uri(
        resolve_path_variables(uri), ctx, field_name=field_name
    ).rstrip("/")
    decoded_segments = unquote(resolved).replace("\\", "/").split("/")
    if not resolved.startswith(f"{_SHARED_RESOURCES_ROOT}/") or any(
        segment in {".", ".."} for segment in decoded_segments
    ):
        raise InvalidArgumentError(
            "Only children of viking://resources/ are allowed for this operation"
        )
    return resolved


@router.post("/resources/cp")
async def copy_resource(
    request: CpRequest,
    _ctx: RequestContext = Depends(get_request_context),
):
    """Copy a shared resource to another location in the shared subtree."""
    from_uri = _validate_shared_resource_uri(request.from_uri, _ctx, field_name="from_uri")
    to_uri = _validate_shared_resource_uri(request.to_uri, _ctx, field_name="to_uri")
    return await copy_filesystem_entry(
        CpRequest(from_uri=from_uri, to_uri=to_uri, recursive=request.recursive),
        _ctx=_ctx,
    )


@router.post("/resources/mv")
async def move_resource(
    request: MvRequest,
    _ctx: RequestContext = Depends(get_request_context),
):
    """Rename or move a shared resource within the shared subtree."""
    from_uri = _validate_shared_resource_uri(request.from_uri, _ctx, field_name="from_uri")
    to_uri = _validate_shared_resource_uri(request.to_uri, _ctx, field_name="to_uri")
    return await move_filesystem_entry(
        MvRequest(from_uri=from_uri, to_uri=to_uri),
        _ctx=_ctx,
    )


@router.delete("/resources")
async def delete_resource(
    uri: str = Query(..., description="URI below viking://resources/"),
    recursive: bool = Query(False, description="Remove a directory recursively"),
    wait: bool = Query(True, description="Confirm that the deletion task has completed"),
    _ctx: RequestContext = Depends(get_request_context),
):
    """Delete one shared resource without exposing general filesystem deletion."""
    resolved = _validate_shared_resource_uri(uri, _ctx)
    # FSService enforces MANAGE ACL, removes vectors, refreshes parent semantic
    # metadata and synchronizes watches. Its tracked fs_rm task keeps the same
    # asynchronous semantics when wait=false.
    return await remove_filesystem_entry(
        uri=resolved,
        recursive=recursive,
        wait=wait,
        _ctx=_ctx,
    )


class AddSkillRequest(BaseModel):
    """Request model for add_skill.

    Attributes:
        data: Git skill URL, inline skill content, or structured skill data.
            HTTP requests do not treat strings as host filesystem paths.
        temp_file_id: Temporary upload id returned by /api/v1/resources/temp_upload.
        wait: Whether to wait for skill processing to complete.
    """

    model_config = ConfigDict(extra="forbid")

    data: Any = None
    temp_file_id: Optional[str] = None
    skills: list[str] = Field(default_factory=list)
    as_item: StrictBool = False
    list_only: bool = False
    wait: bool = False
    timeout: float | None = Field(
        default=None,
        deprecated=True,
        description="Deprecated compatibility parameter; accepted and ignored.",
    )
    source_metadata: Optional[Dict[str, Any]] = None
    target_uri: Optional[str] = None
    telemetry: TelemetryRequest = False

    @model_validator(mode="after")
    def check_data_or_temp_file_id(self):
        if self.data is None and not self.temp_file_id:
            raise ValueError("Either 'data' or 'temp_file_id' must be provided")
        return self


class TempUploadForm(BaseModel):
    file: UploadFile
    telemetry: bool = False
    upload_mode: Optional[Literal["local", "shared"]] = None
    purpose: Optional[Literal["full_dump"]] = None


@router.post(
    "/resources/temp_upload",
    openapi_extra={
        "requestBody": {
            "required": True,
            "content": {"multipart/form-data": {"schema": TempUploadForm.model_json_schema()}},
        }
    },
)
async def temp_upload(
    request: Request,
    _ctx: RequestContext = Depends(get_upload_request_context),
):
    """Upload a temporary file for add_resource or import_ovpack.

    Two auth layers (see :func:`get_upload_request_context`): with an API key the file is
    stored and its ``temp_file_id`` returned (used by the CLI and ``import_ovpack``). With a
    signed ``?token=`` — minted by the MCP ``add_resource`` tool for local-file paths — the
    server additionally finishes ingestion in-request: it resolves the upload, calls
    ``add_resource`` with the token-bound ``to``/``reason``, and returns the final result, so
    the agent never needs a second call. Tokens minted by the MCP ``add_skill`` tool install
    the upload as skills instead. The ``?token=`` query param is consumed by the auth
    dependency.
    """
    # Declaring File/Form parameters would make FastAPI parse before running auth.
    try:
        form = await request.form()
    except StarletteHTTPException:
        raise
    except Exception as exc:
        raise HTTPException(status_code=400, detail="There was an error parsing the body") from exc
    try:
        if getattr(request.state, "require_full_dump_upload", False) and (
            form.get("purpose") != "full_dump" or form.get("upload_mode") != "shared"
        ):
            raise PermissionDeniedError("ROOT API keys require an explicit shared full dump upload")
        values = {}
        for name in TempUploadForm.model_fields:
            value = form.get(name)
            if value is None or value == "":
                continue
            if isinstance(value, StarletteUploadFile) and value.filename == "" and value.size == 0:
                continue
            values[name] = value
        try:
            upload = TempUploadForm.model_validate(values)
        except ValidationError as exc:
            errors = [
                {**error, "loc": ("body", *error["loc"])}
                for error in exc.errors(
                    include_url=False, include_input=False, include_context=False
                )
            ]
            raise RequestValidationError(errors) from exc
        return await _save_temp_upload(request, upload, _ctx)
    finally:
        await form.close()


async def _save_temp_upload(request: Request, upload: TempUploadForm, _ctx: RequestContext):
    file, telemetry, upload_mode, purpose = (
        upload.file,
        upload.telemetry,
        upload.upload_mode,
        upload.purpose,
    )
    signed = getattr(request.state, "signed_upload", None)
    effective_upload_mode = upload_mode or request.app.state.config.temp_upload.default_mode

    async def _upload() -> dict[str, Any]:
        if purpose == "full_dump":
            if signed is not None or effective_upload_mode != "shared":
                raise PermissionDeniedError("Full dump requires an authenticated shared upload")
            temp_file_id = await get_service().pack_tasks.upload_full_file(file, _ctx)
            return {"temp_file_id": temp_file_id}
        store = TempUploadStore.build(request.app.state.config)
        temp_file_id = await store.save_upload(file, effective_upload_mode, _ctx)
        if signed is None:
            return {"temp_file_id": temp_file_id}
        if signed.kind == "skill":
            return await ingest_temp_upload_skill(
                store,
                temp_file_id,
                _ctx,
                target_uri=signed.skill_target_uri,
                names=signed.skill_names,
                list_only=signed.list_only,
                source_type="mcp",
                request_id=getattr(request.state, "request_id", None),
            )
        return await ingest_temp_upload(
            store,
            temp_file_id,
            _ctx,
            to=signed.to,
            parent=signed.parent,
            reason=signed.reason,
            processing_mode=signed.processing_mode,
            tags=signed.tags,
            tag_mode=signed.tag_mode,
            parse_mode=signed.parse_mode,
            acl=signed.acl,
            as_item=signed.as_item,
            **({"item_attrs": signed.item_attrs} if signed.item_attrs is not None else {}),
        )

    try:
        execution = await run_operation(
            operation="resources.temp_upload",
            telemetry=telemetry,
            fn=_upload,
        )
    except InvalidArgumentError as exc:
        if signed is None:
            raise
        # save_upload raises InvalidArgumentError for both bad mode and oversize. The signed
        # route mapped oversize to 413 and the rest to 400 before the routes merged; preserve
        # that contract for the token path.
        msg = str(exc)
        status = 413 if "exceeds size limit" in msg else 400
        raise HTTPException(status_code=status, detail=msg) from exc
    return response_from_result(execution.result, telemetry=execution.telemetry)


@router.post("/resources")
async def add_resource(
    http_request: Request,
    request: AddResourceRequest,
    _ctx: RequestContext = Depends(get_request_context),
):
    """Add resource to OpenViking.

    Native Watches exclusively own their resolved target among native Watches, even
    while paused. Connector Watches may share targets with any Watch; repeating
    a source and target creates another independent task. Re-importing never updates
    or resumes a Watch: use PATCH /api/v1/watches/{task_id}, or delete it first.
    URI lookups return 409 for multiple accessible Watches; address them by task_id.
    Connector Watches are visible before the initial import and held by the scheduler
    until that import records its result.
    """
    service = get_service()
    app = getattr(http_request, "app", None)
    state = getattr(app, "state", None)
    config = getattr(state, "config", None)

    async def _add() -> dict[str, Any]:
        return await ingest_resource_request(
            request,
            _ctx,
            resources=service.resources,
            config=config,
            wait=request.wait,
            internal_task=request.internal_task,
        )

    execution = await run_operation(
        operation="resources.add_resource",
        telemetry=request.telemetry,
        fn=_add,
    )
    return response_from_result(execution.result, telemetry=execution.telemetry)


@router.post("/skills")
async def add_skill(
    http_request: Request,
    request: AddSkillRequest,
    _ctx: RequestContext = Depends(get_request_context),
):
    """Add skill to OpenViking."""
    target_uri = resolve_path_variables(request.target_uri).strip() if request.target_uri else ""
    if target_uri:
        target_uri = validate_content_target_uri(
            target_uri,
            _ctx,
            kind="skill",
            field_name="target_uri",
        )
    data = request.data
    allow_local_path_resolution = False
    resolved = None
    source_metadata = request.source_metadata or {
        "type": "api",
        "source": "inline_content",
        "operation": "add",
    }
    if request.temp_file_id:
        store = TempUploadStore.build(http_request.app.state.config)
        resolved = await store.resolve_for_consume(request.temp_file_id, _ctx)
        data = resolved.local_path
        allow_local_path_resolution = True
        if request.source_metadata is None:
            source_metadata = {
                "type": "api",
                "source": "temp_upload",
                "operation": "add",
                "upload_mode": resolved.mode,
            }
        if resolved.original_filename and request.source_metadata is None:
            source_metadata["original_filename"] = resolved.original_filename

    source_path_hint = resolved.original_filename if resolved else None

    async def _add() -> dict[str, Any]:
        try:
            return await install_skills(
                data,
                _ctx,
                names=request.skills,
                list_only=request.list_only,
                as_item=request.as_item,
                wait=request.wait,
                target_uri=target_uri,
                source_metadata=source_metadata,
                allow_local_path_resolution=allow_local_path_resolution,
                source_path_hint=source_path_hint,
                telemetry=request.telemetry,
                request_id=getattr(http_request.state, "request_id", None),
            )
        finally:
            if resolved:
                await resolved.cleanup()

    execution = await run_operation(
        operation="resources.add_skill",
        telemetry=request.telemetry,
        fn=_add,
    )
    return response_from_result(execution.result, telemetry=execution.telemetry)
