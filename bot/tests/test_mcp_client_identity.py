# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Regression coverage for issue #5830: VikingBot MCP sessions must report an
OpenViking-owned client identity instead of the embedded MCP SDK default.

``connect_mcp_servers`` used to construct the MCP client without any
``client_info``, so servers only saw the SDK's built-in default identity.
After the fix, VikingBot sends ``{"name": "openviking-vikingbot",
"version": <installed openviking version>}`` to every server across all three
supported transports (stdio / sse / streamableHttp).
"""

from __future__ import annotations

import asyncio
from contextlib import AsyncExitStack
from types import SimpleNamespace

import pytest
import vikingbot
from mcp.types import Implementation as MCPImplementation
from vikingbot import __version__ as _VKB_VERSION
from vikingbot.agent.tools.mcp import (
    _MCP_CLIENT_INFO_NAME,
    connect_mcp_servers,
)
from vikingbot.agent.tools.registry import ToolRegistry
from vikingbot.config.schema import MCPServerConfig


def _install_fake_client(monkeypatch) -> dict[str, object]:
    """Replace ``mcp.Client`` with a recorder that captures init kwargs."""

    captured: dict[str, object] = {}

    class _FakeClient:
        def __init__(self, server, **kwargs):
            captured["server"] = server
            captured["kwargs"] = kwargs

        async def __aenter__(self):
            return self

        async def __aexit__(self, exc_type, exc, tb):
            return None

        async def list_tools(self):
            captured["list_tools"] = True
            return SimpleNamespace(tools=[])

    monkeypatch.setattr("mcp.Client", _FakeClient)
    return captured


@pytest.mark.parametrize(
    "transport_type",
    ["stdio", "sse", "streamableHttp"],
)
def test_connect_mcp_servers_sends_openviking_client_identity(monkeypatch, transport_type):
    """Each transport must pass an OpenViking-owned ``client_info`` to Client."""

    captured = _install_fake_client(monkeypatch)

    cfg = MCPServerConfig(
        type=transport_type,
        command="ignored-stdio-command" if transport_type == "stdio" else "",
        args=[],
        url="http://localhost:0/mcp" if transport_type != "stdio" else "",
        enabled_tools=["*"],
    )

    async def _run():
        async with AsyncExitStack() as stack:
            registry = ToolRegistry()
            await connect_mcp_servers({"fixture": cfg}, registry, stack)

    asyncio.run(_run())

    assert captured.get("list_tools") is True, f"MCP session was never used for {transport_type!r}"
    kwargs = captured["kwargs"]
    assert "client_info" in kwargs, (
        f"connect_mcp_servers did not pass client_info for {transport_type!r}: "
        f"got kwargs={kwargs!r}"
    )
    client_info = kwargs["client_info"]
    assert isinstance(client_info, MCPImplementation)
    assert client_info.name == "openviking-vikingbot"
    assert client_info.version == _VKB_VERSION
    assert _VKB_VERSION == vikingbot.__version__


def test_module_level_client_info_name_is_stable():
    """The MCP client name is part of the contract — guard against accidental edits."""

    assert _MCP_CLIENT_INFO_NAME == "openviking-vikingbot"
