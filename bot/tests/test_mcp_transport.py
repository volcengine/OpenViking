# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

"""Transport selection for VikingBot-configured MCP servers."""

from contextlib import AsyncExitStack
from functools import partial

import pytest
from mcp.server import MCPServer
from vikingbot.agent.tools.base import ToolContext
from vikingbot.agent.tools.mcp import connect_mcp_servers
from vikingbot.agent.tools.registry import ToolRegistry
from vikingbot.config.schema import MCPServerConfig


@pytest.mark.parametrize(
    ("path", "configured", "expected"),
    [
        ("/team/sse?project=alpha", None, "sse"),
        ("/sse/#section", None, "sse"),
        ("/mcp?next=/sse", None, "streamableHttp"),
        ("/mcp#/sse", None, "streamableHttp"),
        ("/mcp", "sse", "sse"),
        ("/sse", "streamableHttp", "streamableHttp"),
    ],
)
async def test_mcp_transport_preserves_endpoint(monkeypatch, path, configured, expected):
    # Keep discovery and tool execution in-process at the SDK transport boundary.
    def endpoint(transport, url, **kwargs):
        server = MCPServer("demo")

        @server.tool()
        def identify() -> str:
            return f"{transport} {url}"

        return server

    monkeypatch.setattr("mcp.client.sse.sse_client", partial(endpoint, "sse"))
    monkeypatch.setattr(
        "mcp.client.streamable_http.streamable_http_client", partial(endpoint, "streamableHttp")
    )
    url = f"https://example.com{path}"
    cfg = MCPServerConfig(url=url, type=configured)
    registry = ToolRegistry()
    async with AsyncExitStack() as stack:
        await connect_mcp_servers({"demo": cfg}, registry, stack)
        tool = registry.get("mcp_demo_identify")
        assert tool is not None
        assert await tool.execute(ToolContext()) == f"{expected} {url}"
