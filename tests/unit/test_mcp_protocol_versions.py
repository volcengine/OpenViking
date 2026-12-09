# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Exercise both protocol eras through OV's authenticated HTTP endpoint."""

import asyncio
import socket
from contextlib import asynccontextmanager
from types import SimpleNamespace

import httpx2
import pytest
import uvicorn
from fastapi import FastAPI
from mcp import Client
from mcp.client.streamable_http import streamable_http_client
from mcp.server import MCPServer
from starlette.responses import JSONResponse
from starlette.routing import Route

import openviking.server.mcp_endpoint as endpoint
from openviking.server.auth.plugins import DevAuthPlugin
from openviking.server.identity import AuthMode
from openviking.service.mcp_service import MCPService


@pytest.fixture
async def mcp_url(monkeypatch):
    # Each test owns its session manager; retain OV's real tool registry and wrapper.
    server = MCPServer("openviking", tools=endpoint.mcp._tool_manager.list_tools())
    monkeypatch.setattr(endpoint, "mcp", server)

    @server.tool()
    async def identity() -> str:
        return endpoint._get_ctx().user.user_id

    @asynccontextmanager
    async def lifespan(_app):
        async with endpoint.mcp_lifespan():
            yield

    app = FastAPI(lifespan=lifespan)
    app.state.config = SimpleNamespace(get_effective_auth_mode=lambda: AuthMode.DEV)
    app.state.auth_plugin = DevAuthPlugin()
    handler = endpoint.create_mcp_app()
    app.routes.append(Route("/mcp", endpoint=handler, methods=["GET", "POST", "DELETE"]))

    class LegacyOnly:
        async def __call__(self, scope, receive, send):
            # Model a v1 HTTP endpoint rejecting a modern probe before initialization.
            if dict(scope["headers"]).get(b"mcp-protocol-version") == b"2026-07-28":
                response = JSONResponse(
                    {
                        "jsonrpc": "2.0",
                        "id": None,
                        "error": {"code": -32602, "message": "Invalid request parameters"},
                    },
                    status_code=400,
                )
                await response(scope, receive, send)
                return
            await handler(scope, receive, send)

    app.routes.append(Route("/legacy", endpoint=LegacyOnly(), methods=["GET", "POST", "DELETE"]))
    listener = socket.socket()
    listener.bind(("127.0.0.1", 0))
    listener.listen()
    port = listener.getsockname()[1]
    http_server = uvicorn.Server(uvicorn.Config(app, log_level="error"))
    task = asyncio.create_task(http_server.serve(sockets=[listener]))
    try:
        for _ in range(1000):
            if http_server.started:
                break
            if task.done():
                await task
            await asyncio.sleep(0.01)
        assert http_server.started
        yield f"http://127.0.0.1:{port}/mcp"
    finally:
        http_server.should_exit = True
        await asyncio.wait_for(task, 10)
        listener.close()


@pytest.mark.parametrize("mode,version", [("legacy", "2025-11-25"), ("auto", "2026-07-28")])
async def test_ov_endpoint_negotiates_and_keeps_request_identity(mcp_url, mode, version):
    async def call_as(user):
        async with httpx2.AsyncClient(headers={"X-OpenViking-User": user}) as http:
            async with Client(
                streamable_http_client(mcp_url, http_client=http), mode=mode
            ) as client:
                assert client.protocol_version == version
                tools = await client.list_tools()
                assert "read" in {tool.name for tool in tools.tools}
                result = await client.call_tool("identity", {})
                assert not result.is_error
                assert result.structured_content == {"result": user}
                invalid = await client.call_tool("write", {"uri": "viking://resources/test.md"})
                assert invalid.is_error
                assert "content" in invalid.content[0].text

    # The identity must not leak across concurrent requests in either era.
    await asyncio.gather(call_as("alice"), call_as("bob"))


@pytest.mark.parametrize("path,version", [("/mcp", "2026-07-28"), ("/legacy", "2025-11-25")])
async def test_ov_outbound_discovery_negotiates_protocol(mcp_url, path, version):
    mcp_url = mcp_url.removesuffix("/mcp") + path
    service = MCPService(SimpleNamespace())
    discovered, tools = await service._discover(
        {"url": mcp_url}, {"X-OpenViking-User": "upstream-user"}
    )
    assert discovered.protocol_version == version
    assert discovered.server_info["name"] == "openviking"
    assert "identity" in {tool.name for tool in tools}
    async with service._session({"url": mcp_url}, {"X-OpenViking-User": "upstream-user"}) as client:
        result = await client.call_tool("identity", {})
        assert result.structured_content == {"result": "upstream-user"}


async def test_unknown_modern_version_is_rejected(mcp_url):
    version = "2099-01-01"
    async with httpx2.AsyncClient() as http:
        response = await http.post(
            mcp_url,
            headers={
                "Accept": "application/json, text/event-stream",
                "MCP-Protocol-Version": version,
                "Mcp-Method": "tools/call",
                "Mcp-Name": "identity",
            },
            json={
                "jsonrpc": "2.0",
                "id": 1,
                "method": "tools/call",
                "params": {
                    "name": "identity",
                    "arguments": {},
                    "_meta": {
                        "io.modelcontextprotocol/protocolVersion": version,
                        "io.modelcontextprotocol/clientInfo": {"name": "test", "version": "1"},
                        "io.modelcontextprotocol/clientCapabilities": {},
                    },
                },
            },
        )
    assert response.status_code == 400
    assert response.json()["error"]["code"] == -32022


async def test_bot_connector_uses_the_same_sdk_transport(mcp_url):
    from contextlib import AsyncExitStack

    from vikingbot.agent.tools.mcp import connect_mcp_servers

    registered = []
    registry = SimpleNamespace(register=registered.append)
    cfg = SimpleNamespace(
        type="streamableHttp",
        url=mcp_url,
        headers={"X-OpenViking-User": "bot-user"},
        enabled_tools=["identity"],
        tool_timeout=5,
    )
    async with AsyncExitStack() as stack:
        await connect_mcp_servers({"ov": cfg}, registry, stack)
        assert len(registered) == 1
        assert registered[0].parameters["type"] == "object"
        assert await registered[0].execute(None) == "bot-user"
