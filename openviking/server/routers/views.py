# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
import asyncio
import json

from fastapi import APIRouter, Depends, Request
from pydantic import BaseModel, ConfigDict, Field, SecretStr

from openviking.server.auth import get_request_context
from openviking.server.dependencies import get_service
from openviking.server.identity import RequestContext
from openviking.server.models import Response
from openviking.service.view.management import create_view, repository
from openviking.service.view.model import MountSpec, ViewDefinition, view_name
from openviking_cli.exceptions import InvalidArgumentError

router = APIRouter(prefix="/api/v1/views", tags=["views"])


class CreateViewRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    view: ViewDefinition
    source_keys: list[SecretStr] = Field(default_factory=list, repr=False, exclude=True)


async def _unique_fields(request: Request):
    def check(pairs):
        seen = set()
        for field, _ in pairs:
            if field in seen:
                known = any(
                    field == (f.alias or name)
                    for model in (CreateViewRequest, ViewDefinition, MountSpec)
                    for name, f in model.model_fields.items()
                )
                raise InvalidArgumentError(
                    f"Duplicate view field: {field}" if known else "Duplicate view field"
                )
            seen.add(field)

    try:
        json.loads(await request.body(), object_pairs_hook=check)
    except (json.JSONDecodeError, UnicodeDecodeError):
        return  # FastAPI handles malformed bodies.


@router.post("", dependencies=[Depends(_unique_fields)])
async def create(
    body: CreateViewRequest, request: Request, ctx: RequestContext = Depends(get_request_context)
):
    definition = await create_view(
        request,
        get_service(),
        ctx,
        body.view,
        [k.get_secret_value() for k in body.source_keys],
    )
    return Response(status="ok", result=definition.model_dump(by_alias=True))


@router.get("")
async def list_views(request: Request, ctx: RequestContext = Depends(get_request_context)):
    result = await asyncio.to_thread(repository(request).list, ctx.view_owner)
    return Response(status="ok", result=result)


@router.get("/{name}")
async def get(name: str, request: Request, ctx: RequestContext = Depends(get_request_context)):
    result = await asyncio.to_thread(repository(request).get, (ctx.view_owner, view_name(name)))
    return Response(status="ok", result=result)


@router.delete("/{name}")
async def delete(name: str, request: Request, ctx: RequestContext = Depends(get_request_context)):
    await asyncio.to_thread(repository(request).delete, (ctx.view_owner, view_name(name)))
    return Response(status="ok", result=name)
