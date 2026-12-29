# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

"""Tests for VikingBot MCP transport inference."""

from contextlib import AsyncExitStack
from types import SimpleNamespace

import mcp
import mcp.client.sse as mcp_sse
import mcp.client.streamable_http as mcp_streamable_http
import pytest
from vikingbot.agent.tools.mcp import _infer_http_transport_type, connect_mcp_servers
from vikingbot.agent.tools.registry import ToolRegistry


@pytest.mark.parametrize(
    ("url", "expected"),
    [
        ("http://127.0.0.1:8000/sse", "sse"),
        ("http://127.0.0.1:8000/sse/", "sse"),
        ("http://127.0.0.1:8000/sse?project=alpha", "sse"),
        ("http://127.0.0.1:8000/sse/?project=alpha&token=1", "sse"),
        ("https://example.com/api/v1/sse?project=alpha#frag", "sse"),
        ("http://127.0.0.1:8000/mcp", "streamableHttp"),
        ("http://127.0.0.1:8000/mcp?redirect=/sse", "streamableHttp"),
        ("http://127.0.0.1:8000/not_sse?project=alpha", "streamableHttp"),
    ],
)
def test_infer_http_transport_type(url: str, expected: str) -> None:
    assert _infer_http_transport_type(url) == expected


@pytest.mark.asyncio
async def test_connect_mcp_servers_uses_sse_and_preserves_query_string(monkeypatch) -> None:
    called: list[tuple[str, str]] = []

    def fake_sse_client(url: str, **_kwargs):
        called.append(("sse", url))
        return ("sse-transport", url)

    def fake_streamable_http_client(url: str, **_kwargs):
        called.append(("streamableHttp", url))
        return ("http-transport", url)

    class FakeClient:
        def __init__(self, transport):
            self._transport = transport

        async def __aenter__(self):
            return self

        async def __aexit__(self, exc_type, exc, tb):
            return False

        async def list_tools(self):
            return SimpleNamespace(
                tools=[
                    SimpleNamespace(
                        name="echo",
                        description="Echo input",
                        input_schema={"type": "object", "properties": {}},
                    )
                ]
            )

    monkeypatch.setattr(mcp_sse, "sse_client", fake_sse_client)
    monkeypatch.setattr(mcp_streamable_http, "streamable_http_client", fake_streamable_http_client)
    monkeypatch.setattr(mcp, "Client", FakeClient)

    url = "http://127.0.0.1:8000/sse?project=alpha"
    cfg = SimpleNamespace(
        type=None,
        command=None,
        args=[],
        env=None,
        url=url,
        headers=None,
        tool_timeout=30,
        enabled_tools=["*"],
    )
    registry = ToolRegistry()
    async with AsyncExitStack() as stack:
        await connect_mcp_servers({"demo": cfg}, registry, stack)

    assert called == [("sse", url)]
    assert registry.get("mcp_demo_echo") is not None
