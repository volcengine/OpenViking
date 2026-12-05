# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Per-user server settings."""

from typing import Any, List, Optional

from fastapi import APIRouter, Depends, Request
from pydantic import BaseModel, ConfigDict

from openviking.server.auth import get_request_context
from openviking.server.config import AddTargetsConfig, McpUserConfig, UserSettingsPatch
from openviking.server.dependencies import get_service
from openviking.server.identity import RequestContext
from openviking.server.models import Response
from openviking.server.user_config import (
    patch_user_config,
    read_user_config,
    resolve_add_targets,
    resolve_user_add_targets,
    resolve_user_mcp_visible_tools,
)
from openviking_cli.exceptions import InvalidArgumentError, NotInitializedError

router = APIRouter(prefix="/api/v1/user-settings", tags=["user-settings"])


class PatchAddLocationsRequest(AddTargetsConfig):
    model_config = ConfigDict(extra="forbid")


def _viking_fs():
    viking_fs = get_service().viking_fs
    if viking_fs is None:
        raise NotInitializedError("VikingFS")
    return viking_fs


async def _response(request: Request, ctx: RequestContext) -> dict[str, Any]:
    viking_fs = _viking_fs()
    user_config = await read_user_config(viking_fs, ctx)
    effective = resolve_add_targets(
        resolve_user_add_targets(user_config, request.app.state.config),
        ctx=ctx,
    )
    return {
        "override": user_config.add_targets.model_dump(),
        "effective": {
            "resource_uri": effective.resource_uri,
            "skill_uri": effective.skill_uri,
        },
    }


@router.get("/add-locations", deprecated=True)
async def get_add_locations(
    request: Request,
    _ctx: RequestContext = Depends(get_request_context),
):
    return Response(status="ok", result=await _response(request, _ctx)).model_dump(
        exclude_none=True
    )


@router.patch("/add-locations", deprecated=True)
async def patch_add_locations(
    request: Request,
    body: PatchAddLocationsRequest,
    _ctx: RequestContext = Depends(get_request_context),
):
    await patch_user_config(_viking_fs(), _ctx, UserSettingsPatch(add_targets=body))
    return Response(status="ok", result=await _response(request, _ctx)).model_dump(
        exclude_none=True
    )


@router.delete("/add-locations", deprecated=True)
async def delete_add_locations(
    request: Request,
    _ctx: RequestContext = Depends(get_request_context),
):
    await patch_user_config(_viking_fs(), _ctx, UserSettingsPatch(add_targets=None))
    return Response(status="ok", result=await _response(request, _ctx)).model_dump(
        exclude_none=True
    )


class PatchMcpSettingsRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    visible_tools: Optional[List[str]] = None


def _registered_tool_names() -> List[str]:
    from openviking.server.mcp_endpoint import mcp as mcp_server

    return sorted(tool.name for tool in mcp_server._tool_manager.list_tools())


async def _mcp_settings(request: Request, ctx: RequestContext) -> dict[str, Any]:
    user_config = await read_user_config(_viking_fs(), ctx)
    server_config = getattr(request.app.state, "config", None)
    deployment = None
    if server_config is not None and getattr(server_config, "mcp", None) is not None:
        deployment = server_config.mcp.visible_tools
    return {
        "override": user_config.mcp.visible_tools,
        "deployment_default": deployment,
        "effective": resolve_user_mcp_visible_tools(user_config, server_config),
        "available_tools": _registered_tool_names(),
    }


@router.get("/mcp")
async def get_mcp_settings(
    request: Request,
    _ctx: RequestContext = Depends(get_request_context),
):
    return Response(status="ok", result=await _mcp_settings(request, _ctx)).model_dump(
        exclude_none=True
    )


@router.patch("/mcp")
async def patch_mcp_settings(
    request: Request,
    body: PatchMcpSettingsRequest,
    _ctx: RequestContext = Depends(get_request_context),
):
    if "visible_tools" in body.model_fields_set and body.visible_tools is not None:
        unknown = sorted(set(body.visible_tools) - set(_registered_tool_names()))
        if unknown:
            raise InvalidArgumentError(f"Unknown MCP tools: {', '.join(unknown)}")
    patch = UserSettingsPatch(mcp=McpUserConfig(**body.model_dump(include=body.model_fields_set)))
    await patch_user_config(_viking_fs(), _ctx, patch)
    return Response(status="ok", result=await _mcp_settings(request, _ctx)).model_dump(
        exclude_none=True
    )


@router.delete("/mcp")
async def delete_mcp_settings(
    request: Request,
    _ctx: RequestContext = Depends(get_request_context),
):
    await patch_user_config(_viking_fs(), _ctx, UserSettingsPatch(mcp=None))
    return Response(status="ok", result=await _mcp_settings(request, _ctx)).model_dump(
        exclude_none=True
    )
