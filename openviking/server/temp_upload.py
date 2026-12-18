# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Shared HTTP handling for authenticated temporary uploads."""

from typing import Any, Literal, Optional

from fastapi import HTTPException, Request, UploadFile
from fastapi.exceptions import RequestValidationError
from pydantic import BaseModel, ValidationError
from starlette.datastructures import UploadFile as StarletteUploadFile
from starlette.exceptions import HTTPException as StarletteHTTPException

from openviking.server.identity import RequestContext
from openviking.server.resource_ingest import ingest_temp_upload
from openviking.server.responses import response_from_result
from openviking.server.skill_ingest import ingest_temp_upload_skill
from openviking.server.telemetry import run_operation
from openviking.server.temp_upload_store import TempUploadStore
from openviking.service.view.ingest import check_ingest
from openviking_cli.exceptions import InvalidArgumentError


class TempUploadForm(BaseModel):
    file: UploadFile
    telemetry: bool = False
    upload_mode: Optional[Literal["local", "shared"]] = None


TEMP_UPLOAD_OPENAPI = {
    "requestBody": {
        "required": True,
        "content": {"multipart/form-data": {"schema": TempUploadForm.model_json_schema()}},
    }
}


async def handle_temp_upload(request: Request, ctx: RequestContext, *, full_restore: bool = False):
    """Parse and process the upload after the calling route has authorized the request."""
    signed = getattr(request.state, "signed_upload", None)
    if signed:
        await check_ingest(
            ctx,
            to=signed.skill_target_uri if signed.kind == "skill" else signed.to,
            parent=signed.parent
            or ("viking://resources" if signed.kind != "skill" and not signed.to else ""),
            skill=signed.kind == "skill",
            list_only=signed.list_only,
        )
    # Declaring File/Form parameters would make FastAPI parse before running auth.
    try:
        form = await request.form()
    except StarletteHTTPException:
        raise
    except Exception as exc:
        raise HTTPException(status_code=400, detail="There was an error parsing the body") from exc
    try:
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
        return await _save_temp_upload(request, upload, ctx, full_restore=full_restore)
    finally:
        await form.close()


async def _save_temp_upload(
    request: Request, upload: TempUploadForm, ctx: RequestContext, *, full_restore: bool
):
    signed = getattr(request.state, "signed_upload", None)
    config = request.app.state.config
    if full_restore and upload.upload_mode not in {None, "shared"}:
        raise InvalidArgumentError("Full restore uploads require shared storage.")

    async def _upload() -> dict[str, Any]:
        store = TempUploadStore.build(config)
        if full_restore:
            temp_file_id = await store.save_full_restore_upload(upload.file, ctx)
        else:
            mode = upload.upload_mode or config.temp_upload.default_mode
            temp_file_id = await store.save_upload(upload.file, mode, ctx)
        if signed is None:
            return {"temp_file_id": temp_file_id}
        if signed.kind == "skill":
            return await ingest_temp_upload_skill(
                store,
                temp_file_id,
                ctx,
                target_uri=signed.skill_target_uri,
                names=signed.skill_names,
                list_only=signed.list_only,
                source_type="mcp",
                request_id=getattr(request.state, "request_id", None),
            )
        return await ingest_temp_upload(
            store,
            temp_file_id,
            ctx,
            to=signed.to,
            parent=signed.parent,
            pinned=bool(signed.view_name),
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
            operation="pack.full_restore.upload" if full_restore else "resources.temp_upload",
            telemetry=upload.telemetry,
            fn=_upload,
        )
    except InvalidArgumentError as exc:
        if signed is None:
            raise
        # Preserve the signed upload's 413 response for oversized files.
        msg = str(exc)
        status = 413 if "exceeds size limit" in msg else 400
        raise HTTPException(status_code=status, detail=msg) from exc
    return response_from_result(execution.result, telemetry=execution.telemetry)
