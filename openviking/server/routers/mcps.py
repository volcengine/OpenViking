# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""MCP server registry and tool invocation endpoints."""

from typing import Any

from fastapi import APIRouter, Depends, Query
from pydantic import BaseModel, ConfigDict, Field

from openviking.server.auth import get_request_context
from openviking.server.dependencies import get_service
from openviking.server.identity import RequestContext
from openviking.server.models import Response
from openviking.service.mcp.service import MCPToolMount

router = APIRouter(prefix="/api/v1/mcps", tags=["mcps"])


class ValidateMCPRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    name: str
    url: str
    headers: dict[str, str] = Field(default_factory=dict)


class AddMCPRequest(ValidateMCPRequest):
    target_uri: str | None = None
    wait: bool = False


class SyncMCPRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    target_uri: str | None = None
    wait: bool = False


class FindMCPToolsRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    query: str
    limit: int = Field(default=10, ge=1, le=100)
    target_uri: str | None = None


class InvokeMCPToolRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    uri: str
    arguments: dict[str, Any] = Field(default_factory=dict)
    timeout_seconds: float | None = Field(default=None, gt=0, allow_inf_nan=False)


class MCPToolMountRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    tool_uri: str
    node_uri: str
    title: str = Field(min_length=1)
    description: str | None = None
    timeout_seconds: int = Field(default=60, gt=0)
    arguments: dict[str, Any] = Field(default_factory=dict)
    tags: list[str] | None = None


class MountMCPToolRequest(MCPToolMountRequest):
    wait: bool = False


class BatchMCPToolMountRequest(MCPToolMountRequest):
    # Validate item constraints in the service so other mounts can continue.
    title: str
    timeout_seconds: int = 60


class BatchMountMCPToolsRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    mounts: list[BatchMCPToolMountRequest] = Field(min_length=1)
    wait: bool = False


class BatchUnmountMCPToolsRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    node_uris: list[str] = Field(min_length=1)
    wait: bool = False


@router.post("")
async def add_mcp(
    body: AddMCPRequest,
    ctx: RequestContext = Depends(get_request_context),
):
    kwargs: dict[str, Any] = {"wait": body.wait}
    if body.target_uri is not None:
        kwargs["target_uri"] = body.target_uri
    result = await get_service().mcps.add(
        body.name,
        body.url,
        body.headers,
        ctx,
        **kwargs,
    )
    return Response(status="ok", result=result)


@router.post("/mount")
async def mount_mcp_tool(
    body: MountMCPToolRequest,
    ctx: RequestContext = Depends(get_request_context),
):
    result = await get_service().mcps.mount(
        body.tool_uri,
        body.node_uri,
        body.title,
        body.description,
        body.timeout_seconds,
        body.arguments,
        ctx,
        tags=body.tags,
        wait=body.wait,
    )
    return Response(status="ok", result=result)


@router.post("/batch-mount")
async def batch_mount_mcp_tools(
    body: BatchMountMCPToolsRequest,
    ctx: RequestContext = Depends(get_request_context),
):
    mounts = [
        MCPToolMount(
            tool_uri=mount.tool_uri,
            node_uri=mount.node_uri,
            title=mount.title,
            description=mount.description,
            timeout_seconds=mount.timeout_seconds,
            arguments=mount.arguments,
            tags=mount.tags,
        )
        for mount in body.mounts
    ]
    result = await get_service().mcps.batch_mount(mounts, ctx, wait=body.wait)
    return Response(status="ok", result=result)


@router.delete("/mount")
async def unmount_mcp_tool(
    node_uri: str = Query(),
    wait: bool = Query(default=False),
    ctx: RequestContext = Depends(get_request_context),
):
    result = await get_service().mcps.unmount(node_uri, ctx, wait=wait)
    return Response(status="ok", result=result)


@router.post("/batch-unmount")
async def batch_unmount_mcp_tools(
    body: BatchUnmountMCPToolsRequest,
    ctx: RequestContext = Depends(get_request_context),
):
    result = await get_service().mcps.batch_unmount(
        body.node_uris,
        ctx,
        wait=body.wait,
    )
    return Response(status="ok", result=result)


@router.get("/mounts")
async def list_mcp_mounts(
    mcp: str | None = Query(default=None),
    tool: str | None = Query(default=None),
    target_uri: str | None = Query(
        default=None,
        description="Filter by Live Context node URI or directory; defaults to all nodes in both spaces",
    ),
    status: str | None = Query(default=None, description="Comma-separated mount statuses"),
    offset: int = Query(default=0, ge=0),
    limit: int = Query(default=100, ge=1, le=1000),
    ctx: RequestContext = Depends(get_request_context),
):
    result = await get_service().mcps.mounts(
        mcp, tool, ctx, target_uri=target_uri, status=status, offset=offset, limit=limit
    )
    return Response(status="ok", result=result)


@router.delete("/{name}")
async def remove_mcp(
    name: str,
    target_uri: str | None = Query(default=None),
    unmount: bool = Query(
        default=False, description="Remove all associated live context nodes before the MCP server"
    ),
    ctx: RequestContext = Depends(get_request_context),
):
    kwargs = {"target_uri": target_uri} if target_uri is not None else {}
    if unmount:
        kwargs["unmount"] = True
    result = await get_service().mcps.remove(name, ctx, **kwargs)
    return Response(status="ok", result=result)


@router.get("")
async def list_mcps(
    target_uri: str | None = Query(default=None),
    ctx: RequestContext = Depends(get_request_context),
):
    kwargs = {"target_uri": target_uri} if target_uri is not None else {}
    result = await get_service().mcps.list(ctx, **kwargs)
    return Response(status="ok", result=result)


@router.post("/find")
async def find_mcp_tools(
    body: FindMCPToolsRequest,
    ctx: RequestContext = Depends(get_request_context),
):
    kwargs = {"include_definition": True}
    if body.target_uri is not None:
        kwargs["target_uri"] = body.target_uri
    result = await get_service().mcps.find(
        body.query,
        body.limit,
        ctx,
        **kwargs,
    )
    return Response(status="ok", result=result)


@router.post("/invoke")
async def invoke_mcp_tool(
    body: InvokeMCPToolRequest,
    ctx: RequestContext = Depends(get_request_context),
):
    result = await get_service().mcps.invoke(
        body.uri, body.arguments, ctx, timeout_seconds=body.timeout_seconds
    )
    return Response(status="ok", result=result)


@router.get("/status")
async def mcp_status(
    name: str = Query(),
    target_uri: str | None = Query(default=None),
    ctx: RequestContext = Depends(get_request_context),
):
    kwargs = {"target_uri": target_uri} if target_uri is not None else {}
    result = await get_service().mcps.status(name, ctx, **kwargs)
    return Response(status="ok", result=result)


@router.get("/{name}")
async def show_mcp(
    name: str,
    target_uri: str | None = Query(default=None),
    ctx: RequestContext = Depends(get_request_context),
):
    kwargs = {"target_uri": target_uri} if target_uri is not None else {}
    result = await get_service().mcps.show(name, ctx, **kwargs)
    return Response(status="ok", result=result)


@router.post("/validate")
async def validate_mcp(
    body: ValidateMCPRequest,
    _ctx: RequestContext = Depends(get_request_context),
):
    result = await get_service().mcps.validate(body.name, body.url, body.headers)
    return Response(status="ok", result=result)


@router.post("/{name}/sync")
async def sync_mcp(
    name: str,
    body: SyncMCPRequest | None = None,
    ctx: RequestContext = Depends(get_request_context),
):
    kwargs: dict[str, Any] = {"wait": body.wait if body is not None else False}
    if body is not None and body.target_uri is not None:
        kwargs["target_uri"] = body.target_uri
    result = await get_service().mcps.sync(
        name,
        ctx,
        **kwargs,
    )
    return Response(status="ok", result=result)
