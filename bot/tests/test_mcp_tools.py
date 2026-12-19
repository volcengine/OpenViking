# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Regression tests for MCP server tool discovery pagination."""

from contextlib import AsyncExitStack, asynccontextmanager
from types import SimpleNamespace
from unittest.mock import patch

import pytest
from vikingbot.agent.tools.mcp import connect_mcp_servers
from vikingbot.agent.tools.registry import ToolRegistry


def _make_tool_def(name: str) -> SimpleNamespace:
    return SimpleNamespace(
        name=name,
        description=f"Description for {name}",
        inputSchema={"type": "object", "properties": {}},
    )


def _make_server_cfg(enabled_tools: list[str] | None = None) -> SimpleNamespace:
    return SimpleNamespace(
        type="stdio",
        command="fake-mcp-server",
        args=[],
        env=None,
        url=None,
        headers=None,
        enabled_tools=enabled_tools if enabled_tools is not None else ["*"],
        tool_timeout=30,
    )


class _FakeClientSession:
    def __init__(self, pages: dict[str | None, SimpleNamespace]):
        self._pages = pages
        self.cursors: list[str | None] = []

    async def __aenter__(self):
        return self

    async def __aexit__(self, exc_type, exc, tb):
        return False

    async def initialize(self):
        return SimpleNamespace()

    async def list_tools(self, cursor: str | None = None):
        self.cursors.append(cursor)
        return self._pages[cursor]


@asynccontextmanager
async def _fake_stdio_client(_params):
    yield (object(), object())


@pytest.mark.asyncio
async def test_connect_mcp_servers_paginates_list_tools():
    pages = {
        None: SimpleNamespace(tools=[_make_tool_def("tool_a")], nextCursor="page-2"),
        "page-2": SimpleNamespace(tools=[_make_tool_def("tool_b")], nextCursor="page-3"),
        "page-3": SimpleNamespace(tools=[_make_tool_def("tool_c")], nextCursor=None),
    }
    session = _FakeClientSession(pages)
    registry = ToolRegistry()

    with (
        patch("mcp.client.stdio.stdio_client", _fake_stdio_client),
        patch("mcp.ClientSession", return_value=session),
    ):
        async with AsyncExitStack() as stack:
            await connect_mcp_servers({"srv": _make_server_cfg()}, registry, stack)

    assert session.cursors == [None, "page-2", "page-3"]
    assert registry.has("mcp_srv_tool_a")
    assert registry.has("mcp_srv_tool_b")
    assert registry.has("mcp_srv_tool_c")


@pytest.mark.asyncio
async def test_connect_mcp_servers_enabled_tools_on_later_page():
    pages = {
        None: SimpleNamespace(tools=[_make_tool_def("tool_a")], nextCursor="page-2"),
        "page-2": SimpleNamespace(tools=[_make_tool_def("tool_b")], nextCursor=None),
    }
    session = _FakeClientSession(pages)
    registry = ToolRegistry()

    with (
        patch("mcp.client.stdio.stdio_client", _fake_stdio_client),
        patch("mcp.ClientSession", return_value=session),
    ):
        async with AsyncExitStack() as stack:
            await connect_mcp_servers(
                {"srv": _make_server_cfg(enabled_tools=["tool_b"])},
                registry,
                stack,
            )

    assert session.cursors == [None, "page-2"]
    assert not registry.has("mcp_srv_tool_a")
    assert registry.has("mcp_srv_tool_b")


@pytest.mark.asyncio
async def test_connect_mcp_servers_stops_on_repeated_cursor():
    pages = {
        None: SimpleNamespace(tools=[_make_tool_def("tool_a")], nextCursor="loop"),
        "loop": SimpleNamespace(tools=[_make_tool_def("tool_b")], nextCursor="loop"),
    }
    session = _FakeClientSession(pages)
    registry = ToolRegistry()

    with (
        patch("mcp.client.stdio.stdio_client", _fake_stdio_client),
        patch("mcp.ClientSession", return_value=session),
    ):
        async with AsyncExitStack() as stack:
            await connect_mcp_servers({"srv": _make_server_cfg()}, registry, stack)

    assert session.cursors == [None, "loop"]
    assert registry.has("mcp_srv_tool_a")
    assert registry.has("mcp_srv_tool_b")


@pytest.mark.asyncio
async def test_connect_mcp_servers_single_page_without_next_cursor():
    pages = {
        None: SimpleNamespace(tools=[_make_tool_def("only_tool")], nextCursor=None),
    }
    session = _FakeClientSession(pages)
    registry = ToolRegistry()

    with (
        patch("mcp.client.stdio.stdio_client", _fake_stdio_client),
        patch("mcp.ClientSession", return_value=session),
    ):
        async with AsyncExitStack() as stack:
            await connect_mcp_servers({"srv": _make_server_cfg()}, registry, stack)

    assert session.cursors == [None]
    assert registry.has("mcp_srv_only_tool")
