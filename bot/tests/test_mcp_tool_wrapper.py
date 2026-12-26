# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

import json

import pytest
from mcp.types import CallToolResult, TextContent, Tool
from vikingbot.agent.tools.base import ToolContext
from vikingbot.agent.tools.mcp import MCPToolWrapper


class _FakeSession:
    def __init__(self, result: CallToolResult):
        self._result = result
        self.calls: list[tuple[str, dict]] = []

    async def call_tool(self, name: str, arguments: dict | None = None) -> CallToolResult:
        self.calls.append((name, arguments or {}))
        return self._result


def _wrapper(result: CallToolResult) -> MCPToolWrapper:
    tool = Tool(
        name="lookup",
        description="Look up a value.",
        input_schema={"type": "object", "properties": {}},
    )
    return MCPToolWrapper(_FakeSession(result), "demo", tool)


@pytest.mark.asyncio
async def test_structured_content_is_returned_as_json_when_content_is_empty():
    wrapper = _wrapper(CallToolResult(content=[], structured_content={"count": 7}))

    output = await wrapper.execute(ToolContext())

    assert json.loads(output) == {"count": 7}


@pytest.mark.asyncio
async def test_empty_structured_object_is_not_treated_as_no_output():
    wrapper = _wrapper(CallToolResult(content=[], structured_content={}))

    output = await wrapper.execute(ToolContext())

    assert output == "{}"


@pytest.mark.asyncio
async def test_text_content_takes_precedence_over_structured_content():
    result = CallToolResult(
        content=[TextContent(type="text", text="count is 7")],
        structured_content={"count": 7},
    )
    wrapper = _wrapper(result)

    output = await wrapper.execute(ToolContext())

    assert output == "count is 7"


@pytest.mark.asyncio
async def test_truly_empty_result_still_reports_no_output():
    wrapper = _wrapper(CallToolResult(content=[]))

    output = await wrapper.execute(ToolContext())

    assert output == "(no output)"


@pytest.mark.asyncio
async def test_error_result_keeps_error_prefix():
    result = CallToolResult(
        content=[TextContent(type="text", text="not found")],
        is_error=True,
    )
    wrapper = _wrapper(result)

    output = await wrapper.execute(ToolContext())

    assert output == "Error: MCP tool 'mcp_demo_lookup' failed: not found"
