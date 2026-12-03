# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Per-user and deployment-level MCP tool visibility on the /mcp endpoint."""

import json
from contextlib import asynccontextmanager
from types import SimpleNamespace
from unittest.mock import AsyncMock

import httpx
import pytest
from fastapi import FastAPI
from fastapi.responses import JSONResponse
from mcp import ClientSession
from mcp.client.streamable_http import streamable_http_client
from starlette.routing import Route

import openviking.server.mcp_endpoint as mcp_endpoint
from openviking.server.auth.plugins import DevAuthPlugin
from openviking.server.config import ServerConfig, UserConfig, UserSettingsPatch
from openviking.server.dependencies import get_service_or_none, set_server_config, set_service
from openviking.server.identity import RequestContext, Role
from openviking.server.mcp_endpoint import create_mcp_app
from openviking.server.models import ERROR_CODE_TO_HTTP_STATUS
from openviking.server.routers.user_settings import router as user_settings_router
from openviking.server.user_config import user_config_uri
from openviking.service.fs_service import FSService
from openviking.storage.viking_fs import VikingFS
from openviking_cli.exceptions import OpenVikingError
from openviking_cli.session.user_id import UserIdentifier
from tests.utils.mock_agfs import MockLocalAGFS

VISIBLE = ["find", "read", "health"]
DEFAULT_CTX = RequestContext(UserIdentifier.the_default_user("test_user"), Role.ROOT)
USER_HEADERS = {"X-OpenViking-User": "test_user"}


@pytest.fixture(autouse=True)
def fresh_session_manager():
    """The SDK session manager can run once per instance; rebuild it per test."""
    mcp_endpoint.mcp._session_manager = None
    try:
        yield
    finally:
        mcp_endpoint.mcp._session_manager = None


@pytest.fixture
def service(tmp_path):
    viking_fs = VikingFS(agfs=MockLocalAGFS(root_path=tmp_path / "storage"))
    return SimpleNamespace(
        fs=FSService(viking_fs=viking_fs),
        viking_fs=viking_fs,
        mcps=SimpleNamespace(read_live_context=AsyncMock(return_value=None)),
    )


@pytest.fixture
def all_tool_names():
    return {tool.name for tool in mcp_endpoint.mcp._tool_manager.list_tools()}


@pytest.fixture
async def make_client(service):
    previous = get_service_or_none()

    @asynccontextmanager
    async def build(server_config=None):
        config = server_config or ServerConfig()
        set_service(service)
        set_server_config(config)
        app = FastAPI()
        app.state.config = config
        app.state.auth_plugin = DevAuthPlugin()
        app.state.api_key_manager = SimpleNamespace(get_groups=AsyncMock(return_value=[]))

        @app.exception_handler(OpenVikingError)
        async def openviking_error_handler(request, exc: OpenVikingError):
            return JSONResponse(
                status_code=ERROR_CODE_TO_HTTP_STATUS.get(exc.code, 500),
                content={"status": "error", "error": {"code": exc.code, "message": exc.message}},
            )

        app.include_router(user_settings_router)
        mcp_endpoint.mcp._session_manager = None
        app.routes.append(
            Route("/mcp", endpoint=create_mcp_app(), methods=["GET", "POST", "DELETE"])
        )
        transport = httpx.ASGITransport(app=app)
        async with mcp_endpoint.mcp_lifespan():
            async with httpx.AsyncClient(
                transport=transport, base_url="http://ov.test", headers=USER_HEADERS
            ) as client:
                yield client

    try:
        yield build
    finally:
        set_service(previous)
        set_server_config(None)


@asynccontextmanager
async def _session(client):
    async with streamable_http_client("http://ov.test/mcp", http_client=client) as (
        read_stream,
        write_stream,
        _,
    ):
        async with ClientSession(read_stream, write_stream) as session:
            await session.initialize()
            yield session


async def _tool_names(client):
    async with _session(client) as session:
        result = await session.list_tools()
        return {tool.name for tool in result.tools}


async def _call_tool(client, name, arguments=None):
    async with _session(client) as session:
        return await session.call_tool(name, arguments or {})


def _config_with_visible_tools(values):
    return ServerConfig.model_validate({"mcp": {"visible_tools": values}})


async def _seed_user_mcp_config(service, visible_tools):
    payload = {"mcp": {"visible_tools": visible_tools}}
    await service.viking_fs.write_file(
        user_config_uri(DEFAULT_CTX), json.dumps(payload), ctx=DEFAULT_CTX
    )


async def test_default_exposes_every_registered_tool(make_client, all_tool_names):
    async with make_client() as client:
        assert await _tool_names(client) == all_tool_names


async def test_deployment_default_filters_tools(make_client):
    async with make_client(_config_with_visible_tools(VISIBLE)) as client:
        assert await _tool_names(client) == set(VISIBLE)
        hidden = await _call_tool(client, "write")
        assert hidden.isError
        assert "Unknown tool" in hidden.content[0].text
        health = await _call_tool(client, "health")
        assert not health.isError


async def test_user_override_takes_precedence_over_deployment_default(make_client, service):
    await _seed_user_mcp_config(service, ["health"])
    async with make_client(_config_with_visible_tools(VISIBLE)) as client:
        assert await _tool_names(client) == {"health"}


async def test_user_override_can_expand_beyond_deployment_default(make_client, service):
    await _seed_user_mcp_config(service, ["find"])
    async with make_client(_config_with_visible_tools(["health"])) as client:
        assert await _tool_names(client) == {"find"}


async def test_user_empty_override_hides_every_tool(make_client, service):
    await _seed_user_mcp_config(service, [])
    async with make_client() as client:
        assert await _tool_names(client) == set()
        health = await _call_tool(client, "health")
        assert health.isError


async def test_user_settings_api_roundtrip_and_validation(make_client, all_tool_names):
    async with make_client(_config_with_visible_tools(VISIBLE)) as client:
        got = await client.get("/api/v1/user-settings/mcp", headers=USER_HEADERS)
        assert got.status_code == 200, got.text
        body = got.json()["result"]
        assert set(body["available_tools"]) == all_tool_names
        assert body.get("override") is None
        assert body["deployment_default"] == VISIBLE
        assert body["effective"] == VISIBLE

        patched = await client.patch(
            "/api/v1/user-settings/mcp",
            headers=USER_HEADERS,
            json={"visible_tools": ["health", "find"]},
        )
        assert patched.status_code == 200, patched.text
        assert patched.json()["result"]["override"] == ["health", "find"]
        assert await _tool_names(client) == {"health", "find"}

        rejected = await client.patch(
            "/api/v1/user-settings/mcp",
            headers=USER_HEADERS,
            json={"visible_tools": ["does-not-exist"]},
        )
        assert rejected.status_code == 400

        cleared = await client.delete("/api/v1/user-settings/mcp", headers=USER_HEADERS)
        assert cleared.status_code == 200, cleared.text
        assert cleared.json()["result"].get("override") is None
        assert await _tool_names(client) == set(VISIBLE)


async def test_user_settings_patch_null_clears_override(make_client, service, all_tool_names):
    await _seed_user_mcp_config(service, ["health"])
    async with make_client() as client:
        response = await client.patch(
            "/api/v1/user-settings/mcp",
            headers=USER_HEADERS,
            json={"visible_tools": None},
        )
        assert response.status_code == 200, response.text
        assert response.json()["result"].get("override") is None
        assert await _tool_names(client) == all_tool_names


def test_models_parse_mcp_settings():
    assert ServerConfig().mcp.visible_tools is None
    deployment = ServerConfig.model_validate({"mcp": {"visible_tools": ["find"]}})
    assert deployment.mcp.visible_tools == ["find"]
    assert UserConfig().mcp.visible_tools is None
    stored = UserConfig.from_stored({"mcp": {"visible_tools": []}})
    assert stored.mcp.visible_tools == []
    patch = UserSettingsPatch(mcp={"visible_tools": ["health"]})
    assert patch.mcp.visible_tools == ["health"]
