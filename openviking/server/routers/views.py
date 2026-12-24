# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
import asyncio

from fastapi import APIRouter, Depends, Request
from pydantic import BaseModel, ConfigDict, Field, SecretStr, ValidationError, model_validator

from openviking.server.auth import get_request_context
from openviking.server.dependencies import get_service
from openviking.server.identity import RequestContext
from openviking.server.models import Response
from openviking.service.view.management import create_view, repository
from openviking.service.view.model import ViewDefinition, view_name

router = APIRouter(prefix="/api/v1/views", tags=["views"])


class CreateViewRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    view: ViewDefinition
    source_keys: list[SecretStr] = Field(default_factory=list, repr=False, exclude=True)

    @model_validator(mode="wrap")
    @classmethod
    def _name_the_mount(cls, data, handler):
        try:
            return handler(data)
        except ValidationError as exc:
            error = exc.errors(include_url=False, include_input=False, include_context=False)[0]
            place = error["loc"]
            if place[:2] != ("view", "Mounts") or len(place) < 3:
                raise
            field = f".{place[3]}" if len(place) > 3 else ""
            raise ValueError(f"Mounts[{place[2]}]{field}: {error['msg']}") from None


@router.post("")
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
    return Response(status="ok", result=definition)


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
