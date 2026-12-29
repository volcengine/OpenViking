# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Shared MCP ownership checks through HTTP and the real registry."""

from contextlib import asynccontextmanager
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from mcp.types import CallToolResult, Tool

from openviking.server import mcp_endpoint
from openviking.server.auth import get_request_context
from openviking.server.identity import RequestContext, Role
from openviking.storage.content_write import ContentWriteCoordinator
from openviking_cli.exceptions import InvalidArgumentError
from openviking_cli.session.user_id import UserIdentifier

TOOLS_ROOT = "viking://agent/tools"
TOOL_URI = f"{TOOLS_ROOT}/weather/current.json"


def context(user_id, role=Role.USER):
    return RequestContext(UserIdentifier.the_default_user(user_id), role)


@pytest.fixture
def temp_dir(tmp_path):
    return tmp_path


@pytest.fixture
def discovery(service, monkeypatch):
    discover = AsyncMock(
        return_value=(
            "2025-03-26",
            None,
            [Tool(name="current", input_schema={"type": "object"})],
        )
    )
    monkeypatch.setattr(service.mcps, "_discover", discover)
    return discover


@pytest.mark.parametrize("acl_enabled", [False, True])
@pytest.mark.parametrize("creator_role", [Role.USER, Role.ADMIN])
async def test_other_user_cannot_manage_shared_mcp(
    app, client, service, monkeypatch, discovery, acl_enabled, creator_role
):
    owner = context("alice", creator_role)
    other = context("bob")
    monkeypatch.setattr(
        service.viking_fs.acl_manager, "is_enabled", AsyncMock(return_value=acl_enabled)
    )
    app.dependency_overrides[get_request_context] = lambda: owner
    payload = {
        "name": "weather",
        "url": "https://mcp.example.com/mcp",
        "target_uri": TOOLS_ROOT,
        "wait": True,
    }
    response = await client.post("/api/v1/mcps", json=payload)
    assert response.status_code == 200, response.text
    assert response.json()["result"]["created_by"] == "alice"
    registry_before = await service.mcps._load(owner)
    tool_before = await service.fs.read(TOOL_URI, ctx=owner)
    discovery.reset_mock()
    remove = AsyncMock(wraps=service.fs.rm)
    unmount = AsyncMock(wraps=service.mcps._unmount_server_nodes)
    monkeypatch.setattr(service.fs, "rm", remove)
    monkeypatch.setattr(service.mcps, "_unmount_server_nodes", unmount)
    app.dependency_overrides[get_request_context] = lambda: other

    # Both explicit shared scope and implicit personal-to-shared lookup must deny.
    for scope in ({}, {"target_uri": TOOLS_ROOT}):
        response = await client.post("/api/v1/mcps/weather/sync", json=scope)
        assert response.status_code == 403, response.text
        assert response.json()["error"]["code"] == "PERMISSION_DENIED"
        for cascade in (False, True):
            response = await client.delete(
                "/api/v1/mcps/weather", params={**scope, "unmount": str(cascade).lower()}
            )
            assert response.status_code == 403, response.text
            assert "weather" in response.json()["error"]["message"]
    response = await client.post("/api/v1/mcps", json=payload)
    assert response.status_code == 409, response.text
    discovery.assert_not_awaited()
    remove.assert_not_awaited()
    unmount.assert_not_awaited()
    assert await service.mcps._load(owner) == registry_before
    assert await service.fs.read(TOOL_URI, ctx=owner) == tool_before

    # Sharing still permits discovery, status checks and explicit invocation.
    for path in ("/api/v1/mcps", "/api/v1/mcps/weather", "/api/v1/mcps/status?name=weather"):
        response = await client.get(path)
        assert response.status_code == 200, response.text
    call_tool = AsyncMock(return_value=CallToolResult(content=[]))

    @asynccontextmanager
    async def session(*args):
        yield SimpleNamespace(call_tool=call_tool)

    monkeypatch.setattr(service.mcps, "_session", session)
    response = await client.post("/api/v1/mcps/invoke", json={"uri": TOOL_URI})
    assert response.status_code == 200, response.text
    call_tool.assert_awaited_once()


@pytest.mark.parametrize(
    "manager",
    [context("alice"), context("admin", Role.ADMIN), context("root", Role.ROOT)],
    ids=["creator", "admin", "root"],
)
async def test_shared_mcp_creator_and_admin_can_manage(app, client, service, discovery, manager):
    await service.mcps.add(
        "weather",
        "https://mcp.example.com/mcp",
        {},
        context("alice"),
        target_uri=TOOLS_ROOT,
        wait=True,
    )
    app.dependency_overrides[get_request_context] = lambda: manager
    response = await client.post("/api/v1/mcps/weather/sync", json={})
    assert response.status_code == 200, response.text
    response = await client.delete("/api/v1/mcps/weather")
    assert response.status_code == 200, response.text
    assert (await service.mcps._load(manager))["servers"] == {}


async def test_shared_mcp_without_creator_requires_admin(app, client, service, discovery):
    owner = context("alice")
    await service.mcps.add(
        "weather",
        "https://mcp.example.com/mcp",
        {},
        owner,
        target_uri=TOOLS_ROOT,
        wait=True,
    )
    registry = await service.mcps._load(owner)
    del registry["servers"]["weather"]["created_by"]
    await service.mcps._write_document(service.mcps._registry_path(owner.account_id), registry)
    app.dependency_overrides[get_request_context] = lambda: owner
    response = await client.post("/api/v1/mcps/weather/sync", json={})
    assert response.status_code == 403, response.text
    response = await client.delete("/api/v1/mcps/weather")
    assert response.status_code == 403, response.text
    app.dependency_overrides[get_request_context] = lambda: context("admin", Role.ADMIN)
    response = await client.delete("/api/v1/mcps/weather")
    assert response.status_code == 200, response.text


async def test_other_user_can_manage_own_private_mcp_with_same_name(
    app, client, service, discovery
):
    owner, other = context("alice"), context("bob")
    await service.mcps.add(
        "weather",
        "https://mcp.example.com/mcp",
        {},
        owner,
        target_uri=TOOLS_ROOT,
        wait=True,
    )
    await service.mcps.add(
        "weather",
        "https://private.example.com/mcp",
        {},
        other,
        wait=True,
    )
    app.dependency_overrides[get_request_context] = lambda: other
    response = await client.post("/api/v1/mcps/weather/sync", json={})
    assert response.status_code == 200, response.text
    response = await client.delete("/api/v1/mcps/weather")
    assert response.status_code == 200, response.text
    assert "weather" in (await service.mcps._load(owner))["servers"]
    response = await client.delete("/api/v1/mcps/weather")
    assert response.status_code == 403, response.text


async def test_shared_mcp_rejects_direct_file_mutations(app, client, service, discovery):
    await service.mcps.add(
        "weather",
        "https://mcp.example.com/mcp",
        {},
        context("alice"),
        target_uri=TOOLS_ROOT,
        wait=True,
    )
    app.dependency_overrides[get_request_context] = lambda: context("bob")
    original = await service.fs.read(TOOL_URI, ctx=context("alice"))
    response = await client.post("/api/v1/content/write", json={"uri": TOOL_URI, "content": "{}"})
    assert response.status_code in {400, 403}, response.text
    for root in (f"{TOOLS_ROOT}/weather", "viking://agent"):
        response = await client.post(
            "/api/v1/content/batch-write",
            json={"root_uri": root, "operations": [{"uri": TOOL_URI, "content": "{}"}]},
        )
        assert response.status_code in {400, 403}, response.text
    response = await client.delete(
        "/api/v1/fs", params={"uri": f"{TOOLS_ROOT}/weather", "recursive": "true"}
    )
    assert response.status_code in {400, 403}, response.text
    assert await service.fs.read(TOOL_URI, ctx=context("alice")) == original

    token = mcp_endpoint._mcp_ctx.set(context("bob"))
    try:
        with pytest.raises(InvalidArgumentError, match="managed MCP tools"):
            await mcp_endpoint.write(TOOL_URI, "{}")
        with pytest.raises(InvalidArgumentError, match="managed MCP tools"):
            await mcp_endpoint.edit(TOOL_URI, "current", "changed", replace_all=True)
    finally:
        mcp_endpoint._mcp_ctx.reset(token)
    assert await service.fs.read(TOOL_URI, ctx=context("alice")) == original


@pytest.mark.parametrize("role", [Role.USER, Role.ADMIN, Role.ROOT])
@pytest.mark.parametrize("tools_root", [TOOLS_ROOT, "viking://user/alice/tools"])
async def test_tools_reject_service_writes_for_all_roles(service, discovery, role, tools_root):
    owner = context("alice", role)
    await service.mcps.add(
        "weather",
        "https://mcp.example.com/mcp",
        {},
        owner,
        target_uri=tools_root,
        wait=True,
    )
    tool_uri = f"{tools_root}/weather/current.json"
    original = await service.fs.read(tool_uri, ctx=owner)
    with pytest.raises(InvalidArgumentError, match="managed MCP tools"):
        await service.fs.write(tool_uri, "{}", ctx=owner)
    with pytest.raises(InvalidArgumentError, match="managed MCP tools"):
        await service.fs.batch_write(
            root_uri=f"{tools_root}/weather",
            operations=[{"uri": tool_uri, "content": "{}"}],
            ctx=owner,
        )
    assert await service.fs.read(tool_uri, ctx=owner) == original


@pytest.mark.parametrize(
    "uri",
    [
        f"{TOOLS_ROOT}/weather-other/current.json",
        f"{TOOLS_ROOT}/other/current.json",
        "viking://user/alice/tools/weather/current.json",
        "viking://resources/other.md",
    ],
)
async def test_internal_catalog_writer_cannot_escape_its_root(service, uri):
    writer = ContentWriteCoordinator(
        viking_fs=service.viking_fs,
        managed_root=f"{TOOLS_ROOT}/weather",
    )
    with pytest.raises(InvalidArgumentError, match="outside managed root"):
        await writer.write(uri=uri, content="{}", ctx=context("alice"))
