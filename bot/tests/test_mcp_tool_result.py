"""VikingBot should keep successful structured-only MCP tool results."""

import json

import pytest
from mcp import Client, types
from mcp.server import MCPServer
from vikingbot.agent.tools.base import ToolContext
from vikingbot.agent.tools.mcp import MCPToolWrapper


async def _execute(result: types.CallToolResult) -> str:
    server = MCPServer("demo")

    @server.tool()
    def lookup() -> types.CallToolResult:
        return result

    async with Client(server) as client:
        tool = (await client.list_tools()).tools[0]
        return await MCPToolWrapper(client, "demo", tool).execute(ToolContext())


@pytest.mark.parametrize("value", [{"city": "成都", "count": 7}, {}, [], 0, False, ""])
async def test_structured_only_tool_result(value):
    output = await _execute(types.CallToolResult(content=[], structured_content=value))
    parsed = json.loads(output)
    assert parsed == value
    assert type(parsed) is type(value)


@pytest.mark.parametrize("texts", [[""], ["", ""], [" \t\n"]])
async def test_blank_text_falls_back_to_structured_content(texts):
    result = types.CallToolResult(
        content=[types.TextContent(type="text", text=text) for text in texts],
        structured_content={"count": 7},
    )
    assert json.loads(await _execute(result)) == {"count": 7}


async def test_text_takes_precedence_over_structured_content():
    text = "  summary\n"
    result = types.CallToolResult(
        content=[types.TextContent(type="text", text=text)],
        structured_content={"count": 7},
    )
    assert await _execute(result) == text


async def test_empty_tool_result_keeps_placeholder():
    assert await _execute(types.CallToolResult(content=[])) == "(no output)"


async def test_error_result_keeps_failure_prefix():
    result = types.CallToolResult(content=[], structured_content={"count": 7}, is_error=True)
    assert await _execute(result) == "Error: MCP tool 'mcp_demo_lookup' failed: (no output)"


async def test_error_result_keeps_error_text():
    result = types.CallToolResult(
        content=[types.TextContent(type="text", text="not found")],
        structured_content={"count": 7},
        is_error=True,
    )
    assert await _execute(result) == "Error: MCP tool 'mcp_demo_lookup' failed: not found"
