"""Malformed request fields must not abort request processing."""

import pytest

from openviking_gateway.capture import capture_messages
from openviking_gateway.protocols import normalize, prefix_chain, strip_thinking, text_content
from openviking_gateway.tool_catalog import reply_block_reason
from openviking_gateway.tool_protocols import tool_protocol

ODD = {"type": "string"}
TOOL = {
    "type": "function",
    "function": {"name": "openviking_read", "description": "Read", "parameters": {}},
}


def malformed():
    return {
        "role": "user",
        "type": ODD,
        "content": [{"type": ODD, "text": "hello"}, {"type": "text", "text": ODD}],
    }


def test_protocol_helpers_ignore_object_types():
    message = malformed()
    assert normalize([message])[0]["type"] == ODD
    assert len(prefix_chain([message])) == 1
    assert text_content(message) == ""
    assert strip_thinking([message])[0]["content"][0]["type"] == ODD


def test_capture_and_responses_ignore_object_types():
    message = malformed()
    message["content"].append({"type": "text", "text": "valid text"})
    assert capture_messages([message], ["a"]) == [
        {
            "role": "user",
            "parts": [{"type": "text", "text": "valid text"}],
            "source_message_ids": ["gateway:a"],
        }
    ]
    protocol = tool_protocol("responses")
    assert protocol.accepts_context(message)
    assert not protocol.is_reply(message)


@pytest.mark.parametrize(
    ("body", "reason"),
    [
        ({"text": None}, ""),
        ({"output_config": None}, ""),
        ({"text": {"format": None}}, ""),
        ({"text": {"format": "json"}}, "tools_structured_output"),
        ({"output_config": {"format": {"type": "json_schema"}}}, "tools_structured_output"),
        ({"response_format": "json"}, "tools_structured_output"),
    ],
)
def test_reply_block_reason_tolerates_malformed_output_settings(body, reason):
    assert reply_block_reason(body) == reason


@pytest.mark.parametrize(
    ("tools", "reason"),
    [
        (None, ""),
        ([], ""),
        ("", ""),
        ("not-a-list", "tools_non_function"),
        ({"name": "find"}, "tools_non_function"),
        ([None], "tools_non_function"),
        ([{"type": "function"}], ""),
        ([{"type": "custom"}], "tools_non_function"),
    ],
)
def test_chat_tool_block_reason_tolerates_malformed_tools(tools, reason):
    assert tool_protocol("chat").block_reason({"tools": tools}) == reason


@pytest.mark.parametrize(
    ("protocol", "expected", "include"),
    [
        ("chat", TOOL, None),
        (
            "anthropic",
            {"name": "openviking_read", "description": "Read", "input_schema": {}},
            None,
        ),
        (
            "responses",
            {
                "type": "function",
                "name": "openviking_read",
                "description": "Read",
                "parameters": {},
                "strict": False,
            },
            ["reasoning.encrypted_content"],
        ),
    ],
)
def test_add_tools_tolerates_null_optional_lists(protocol, expected, include):
    body = {"tools": None}
    if protocol == "responses":
        body["include"] = None
    tool_protocol(protocol).add_tools(body, [TOOL])
    assert body["tools"] == [expected]
    if include is not None:
        assert body["include"] == include


@pytest.mark.parametrize(
    ("protocol", "field", "extra"),
    [
        ("chat", "messages", {"tools": None}),
        ("anthropic", "messages", {"output_config": None}),
        ("responses", "input", {"store": False, "text": None}),
    ],
)
async def test_prepare_tolerates_null_optional_request_fields(
    setup_kernel, credential, policy, protocol, field, extra
):
    kernel, _, viking, _ = setup_kernel
    policy.update(gateway_tools=True, recall=False, capture=False)
    body = {"model": "model", field: [{"role": "user", "content": "Hello"}], **extra}
    prepared = await kernel.prepare(
        body,
        protocol,
        {"x-openviking-session": "null-optional-fields"},
        credential,
        {"id": "upstream"},
        policy,
    )
    assert prepared.tools_active
    assert "degradation" not in prepared.metrics
    assert prepared.root["tools"] and viking.tool_keys
