# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

"""Exercise MCP discovery and tool calls over both HTTP protocol eras."""

import json
from types import SimpleNamespace
from typing import Any
from unittest.mock import AsyncMock

import httpx2
import pytest
from mcp import Client
from mcp.client.streamable_http import streamable_http_client
from mcp.server import MCPServer
from mcp.server.transport_security import TransportSecuritySettings
from mcp.types import TextContent
from starlette.applications import Starlette
from starlette.responses import Response
from starlette.routing import Route

from openviking.server import mcp_endpoint
from openviking.server.auth.plugins import DevAuthPlugin
from openviking.server.identity import AuthMode
from openviking.service.mcp.service import MCPService
from openviking_cli.exceptions import PermissionDeniedError


@pytest.mark.parametrize("legacy", [False, True])
async def test_proxy_negotiates_http_protocol_and_preserves_credentials(monkeypatch, legacy):
    server = MCPServer("weather")

    @server.tool()
    async def current(city: str) -> dict[str, Any]:
        return {"city": city, "temperature": 23}

    app = server.streamable_http_app(
        stateless_http=True,
        json_response=True,
        transport_security=TransportSecuritySettings(enable_dns_rebinding_protection=False),
    )

    async def legacy_app(scope, receive, send):
        # A pre-2026 endpoint rejects the modern version before dispatch.
        headers = dict(scope["headers"])
        if headers.get(b"mcp-protocol-version") == b"2026-07-28":
            await Response(status_code=400)(scope, receive, send)
            return
        await app(scope, receive, send)

    requests = []

    async def record(request):
        if request.method == "POST":
            requests.append((json.loads(request.content), request.headers))

    async_client = httpx2.AsyncClient
    monkeypatch.setattr(
        "openviking.service.mcp.service.httpx2.AsyncClient",
        lambda **kwargs: async_client(
            **kwargs,
            transport=httpx2.ASGITransport(app=legacy_app if legacy else app),
            event_hooks={"request": [record]},
        ),
    )
    service = MCPService(SimpleNamespace())
    connection = {"name": "weather", "url": "http://testserver/mcp"}
    headers = {"Authorization": "Bearer caller-token", "X-OpenViking-Actor-Peer": "caller"}

    async with app.router.lifespan_context(app):
        protocol, info, tools = await service._discover(connection, headers)
        assert protocol == ("2025-11-25" if legacy else "2026-07-28")
        assert info is not None
        assert info.name == "weather"
        assert [tool.name for tool in tools] == ["current"]
        assert tools[0].input_schema["properties"]["city"]["type"] == "string"

        async with service._session(connection, headers) as client:
            result = await client.call_tool("current", {"city": "Beijing"})
        assert result.structured_content == {"city": "Beijing", "temperature": 23}
        assert not result.is_error

    methods = [body["method"] for body, _ in requests]
    assert methods.count("server/discover") == 2
    assert methods.count("initialize") == (2 if legacy else 0)
    # The second connection fetches the schema to validate its structured result.
    assert methods.count("tools/list") == 2
    assert methods.count("tools/call") == 1
    assert all(header["Authorization"] == "Bearer caller-token" for _, header in requests)
    assert all(header["X-OpenViking-Actor-Peer"] == "caller" for _, header in requests)


@pytest.mark.parametrize("mode", ["auto", "legacy"])
async def test_openviking_http_supports_both_protocols_and_business_errors(monkeypatch, mode):
    async def check_stateless(response: httpx2.Response) -> None:
        # Even a legacy initialize handshake must work without session affinity.
        assert "Mcp-Session-Id" not in response.headers

    write = AsyncMock(side_effect=PermissionDeniedError("write permission required"))
    rm = AsyncMock()
    service = SimpleNamespace(fs=SimpleNamespace(write=write, rm=rm))
    monkeypatch.setattr(mcp_endpoint, "get_service", lambda: service)
    monkeypatch.setattr(mcp_endpoint.mcp._lowlevel_server, "_session_manager", None)
    app = Starlette(
        routes=[Route("/mcp", mcp_endpoint.create_mcp_app(), methods=["GET", "POST", "DELETE"])]
    )
    app.state.config = SimpleNamespace(get_effective_auth_mode=lambda: AuthMode.DEV)
    app.state.auth_plugin = DevAuthPlugin()
    async with (
        mcp_endpoint.mcp_lifespan(),
        httpx2.AsyncClient(
            transport=httpx2.ASGITransport(app=app),
            event_hooks={"response": [check_stateless]},
            headers={
                "X-OpenViking-Account": "protocol-account",
                "X-OpenViking-User": "protocol-user",
                "X-OpenViking-Actor-Peer": "protocol-peer",
            },
        ) as http,
    ):
        async with Client(
            streamable_http_client("http://testserver/mcp", http_client=http),
            mode=mode,
        ) as client:
            assert client.protocol_version == ("2025-11-25" if mode == "legacy" else "2026-07-28")
            tools = await client.list_tools()
            assert sorted(tool.name for tool in tools.tools) == [
                "add_resource",
                "add_skill",
                "download",
                "edit",
                "find",
                "find_mcp_tools",
                "glob",
                "grep",
                "invoke_mcp_tool",
                "list",
                "mv",
                "read",
                "remember",
                "rm",
                "search",
                "session_history",
                "tree",
                "write",
            ]
            removed = {
                "forget",
                "get_acl",
                "rule_search",
                "set_acl",
                "list_users",
                "list_groups",
                "privacy_tree",
                "privacy_resolve",
                "privacy_upsert",
                "health",
                "list_watches",
                "cancel_watch",
            }
            for name in sorted(removed):
                result = await client.call_tool(name, {})
                assert result.is_error
                assert result.content[0].text == f"Unknown tool: {name}"

            by_name = {tool.name: tool for tool in tools.tools}
            assert set(by_name["rm"].input_schema["properties"]) == {"uri", "recursive"}
            assert by_name["rm"].annotations.destructive_hint is True
            assert by_name["rm"].annotations.idempotent_hint is True
            assert by_name["mv"].annotations.idempotent_hint is False
            deleted = await client.call_tool("rm", {"uri": "viking://~/memories/note.md"})
            assert not deleted.is_error
            assert (
                deleted.content[0].text == "Deleted: viking://user/protocol-user/memories/note.md"
            )
            rm.assert_awaited_once()
            assert rm.await_args.kwargs["recursive"] is False

            result = await client.call_tool(
                "write", {"uri": "viking://resources/a.md", "content": "denied"}
            )
            assert result.is_error
            assert result.structured_content["error"]["code"] == "PERMISSION_DENIED"
            assert isinstance(result.content[0], TextContent)
            assert result.content[0].text == "PERMISSION_DENIED: write permission required"
    assert write.await_args is not None
    ctx = write.await_args.kwargs["ctx"]
    assert ctx.account_id == "protocol-account"
    assert ctx.user.user_id == "protocol-user"
    assert ctx.actor_peer_id == "protocol-peer"
