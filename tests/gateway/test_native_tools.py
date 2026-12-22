"""Native wire contracts: hidden calls, exact replay and one visible stream."""

import asyncio
import contextlib
import copy
from types import SimpleNamespace

import httpx
import orjson
import pytest
from aiohttp import web
from fixtures import interactions as google
from test_app import enable_tools

from openviking_gateway.protocols import SSEDecoder, heartbeat
from openviking_gateway.sealing import Walker
from openviking_gateway.storage import digest
from openviking_gateway.tool_loop import RETURNED, HiddenToolLoop
from openviking_gateway.tool_protocols import ResponseCapture, tool_protocol
from openviking_gateway.tool_protocols.common import ToolLoopError, ToolRound, sse
from openviking_gateway.tool_protocols.interactions import InteractionsProtocol
from openviking_gateway.tool_protocols.responses import ResponsesProtocol, response_error_code

PATHS = {
    "responses": "/v1/responses",
    "anthropic": "/v1/messages",
    "interactions": "/v1/interactions",
}
OUTPUT = {"responses": "output", "anthropic": "content", "interactions": "steps"}
# How each stored protocol names a parent, and its replies' ids in these tests.
CHAIN = {
    "responses": ("previous_response_id", "resp_"),
    "interactions": ("previous_interaction_id", "int_"),
}


def user_item(protocol, text):
    if protocol == "interactions":
        return {"type": "user_input", "content": [{"type": "text", "text": text}]}
    return {"role": "user", "content": text}


def result_item(protocol, identifier, text):
    """The client's own tool result, as an item of the history."""
    if protocol == "interactions":
        result = [{"type": "text", "text": text}]
        return {"type": "function_result", "call_id": identifier, "name": "shell", "result": result}
    if protocol == "responses":
        return {"type": "function_call_output", "call_id": identifier, "output": text}
    block = {"type": "tool_result", "tool_use_id": identifier, "content": text}
    return {"role": "user", "content": [block]}


def merged_outputs(steps):
    """Reply steps as the AI SDK resends them: adjacent model_output steps become one."""
    merged = []
    for step in steps:
        if merged and step["type"] == merged[-1]["type"] == "model_output":
            merged[-1] = {**step, "content": [*merged[-1]["content"], *step["content"]]}
        else:
            merged.append(step)
    return merged


@pytest.mark.parametrize(
    ("detail", "expected"),
    [
        ({"code": "invalid_prompt"}, "invalid_prompt"),
        ({"code": "upstream_rate_limit"}, "rate_limit_exceeded"),
        ({"type": "rate_limit_error"}, "rate_limit_exceeded"),
        ({"code": "provider_capacity"}, "server_error"),
    ],
)
def test_responses_upstream_error_code_is_schema_compatible(detail, expected):
    assert response_error_code(detail) == expected


def test_responses_stream_uses_closed_items_when_terminal_output_is_empty():
    protocol = ResponsesProtocol({"stream": True})
    protocol.begin()
    items = [
        {
            "type": "reasoning",
            "id": "rs_1",
            "summary": [],
            "encrypted_content": "opaque-signature",
        },
        {
            "type": "message",
            "id": "msg_1",
            "role": "assistant",
            "status": "completed",
            "content": [{"type": "output_text", "text": "Found blue", "annotations": []}],
        },
        {
            "type": "function_call",
            "id": "fc_1",
            "call_id": "call_1",
            "name": "lookup",
            "arguments": '{"query":"blue"}',
            "status": "completed",
        },
    ]

    for index, item in enumerate(items):
        initial = copy.deepcopy(item)
        if item["type"] == "message":
            initial["content"] = []
        if item["type"] == "function_call":
            initial["arguments"] = ""
        protocol.accumulate(
            {"type": "response.output_item.added", "output_index": index, "item": initial}
        )
        protocol.accumulate(
            {"type": "response.output_item.done", "output_index": index, "item": item}
        )

    protocol.accumulate(
        {
            "type": "response.completed",
            "response": {"status": "completed", "output": [], "usage": {"input_tokens": 10}},
        }
    )

    result = protocol.end()

    assert result.output == items
    assert result.calls == [
        {
            "id": "call_1",
            "type": "function",
            "function": {"name": "lookup", "arguments": '{"query":"blue"}'},
        }
    ]
    assert result.usage == {"input_tokens": 10}


@pytest.mark.parametrize(("index", "closed"), [(0, False), (1, True)])
def test_responses_stream_still_rejects_incomplete_or_gapped_sparse_output(index, closed):
    protocol = ResponsesProtocol({"stream": True})
    protocol.begin()
    item = {"type": "message", "id": "msg_1", "role": "assistant", "content": []}
    protocol.accumulate({"type": "response.output_item.added", "output_index": index, "item": item})
    if closed:
        protocol.accumulate(
            {"type": "response.output_item.done", "output_index": index, "item": item}
        )
    protocol.accumulate(
        {
            "type": "response.completed",
            "response": {"status": "completed", "output": [], "usage": {}},
        }
    )

    with pytest.raises(ToolLoopError, match="Responses output items are missing"):
        protocol.end()


def test_interactions_stream_assembles_documented_events():
    def read(stream, streaming=True):
        adapter = InteractionsProtocol({"stream": streaming})
        adapter.begin()
        for frame in SSEDecoder().feed(stream):
            if value := SSEDecoder.data(frame):
                adapter.accumulate(value)
        return adapter

    text = read(google.TEXT_STREAM).end()
    assert text.output == [
        {"type": "thought", "signature": "..."},
        {
            "type": "model_output",
            "content": [
                {"type": "text", "text": "1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13,"},
            ],
        },
    ]
    assert (text.calls, text.tool_stop, text.id) == ([], False, "v1_...")
    assert text.usage["total_thought_tokens"] == 245

    called = read(google.CALL_STREAM).end()
    summary = "The user wants weather data for Boston. I'll call the get_weather tool."
    assert called.output == [
        {"type": "thought", "summary": [{"type": "text", "text": summary}]},
        {
            "type": "function_call",
            "id": "fc_1",
            "name": "get_weather",
            "arguments": {"location": "Boston, MA"},
        },
    ]
    assert called.calls == [
        {
            "id": "fc_1",
            "type": "function",
            "function": {"name": "get_weather", "arguments": '{"location":"Boston, MA"}'},
        }
    ]
    assert (called.tool_stop, called.id) == (True, "int_1")

    # One step's events, as in a stream resumed there; deltas of a step never started are ignored.
    split = read(b"\n\n".join(google.SPLIT_ARGUMENTS.split(b"\n\n")[1:]))
    assert not split.steps
    split = read(google.SPLIT_ARGUMENTS).steps[1]
    assert split["signature"] == "..."
    assert split["arguments"] == {
        "content": "Soft rain taps the pane,\nCool drops wake the quiet earth.\n",
        "path": "rain.txt",
    }

    # The search result is resent as streamed: the page shows no deltas with its results.
    tools = read(google.MULTI_TOOL_STREAM).end()
    assert tools.output == [
        {
            "type": "google_search_call",
            "id": "mkutnkgn",
            "signature": "...",
            "arguments": {"queries": ["largest mountain in Europe"]},
        },
        {
            "type": "google_search_result",
            "call_id": "mkutnkgn",
            "signature": "...",
            "is_error": False,
        },
        {"type": "thought", "signature": "..."},
        {
            "type": "function_call",
            "id": "ktr5aysg",
            "name": "get_weather",
            "arguments": {"location": "Mount Elbrus, Russia"},
        },
    ]

    thinking = read(google.THINKING_STREAM)
    thought, answer = thinking.end().output
    assert thought == {
        "type": "thought",
        "signature": "EpoGCpcGAXLI2nx/...",
        "summary": [
            {"type": "text", "text": "**Evaluating the clues**\n\nI'm considering..."},
        ],
    }
    assert answer["content"] == [
        {
            "type": "text",
            "text": "Based on the clues provided, here is the answer to your question...",
        }
    ]
    walker = Walker(set())
    walker.structure([thought], ("input",))
    assert not walker.slots
    # Each summary delta is an item of its own.
    item = {"type": "text", "text": "More."}
    delta = {"type": "thought_summary", "content": item}
    thinking.accumulate({"event_type": "step.delta", "index": 0, "delta": delta})
    # The OpenAPI file leaves the content optional.
    empty = {"type": "thought_summary"}
    thinking.accumulate({"event_type": "step.delta", "index": 0, "delta": empty})
    assert thinking.steps[0]["summary"] == [*thought["summary"][:1], item]


async def test_interactions_input_forms(setup_kernel, credential, policy):
    def roles(value):
        return [m.get("role") for m in InteractionsProtocol.view(steps(value))]

    def steps(value):
        return InteractionsProtocol.messages({"input": value})

    part = {"type": "text", "text": "Hi"}
    for value in ("Hi", part, [part]):
        assert steps(value) == [{"type": "user_input", "content": [part]}]
        assert roles(value) == ["user"]
    result = google.RESULT_REQUEST["input"]
    assert steps(result) == [result] and roles(result) == ["tool"]
    history = [*google.STATELESS_RESULT_REQUEST["input"], *google.SYSTEM_INPUT]
    assert steps(history) is history
    assert roles(history) == ["user", None, None, "tool", "system", "user"]
    replies = [InteractionsProtocol.is_reply(m) for m in history]
    assert replies == [False, True, True, False, False, False]
    assert replies == [InteractionsProtocol.is_reply(m) for m in InteractionsProtocol.view(history)]

    for step in (history[0], history[-1]):
        extended = dict(step)
        InteractionsProtocol.append_context(extended, "context")
        assert extended["content"][-1] == {"type": "text", "text": "context"}
        assert len(extended["content"]) == 2

    # A client that merges adjacent outputs resends the same reply; what goes out stays split.
    lead = "> OpenViking recall: 1 item — a\n\n"
    texts = [{"type": "text", "text": text} for text in (lead, "One", "Two")]
    split = [{"type": "model_output", "content": [text]} for text in texts]
    merged = [{"type": "model_output", "content": texts}]
    split = InteractionsProtocol.strip_lead(split)
    merged = InteractionsProtocol.strip_lead(merged)
    assert [step["content"] for step in split] == [texts[1:2], texts[2:]]
    assert [step["content"] for step in merged] == [texts[1:]]
    chain = InteractionsProtocol.history_chain
    assert chain(split) == chain(merged) * 2

    kernel, _, _, _ = setup_kernel
    policy.update(recall=False)
    for value in ("Hi there", part, [part], [*history[:1], *split, *history[-1:]]):
        body = {"model": "model", "input": value}
        prepared = await kernel.prepare(body, "interactions", {}, credential, {"id": "u"}, policy)
        assert prepared.kind == "user" and prepared.body == body


@pytest.mark.parametrize("reply", [google.TEXT_REPLY, google.CALL_REPLY, google.RESULT_REPLY])
def test_interactions_reply_ignores_echoed_input_steps(reply):
    capture = ResponseCapture("interactions")
    capture.nonstream(reply)
    assert capture.output == reply["steps"][1:]
    assert capture.handoff == (reply is google.CALL_REPLY)
    assert capture.complete != capture.handoff


def native_response(protocol, number, *, owned=False, mixed=False, custom=False):
    if protocol == "chat":
        calls = []
        if owned:
            function = {"name": "openviking_search", "arguments": '{"query":"blue"}'}
            calls.append({"id": f"gateway-{number}", "type": "function", "function": function})
        if mixed:
            function = {"name": "shell", "arguments": '{"command":"pwd"}'}
            calls.append({"id": "client-1", "type": "function", "function": function})
        message = {"role": "assistant", "content": f"answer-{number}"}
        if calls:
            message["tool_calls"] = calls
        return {
            "id": f"chatcmpl-{number}",
            "object": "chat.completion",
            "model": "model",
            "choices": [
                {
                    "index": 0,
                    "message": message,
                    "finish_reason": "tool_calls" if calls else "stop",
                }
            ],
            "usage": {"prompt_tokens": 110000, "completion_tokens": 20, "total_tokens": 110020},
        }
    if protocol == "anthropic":
        output = [
            {
                "type": "thinking",
                "thinking": f"reason-{number}",
                "signature": f"opaque-signature-{number}",
            },
            {"type": "redacted_thinking", "data": f"opaque-redacted-{number}"},
            {"type": "text", "text": f"answer-{number}", "citations": []},
        ]
        if owned:
            output.append(
                {
                    "type": "tool_use",
                    "id": f"gateway-{number}",
                    "name": "openviking_search",
                    "input": {"query": "blue"},
                }
            )
        if mixed:
            output.append(
                {"type": "tool_use", "id": "client-1", "name": "shell", "input": {"command": "pwd"}}
            )
        return {
            "id": f"msg_{number}",
            "type": "message",
            "role": "assistant",
            "model": "model",
            "content": output,
            "stop_reason": "tool_use" if owned or mixed else "end_turn",
            "stop_sequence": None,
            "usage": {"input_tokens": 110000, "output_tokens": 20, "cache_read_input_tokens": 1000},
        }
    if protocol == "interactions":
        steps = [
            {
                "type": "thought",
                "signature": f"opaque-signature-{number}",
                "summary": [{"type": "text", "text": f"reason-{number}"}],
            },
            {"type": "model_output", "content": [{"type": "text", "text": f"answer-{number}"}]},
        ]
        for present, identifier, name, arguments in (
            (owned, f"gateway-{number}", "openviking_search", {"query": "blue"}),
            (mixed, "client-1", "shell", {"command": "pwd"}),
        ):
            if present:
                call = {"type": "function_call", "id": identifier, "name": name}
                steps.append({**call, "arguments": arguments})
        return {
            "id": f"int_{number}",
            "object": "interaction",
            "model": "model",
            "status": "requires_action" if owned or mixed else "completed",
            "steps": steps,
            "usage": {
                "total_input_tokens": 110000,
                "input_tokens_by_modality": [{"modality": "text", "tokens": 110000}],
                "total_cached_tokens": 1000,
                "total_output_tokens": 15,
                "total_thought_tokens": 5,
                "total_tokens": 110020,
            },
        }
    output = [
        {
            "type": "reasoning",
            "id": f"rs_{number}",
            "summary": [],
            "encrypted_content": f"opaque-encrypted-{number}",
        },
        {
            "type": "message",
            "role": "assistant",
            "id": f"msg_{number}",
            "status": "completed",
            "content": [{"type": "output_text", "text": f"answer-{number}", "annotations": []}],
        },
    ]
    if owned:
        output.append(
            {
                "type": "function_call",
                "id": f"fc_{number}",
                "call_id": f"gateway-{number}",
                "name": "openviking_search",
                "arguments": '{"query":"blue"}',
                "status": "completed",
            }
        )
    if mixed:
        output.append(
            {
                "type": "custom_tool_call" if custom else "function_call",
                "id": "fc_client",
                "call_id": "client-1",
                "name": "shell",
                "input" if custom else "arguments": "pwd" if custom else '{"command":"pwd"}',
                "status": "completed",
            }
        )
    return {
        "id": f"resp_{number}",
        "object": "response",
        "model": "model",
        "status": "completed",
        "output": output,
        "usage": {
            "input_tokens": 110000,
            "output_tokens": 20,
            "total_tokens": 110020,
            "input_tokens_details": {"cached_tokens": 1000},
        },
    }


def native_events(protocol, value):
    if protocol == "anthropic":
        events = [
            {
                "type": "message_start",
                "message": {
                    **value,
                    "content": [],
                    "stop_reason": None,
                    "usage": {**value["usage"], "output_tokens": 0},
                },
            }
        ]
        for index, block in enumerate(value["content"]):
            initial = copy.deepcopy(block)
            deltas = []
            for key in ("thinking", "signature", "text"):
                if key in initial:
                    text = initial[key]
                    initial[key] = ""
                    deltas.extend(
                        {"type": key + "_delta", key: fragment} for fragment in (text[:3], text[3:])
                    )
            if block["type"] == "tool_use":
                initial["input"] = {}
                raw = orjson.dumps(block["input"]).decode()
                deltas.extend(
                    {"type": "input_json_delta", "partial_json": fragment}
                    for fragment in (raw[:4], raw[4:])
                )
            events.append({"type": "content_block_start", "index": index, "content_block": initial})
            events.extend(
                {"type": "content_block_delta", "index": index, "delta": delta} for delta in deltas
            )
            events.append({"type": "content_block_stop", "index": index})
        return [
            *events,
            {
                "type": "message_delta",
                "delta": {"stop_reason": value["stop_reason"], "stop_sequence": None},
                "usage": {"output_tokens": value["usage"]["output_tokens"]},
            },
            {"type": "message_stop"},
        ]
    if protocol == "interactions":
        opened = {k: value[k] for k in ("id", "object", "model") if k in value}
        opened["status"] = "in_progress"
        status = {"interaction_id": value["id"], "status": "in_progress"}
        events = [
            {"event_type": "interaction.created", "interaction": opened},
            {"event_type": "interaction.status_update", **status, "event_id": "e1"},
        ]
        for index, step in enumerate(value["steps"]):
            initial = {
                k: v for k, v in step.items() if k not in ("content", "summary", "signature")
            }
            if step["type"] == "function_call":
                initial["arguments"] = {}
                raw = orjson.dumps(step["arguments"]).decode()
                deltas = [
                    {"type": "arguments_delta", "arguments": fragment}
                    for fragment in (raw[:4], raw[4:])
                ]
            elif step["type"] == "thought":
                deltas = [
                    *({"type": "thought_summary", "content": item} for item in step["summary"]),
                    {"type": "thought_signature", "signature": step["signature"]},
                ]
            else:
                text = step["content"][0]["text"]
                deltas = [{"type": "text", "text": fragment} for fragment in (text[:3], text[3:])]
            events += [
                {"event_type": "step.start", "index": index, "step": initial},
                *({"event_type": "step.delta", "index": index, "delta": d} for d in deltas),
                {"event_type": "step.stop", "index": index},
            ]
        ended = {k: v for k, v in value.items() if k != "steps"}
        return [
            *events,
            {
                "event_type": "interaction.status_update",
                "interaction_id": value["id"],
                "status": value["status"],
            },
            {"event_type": "interaction.completed", "interaction": ended, "event_id": "e2"},
        ]
    events = [
        {"type": event, "response": {**value, "status": "in_progress", "output": []}}
        for event in ("response.created", "response.in_progress")
    ]
    for index, item in enumerate(value["output"]):
        initial = copy.deepcopy(item)
        if item["type"] == "function_call":
            initial["arguments"] = ""
        if item["type"] == "message":
            initial["content"] = []
        events.append(
            {"type": "response.output_item.added", "output_index": index, "item": initial}
        )
        if item["type"] == "message":
            part = item["content"][0]
            events.extend(
                [
                    {
                        "type": "response.content_part.added",
                        "output_index": index,
                        "item_id": item["id"],
                        "content_index": 0,
                        "part": {**part, "text": ""},
                    },
                    {
                        "type": "response.output_text.delta",
                        "output_index": index,
                        "item_id": item["id"],
                        "content_index": 0,
                        "delta": part["text"],
                    },
                    {
                        "type": "response.output_text.done",
                        "output_index": index,
                        "item_id": item["id"],
                        "content_index": 0,
                        "text": part["text"],
                    },
                    {
                        "type": "response.content_part.done",
                        "output_index": index,
                        "item_id": item["id"],
                        "content_index": 0,
                        "part": part,
                    },
                ]
            )
        if item["type"] == "function_call":
            for fragment in (item["arguments"][:4], item["arguments"][4:]):
                events.append(
                    {
                        "type": "response.function_call_arguments.delta",
                        "output_index": index,
                        "item_id": item["id"],
                        "delta": fragment,
                    }
                )
            events.append(
                {
                    "type": "response.function_call_arguments.done",
                    "output_index": index,
                    "item_id": item["id"],
                    "arguments": item["arguments"],
                }
            )
        events.append({"type": "response.output_item.done", "output_index": index, "item": item})
    return [*events, {"type": "response.completed", "response": value}]


def stream_bytes(protocol, value):
    """``native_events`` as named events on the wire."""
    data = b"".join(
        b"event: " + (e.get("type") or e["event_type"]).encode() + b"\n" + sse(e)
        for e in native_events(protocol, value)
    )
    return data + b"event: done\ndata: [DONE]\n\n" * (protocol == "interactions")


async def wire_response(request, protocol, value, streaming):
    if not streaming:
        return web.json_response(value)
    response = web.StreamResponse(headers={"Content-Type": "text/event-stream"})
    await response.prepare(request)
    data = stream_bytes(protocol, value)
    # Deliberately split names, JSON and signature deltas at byte boundaries.
    for offset in range(0, len(data), 19):
        await response.write(data[offset : offset + 19])
    await response.write_eof()
    return response


def request_body(protocol, streaming):
    messages = [{"role": "user", "content": "Find blue"}]
    if protocol == "chat":
        function = {"name": "shell", "parameters": {"type": "object"}}
        return {
            "model": "model",
            "messages": messages,
            "stream": streaming,
            "tools": [{"type": "function", "function": function}],
        }
    if protocol == "anthropic":
        return {
            "model": "model",
            "messages": messages,
            "max_tokens": 2048,
            "stream": streaming,
            "thinking": {"type": "enabled", "budget_tokens": 1024},
            "tool_choice": {"type": "auto"},
            "tools": [
                {"name": "shell", "description": "Run shell", "input_schema": {"type": "object"}}
            ],
        }
    if protocol == "interactions":
        return {
            "model": "model",
            "input": [user_item(protocol, "Find blue")],
            "store": False,
            "generation_config": {"max_output_tokens": 2048},
            "stream": streaming,
            "tools": [{"type": "function", "name": "shell", "parameters": {"type": "object"}}],
        }
    return {
        "model": "model",
        "input": messages,
        "store": False,
        "max_output_tokens": 2048,
        "stream": streaming,
        "tools": [{"type": "function", "name": "shell", "parameters": {"type": "object"}}],
    }


def visible_interaction(events):
    """The reply a client assembles from one well-formed Interactions stream."""
    # Google's stream closes with one ``done`` event, whose data is no JSON.
    assert events.pop() is None and None not in events
    kinds = [e["event_type"] for e in events]
    assert kinds[0] == "interaction.created" and kinds[-1] == "interaction.completed"
    assert kinds.count("interaction.created") == kinds.count("interaction.completed") == 1
    assert {e["status"] for e in events if "status" in e} <= {"in_progress"}
    assert not any("event_id" in e for e in events)
    value = copy.deepcopy(events[-1]["interaction"])
    ids = {e["interaction_id"] for e in events if "interaction_id" in e}
    ids |= {e["interaction"].get("id") for e in events if "interaction" in e}
    assert ids == {value["id"]} and "steps" not in value
    starts = [e["index"] for e in events if e["event_type"] == "step.start"]
    assert starts == list(range(len(starts)))
    assert sorted(e["index"] for e in events if e["event_type"] == "step.stop") == starts
    adapter = InteractionsProtocol({"stream": True})
    adapter.begin()
    for event in events:
        adapter.accumulate(event)
    return {**value, "steps": adapter.model_steps()}


def visible_response(protocol, response, streaming):
    if not streaming:
        return response.json()
    events = [SSEDecoder.data(f) for f in SSEDecoder().feed(response.content)]
    if protocol == "interactions":
        return visible_interaction(events)
    assert all(e is not None for e in events)
    assert b"[DONE]" not in response.content
    if protocol == "responses":
        assert [e["sequence_number"] for e in events] == list(range(len(events)))
        assert sum(e["type"] == "response.created" for e in events) == 1
        assert sum(e["type"] == "response.in_progress" for e in events) == 1
        assert sum(e["type"] == "response.completed" for e in events) == 1
        value = events[-1]["response"]
        starts = [e for e in events if e["type"] == "response.output_item.added"]
        assert [e["output_index"] for e in starts] == list(range(len(value["output"])))
        for e in events:
            if "output_index" in e:
                item = value["output"][e["output_index"]]
                assert e.get("item_id", item["id"]) == item["id"]
            if "response" in e:
                assert e["response"]["id"] == value["id"]
        assert [e["item"] for e in events if e["type"] == "response.output_item.done"] == value[
            "output"
        ]
        return value
    assert sum(e["type"] == "message_start" for e in events) == 1
    assert sum(e["type"] == "message_delta" for e in events) == 1
    assert sum(e["type"] == "message_stop" for e in events) == 1
    value = copy.deepcopy(events[0]["message"])
    blocks, arguments = [], {}
    for e in events:
        if e["type"] == "content_block_start":
            assert e["index"] == len(blocks)
            blocks.append(copy.deepcopy(e["content_block"]))
        if e["type"] == "content_block_delta":
            delta, index = e["delta"], e["index"]
            for key in ("text", "thinking", "signature"):
                if key in delta:
                    blocks[index][key] += delta[key]
            if "partial_json" in delta:
                arguments[index] = arguments.get(index, "") + delta["partial_json"]
        if e["type"] == "message_delta":
            value.update(e["delta"])
            value["usage"] = e["usage"]
    for index, raw in arguments.items():
        blocks[index]["input"] = orjson.loads(raw)
    value["content"] = blocks
    return value


NOTICE = '\n\n> OpenViking search: "blue" — done\n\n'


def expected_output(protocol, upstream, show):
    """Visible items of every round, a notice after each round of gateway calls."""
    output = []
    for value in upstream:
        items = value[OUTPUT[protocol]]
        calls = [i for i in items if i["type"] in {"function_call", "custom_tool_call", "tool_use"}]
        output += [i for i in items if i not in calls]
        if show and any(c.get("call_id", c.get("id")).startswith("gateway-") for c in calls):
            text = {"type": "text", "text": NOTICE}
            notice = {
                "responses": {"notice": True},
                "interactions": {"type": "model_output", "content": [text]},
            }
            output.append(notice.get(protocol, text))
        output += [c for c in calls if not c.get("call_id", c.get("id")).startswith("gateway-")]
    return output


def check_notice_events(protocol, response, notices):
    """Each notice streams its head before the call runs, like a model's own text."""
    events = [SSEDecoder.data(f) for f in SSEDecoder().feed(response.content)]
    head, tail = '\n\n> OpenViking search: "blue"', " — done"
    if protocol == "interactions":
        texts = [e for e in events if e and e.get("delta", {}).get("text") == head]
        assert len(texts) == notices
        for delta in texts:
            sequence = [e for e in events if e and e.get("index") == delta["index"]]
            assert sequence[0]["step"] == {"type": "model_output"}
            assert [e["delta"]["text"] for e in sequence[1:-1]] == [head, tail, "\n\n"]
            assert sequence[-1]["event_type"] == "step.stop"
        return
    if protocol == "anthropic":
        starts = [e["index"] for e in events if e["type"] == "content_block_start"]
        assert sorted(e["index"] for e in events if e["type"] == "content_block_stop") == starts
        texts = [e for e in events if e.get("delta", {}).get("text") == head]
        assert len(texts) == notices
        for delta in texts:
            sequence = [e for e in events if e.get("index") == delta["index"]]
            assert [e["type"] for e in sequence] == [
                "content_block_start",
                *["content_block_delta"] * 3,
                "content_block_stop",
            ]
            assert sequence[0]["content_block"] == {"type": "text", "text": ""}
            assert [e["delta"]["text"] for e in sequence[1:4]] == [head, tail, "\n\n"]
        return
    items = [
        e["item"]
        for e in events
        if e["type"] == "response.output_item.done" and "role" in e["item"]
    ]
    items = [i for i in items if i["content"][0]["text"] == NOTICE]
    assert len(items) == notices
    for item in items:
        sequence = [
            e for e in events if e.get("item_id", e.get("item", {}).get("id")) == item["id"]
        ]
        assert [e["type"] for e in sequence] == [
            "response.output_item.added",
            "response.content_part.added",
            *["response.output_text.delta"] * 3,
            "response.output_text.done",
            "response.content_part.done",
            "response.output_item.done",
        ]
        assert len({e["output_index"] for e in sequence}) == 1
        assert all(e["content_index"] == 0 for e in sequence[1:-1])
        assert sequence[0]["item"] == {**item, "status": "in_progress", "content": []}
        assert [e["delta"] for e in sequence[2:5]] == [head, tail, "\n\n"]
        assert sequence[5]["text"] == NOTICE


@pytest.mark.parametrize(
    ("protocol", "stored"),
    [
        ("responses", False),
        ("responses", True),
        ("anthropic", False),
        ("interactions", False),
        ("interactions", True),
    ],
)
@pytest.mark.parametrize("streaming", [False, True])
@pytest.mark.parametrize("mixed", [False, True])
@pytest.mark.parametrize("show", [True, False])
async def test_native_hidden_rounds_exact_replay(
    running_gateway, protocol, stored, streaming, mixed, show
):
    app, client, admin, key, _, writes = running_gateway
    await enable_tools(client, admin, show_tool_calls=show)
    requests, calls, upstream = [], [], []

    async def backend(request):
        if request.path == "/mcp":
            calls.append(await request.json())
            assert request.headers["X-API-Key"] == "user-key"
            return web.json_response(
                {
                    "jsonrpc": "2.0",
                    "id": 1,
                    "result": {"content": [{"type": "text", "text": "blue"}]},
                }
            )
        if request.path != PATHS[protocol]:
            return None
        payload = await request.json()
        requests.append(copy.deepcopy(payload))
        number = len(requests)
        value = native_response(
            protocol, number, owned=number <= (1 if mixed else 2), mixed=mixed and number == 1
        )
        if protocol != "anthropic":
            value["tools"] = payload["tools"]
        if protocol == "interactions" and not stored:
            # What the AI SDK's source says Google sends for a reply it does not keep.
            value.update(id="")
            if not streaming:
                del value["id"]
        upstream.append(value)
        return await wire_response(request, protocol, value, streaming)

    app.state.test_backend["handler"] = backend
    body = request_body(protocol, streaming)
    if stored:
        body.pop("store")
    original = copy.deepcopy(body)
    # Anonymous clients must also reuse the hidden transcript after a tool handoff.
    headers = {"Authorization": "Bearer " + key["key"]}
    response = await client.post(PATHS[protocol], headers=headers, json=body)
    assert response.status_code == 200, response.text
    assert "openviking_search" not in response.text and "gateway-" not in response.text
    if mixed and stored:
        # A client that continues by id never resends its message, so it is written at once.
        assert [m["role"] for w in writes for m in w["messages"]] == ["user"]
    elif mixed:
        assert not writes
    else:
        assert len(writes) == 1 and "answer-3" in str(writes[0]["messages"])
    visible = visible_response(protocol, response, streaming)
    rounds = 1 if mixed else 3
    assert len(requests) == rounds and len(calls) == (1 if mixed else 2)
    shown = visible[OUTPUT[protocol]]
    if protocol == "responses":
        notices = [i for i in shown if i["type"] == "message" and i["content"][0]["text"] == NOTICE]
        assert all(i["id"].startswith("msg_ovgw-") and i["status"] == "completed" for i in notices)
        shown = [{"notice": True} if i in notices else i for i in shown]
    if stored:
        # The id is the first round's, which the provider and the gateway resolve.
        assert visible["id"] == CHAIN[protocol][1] + "1"
    elif protocol == "interactions":
        assert visible.get("id") == ("" if streaming else None)
    # Without notices the reply is exactly the model's visible output.
    assert shown == expected_output(protocol, upstream, show)
    if streaming and show:
        check_notice_events(protocol, response, 1 if mixed else 2)
    if protocol == "interactions":
        assert visible["usage"] == {
            "total_input_tokens": rounds * 110000,
            "input_tokens_by_modality": [{"modality": "text", "tokens": 110000}],
            "total_cached_tokens": rounds * 1000,
            "total_output_tokens": rounds * 15,
            "total_thought_tokens": rounds * 5,
            "total_tokens": rounds * 110020,
        }
    else:
        assert visible["usage"]["input_tokens"] == rounds * 110000
        assert visible["usage"]["output_tokens"] == rounds * 20
    field = "messages" if protocol == "anthropic" else "input"
    output = (
        [{"role": "assistant", "content": visible["content"]}]
        if protocol == "anthropic"
        else visible[OUTPUT[protocol]]
    )
    history = body[field]
    following = (
        result_item(protocol, "client-1", "cwd") if mixed else user_item(protocol, "Continue")
    )
    if protocol == "interactions":
        # The AI SDK's form first; the reply as it was sent then gives the same request.
        body[field] = [*history, *merged_outputs(output), following]
        response = await client.post(PATHS[protocol], headers=headers, json=body)
        assert response.status_code == 200, response.text
    body[field] = [*history, *output, following]
    response = await client.post(PATHS[protocol], headers=headers, json=body)
    assert response.status_code == 200, response.text
    replay = requests[-1]
    assert protocol != "interactions" or replay == requests[-2]
    assert requests[0]["tools"] == replay["tools"]
    limit = {"responses": "max_output_tokens", "interactions": "generation_config"}.get(
        protocol, "max_tokens"
    )
    assert all(r[limit] == original[limit] for r in requests)
    if protocol != "anthropic":
        include = None if stored or protocol == "interactions" else ["reasoning.encrypted_content"]
        assert all(r.get("include") == include for r in requests)
        expected = [*requests[0][field], *upstream[0][OUTPUT[protocol]]]
        assert replay[field][: len(expected)] == expected
        assert replay[field][len(expected)]["call_id"] == "gateway-1"
        assert replay[field][len(expected)]["type"] == (
            "function_result" if protocol == "interactions" else "function_call_output"
        )
        if stored and not mixed:
            # The provider holds each round, so the next one sends only the tool result.
            result = replay[field][len(expected)]
            parent, prefix = CHAIN[protocol]
            assert requests[1] == {**requests[0], parent: prefix + "1", "input": [result]}
            assert requests[2][parent] == prefix + "2"
            assert [i["call_id"] for i in requests[2][field]] == ["gateway-2"]
        elif not mixed:
            assert requests[1][field] == replay[field][: len(requests[1][field])]
            assert requests[2][field] == replay[field][: len(requests[2][field])]
    else:
        assert replay[field][1] == {"role": "assistant", "content": upstream[0]["content"]}
        results = replay[field][2]["content"]
        assert [b["tool_use_id"] for b in results] == (
            ["gateway-1", "client-1"] if mixed else ["gateway-1"]
        )
        if not mixed:
            assert requests[1][field] == replay[field][: len(requests[1][field])]
            assert requests[2][field] == replay[field][: len(requests[2][field])]
    # Notices are visible history only; no model request ever contains one.
    assert not any("> OpenViking" in orjson.dumps(r).decode() for r in requests)
    # Capture remains on the same OV session as the final/client-tool continuation.
    logs = (await client.get("/admin/logs", headers=admin)).json()
    assert len({log["session"] for log in logs}) == 1


@pytest.mark.parametrize("protocol", ["responses", "anthropic"])
@pytest.mark.parametrize("streaming", [False, True])
async def test_native_budget_keeps_client_tools_and_output_limit(
    running_gateway, protocol, streaming
):
    app, client, admin, key, _, _ = running_gateway
    await enable_tools(client, admin, tool_total_tokens=1024)
    requests, calls = [], []

    async def backend(request):
        if request.path == "/mcp":
            calls.append(await request.json())
            return web.json_response(
                {"id": 1, "result": {"content": [{"type": "text", "text": "large result " * 1500}]}}
            )
        if request.path != PATHS[protocol]:
            return None
        requests.append(await request.json())
        number = len(requests)
        value = native_response(protocol, number, owned=number == 1, mixed=number == 2)
        return await wire_response(request, protocol, value, streaming)

    app.state.test_backend["handler"] = backend
    body = request_body(protocol, streaming)
    response = await client.post(
        PATHS[protocol], headers={"Authorization": "Bearer " + key["key"]}, json=body
    )
    assert response.status_code == 200 and "gateway_tool_error" not in response.text
    visible = visible_response(protocol, response, streaming)
    assert len(requests) == 2 and len(calls) == 1
    # A spent budget leaves the client's tools callable; their call is handed off.
    assert requests[1].get("tool_choice") == body.get("tool_choice")
    shown = visible["output"] if protocol == "responses" else visible["content"]
    assert shown[-1]["name"] == "shell"
    limit = "max_tokens" if protocol == "anthropic" else "max_output_tokens"
    assert requests[1][limit] == body[limit]
    assert requests[1]["tools"] == requests[0]["tools"]
    logs = (await client.get("/admin/logs", headers=admin)).json()
    assert logs[0]["tool_stop_reason"] == "token_budget"


@pytest.mark.parametrize("own_session", [False, True])
@pytest.mark.parametrize("protocol", ["responses", "anthropic"])
async def test_subagent_resending_tool_history_replays_it_but_cannot_call(
    running_gateway, protocol, own_session
):
    app, client, admin, key, _, _ = running_gateway
    await enable_tools(client, admin)
    requests, calls = [], []

    async def backend(request):
        if request.path == "/mcp":
            calls.append(await request.json())
            return web.json_response({"id": 1, "result": {"content": []}})
        if request.path != PATHS[protocol]:
            return None
        requests.append(await request.json())
        number = len(requests)
        value = native_response(protocol, number, owned=number != 2, mixed=number == 3)
        return await wire_response(request, protocol, value, False)

    app.state.test_backend["handler"] = backend
    body = request_body(protocol, False)
    headers = {"Authorization": "Bearer " + key["key"], "X-OpenViking-Session": "fork"}
    response = await client.post(PATHS[protocol], headers=headers, json=body)
    assert response.status_code == 200 and len(requests) == 2 and len(calls) == 1
    field = "input" if protocol == "responses" else "messages"
    visible = response.json()
    body[field].extend(
        visible["output"]
        if protocol == "responses"
        else [{"role": "assistant", "content": visible["content"]}]
    )
    body[field].append({"role": "user", "content": "Explore"})
    # A forked sub-agent resends the main history, including the hidden tool round,
    # possibly under a session of its own that never had a request owning tools.
    child = {**headers, "X-Claude-Code-Agent-Id": "child"}
    if own_session:
        child.update({"X-OpenViking-Session": "child-thread", "X-Codex-Parent-Thread-Id": "fork"})
    response = await client.post(PATHS[protocol], headers=child, json=body)
    assert response.status_code == 200, response.text
    replay = requests[2]
    assert replay["tools"] == requests[0]["tools"]
    assert replay.get("tool_choice") == body.get("tool_choice")
    assert replay[field][: len(requests[1][field])] == requests[1][field]
    # Its gateway call is refused, not run, and its client call is handed off.
    assert len(requests) == 3 and len(calls) == 1
    visible = response.json()
    shown = visible["output"] if protocol == "responses" else visible["content"]
    assert shown[-1]["name"] == "shell" and "— skipped" in response.text
    assert "gateway-3" not in response.text


@pytest.mark.parametrize(
    ("failure", "protocol"),
    [
        (failure, protocol)
        for failure in ("truncated", "error", "incomplete_call", "continuation")
        for protocol in ("responses", "anthropic", "interactions")
    ]
    + [
        ("early_error", protocol) for protocol in ("chat", "responses", "anthropic", "interactions")
    ],
)
async def test_native_stream_failure_uses_protocol_terminal(running_gateway, protocol, failure):
    app, client, admin, key, _, _ = running_gateway
    await enable_tools(client, admin)
    path = "/v1/chat/completions" if protocol == "chat" else PATHS[protocol]
    calls = []
    error_event = {
        "type": "error",
        "error": {
            "type": "upstream_overloaded",
            "code": "upstream_rate_limit",
            "message": "upstream failure",
            "request_id": "private-request-id",
        },
        "provider_metadata": {"endpoint": "http://internal.example"},
    }

    async def backend(request):
        if request.path == "/mcp":
            payload = await request.json()
            if payload["method"] == "tools/list":
                return None
            calls.append(payload)
            return web.json_response({"id": 1, "result": {"content": []}})
        if request.path != path:
            return None
        if failure == "continuation" and calls:
            return web.json_response({"error": "unavailable"}, status=503)
        if failure == "early_error":
            events = [error_event]
        else:
            events = native_events(protocol, native_response(protocol, 1, owned=True))
            if failure == "truncated":
                events.pop()
            elif failure == "error":
                events[-1] = error_event
            elif failure == "incomplete_call" and protocol == "responses":
                events[-1]["type"] = "response.incomplete"
                events[-1]["response"]["status"] = "incomplete"
            elif failure == "incomplete_call" and protocol == "interactions":
                events[-1]["interaction"]["status"] = "incomplete"
            elif failure == "incomplete_call":
                events[-2]["delta"]["stop_reason"] = "max_tokens"
        return web.Response(body=b"".join(sse(e) for e in events), content_type="text/event-stream")

    app.state.test_backend["handler"] = backend
    response = await client.post(
        path,
        headers={"Authorization": "Bearer " + key["key"]},
        json=request_body(protocol, True),
    )
    assert response.status_code == 200
    events = []
    for frame in SSEDecoder().feed(response.content):
        if b"[DONE]" not in frame:
            event = SSEDecoder.data(frame)
            assert event is not None
            events.append(event)
    assert len(calls) == (1 if failure == "continuation" else 0)
    ends = ("response.completed", "message_stop", "interaction.completed")
    assert not any((e.get("type") or e.get("event_type")) in ends for e in events)
    if protocol == "chat":
        assert response.content.endswith(b"data: [DONE]\n\n")
    else:
        assert b"[DONE]" not in response.content
    if protocol == "interactions":
        code, message = "gateway_tool_error", events[-1]["error"]["message"]
        if failure in {"error", "early_error"}:
            code, message = "upstream_rate_limit", "upstream failure"
        assert events[-1] == {"event_type": "error", "error": {"code": code, "message": message}}
    elif failure in {"error", "early_error"} and protocol != "responses":
        assert events[-1] == {
            "type": "error",
            "error": {
                "type": "upstream_overloaded",
                "code": "upstream_rate_limit",
                "message": "upstream failure",
            },
        }
    elif protocol == "responses":
        assert events[-1]["type"] == "response.failed"
        failed = events[-1]["response"]
        assert failed["status"] == "failed"
        if failure in {"error", "early_error"}:
            assert failed["error"] == {"code": "rate_limit_exceeded", "message": "upstream failure"}
        else:
            assert failed["error"]["code"] == "server_error"
            assert failed["error"]["message"]
        if failure == "early_error":
            assert len(events) == 1 and failed["id"]
            assert failed["object"] == "response" and failed["model"] == "model"
            assert failed["incomplete_details"] is None and failed["output"] == []
        else:
            assert failed["id"] == events[0]["response"]["id"]
            assert not any(item["type"] == "function_call" for item in failed["output"])
        assert [e["sequence_number"] for e in events] == list(range(len(events)))
    else:
        assert events[-1]["type"] == "error"
        assert events[-1]["error"]["type"] == "gateway_tool_error"


@pytest.mark.parametrize("streaming", [False, True])
async def test_responses_custom_tool_mixed_handoff(running_gateway, streaming):
    app, client, admin, key, _, writes = running_gateway
    await enable_tools(client, admin)
    requests = []

    async def backend(request):
        if request.path == "/mcp":
            return web.json_response({"id": 1, "result": {"content": []}})
        if request.path != "/v1/responses":
            return None
        requests.append(await request.json())
        first = len(requests) == 1
        value = native_response("responses", len(requests), owned=first, mixed=first, custom=True)
        return await wire_response(request, "responses", value, streaming)

    app.state.test_backend["handler"] = backend
    body = request_body("responses", streaming)
    body["tools"] = [{"type": "custom", "name": "shell", "format": {"type": "text"}}]
    headers = {"Authorization": "Bearer " + key["key"]}
    response = await client.post("/v1/responses", headers=headers, json=body)
    assert response.status_code == 200
    value = visible_response("responses", response, streaming)
    assert len(requests) == 1
    assert value["output"][-1]["type"] == "custom_tool_call"
    assert value["output"][-1]["input"] == "pwd"
    assert "openviking_search" not in response.text

    assert not writes
    call_id = value["output"][-1]["call_id"]
    body["input"].extend(
        [
            *value["output"],
            {"type": "custom_tool_call_output", "call_id": call_id, "output": "/work/project"},
        ]
    )
    response = await client.post("/v1/responses", headers=headers, json=body)
    assert response.status_code == 200
    (batch,) = writes
    (part,) = [
        part
        for message in batch["messages"]
        for part in message["parts"]
        if part["type"] == "tool" and part["tool_id"] == call_id
    ]
    assert part == {
        "type": "tool",
        "tool_id": call_id,
        "tool_name": "shell",
        "tool_input": {"raw": "pwd"},
        "tool_status": "completed",
        "tool_output": "/work/project",
    }


def code_call(number, code, custom=True):
    """A client call whose input is code, as a Codex exec call is."""
    return {
        "type": "custom_tool_call" if custom else "function_call",
        "id": f"call_item_{number}",
        "call_id": f"client-{number}",
        "name": "shell",
        "input" if custom else "arguments": code
        if custom
        else orjson.dumps({"code": code}).decode(),
        "status": "completed",
    }


def code_backend(app, replies, streaming):
    """Answer each model request with the next of ``replies``; the requests are returned."""
    requests = []

    async def backend(request):
        if request.path != "/v1/responses":
            return None
        requests.append(await request.json())
        value = native_response("responses", len(requests))
        value["output"] += replies[len(requests) - 1]
        return await wire_response(request, "responses", value, streaming)

    app.state.test_backend["handler"] = backend
    return requests


@pytest.mark.parametrize("streaming", [False, True])
@pytest.mark.parametrize(
    "code",
    [
        'text(await tools.openviking_search({query:"blue"}))',
        "text(await tools.mcp__openviking_search({}))",
        "text(await tools['openviking_search']({}))",
    ],
)
async def test_gateway_tool_called_from_client_code_is_returned_once(
    running_gateway, streaming, code
):
    app, client, admin, key, _, _ = running_gateway
    await enable_tools(client, admin)
    first, again = code_call(1, code), code_call(2, code)
    requests = code_backend(app, [[first], [again], []], streaming)
    body = request_body("responses", streaming)
    headers = {"Authorization": "Bearer " + key["key"]}
    response = await client.post("/v1/responses", headers=headers, json=body)
    assert response.status_code == 200
    value = visible_response("responses", response, streaming)

    # The gateway answers the first call; the next one in this request is the client's.
    assert len(requests) == 2
    answer = {
        "type": "custom_tool_call_output",
        "call_id": "client-1",
        "output": RETURNED.format("openviking_search"),
    }
    assert requests[1]["input"][-2:] == [first, answer]
    assert [i for i in value["output"] if "call_id" in i] == [again]
    assert "client-1" not in response.text and "Gateway tool" not in response.text

    # The next request replays the call the client never saw, with its answer.
    output = {"type": "custom_tool_call_output", "call_id": "client-2", "output": "TypeError"}
    body["input"].extend([*value["output"], output])
    response = await client.post("/v1/responses", headers=headers, json=body)
    assert response.status_code == 200
    assert [i for i in requests[2]["input"] if "call_id" in i] == [first, answer, again, output]


@pytest.mark.parametrize(
    ("codes", "custom"),
    [
        (["rg tools.openviking_search"], True),
        (['text(await tools.exec_command({cmd:"rg tools.openviking_search"}))'], True),
        (["text(await tools.openviking_missing({}))"], True),
        (["text(await tools.openviking_search({}))", "pwd"], True),
        (["text(await tools.openviking_search({}))"], False),
    ],
)
async def test_client_code_goes_to_the_client_unless_every_call_needs_the_gateway(
    running_gateway, codes, custom
):
    app, client, admin, key, _, _ = running_gateway
    await enable_tools(client, admin)
    calls = [code_call(number, code, custom) for number, code in enumerate(codes)]
    requests = code_backend(app, [calls], False)
    headers = {"Authorization": "Bearer " + key["key"]}
    body = request_body("responses", False)
    response = await client.post("/v1/responses", headers=headers, json=body)
    assert response.status_code == 200
    assert len(requests) == 1
    assert [i for i in response.json()["output"] if "call_id" in i] == calls


@pytest.mark.parametrize("streaming", [False, True])
async def test_responses_relays_null_tools(running_gateway, streaming):
    app, client, admin, key, _, _ = running_gateway
    await enable_tools(client, admin)

    async def backend(request):
        if request.path != "/v1/responses":
            return None
        value = {**native_response("responses", 1), "tools": None}
        return await wire_response(request, "responses", value, streaming)

    app.state.test_backend["handler"] = backend
    response = await client.post(
        "/v1/responses",
        headers={"Authorization": "Bearer " + key["key"]},
        json=request_body("responses", streaming),
    )
    assert response.status_code == 200, response.text
    assert visible_response("responses", response, streaming)["tools"] is None


@pytest.mark.parametrize("protocol", ["responses", "anthropic"])
async def test_native_incompatible_mode_keeps_only_visible_history(
    setup_kernel, credential, policy, protocol
):
    kernel, store, _, _ = setup_kernel
    policy.update(gateway_tools=True, recall=False)
    body = request_body(protocol, False)
    field = "input" if protocol == "responses" else "messages"
    header = {"x-openviking-session": "native-tools"}
    prepared = await kernel.prepare(body, protocol, header, credential, {"id": "u"}, policy)
    native = native_response(protocol, 1, owned=True)
    from openviking_gateway.tool_protocols import hidden_chain

    output = (
        native["output"][:-1]
        if protocol == "responses"
        else [{"role": "assistant", "content": native["content"][:-1]}]
    )
    anchor = hidden_chain([*body[field], *output], protocol)[-1]
    await store.replay.put(
        prepared.scope,
        prepared.session,
        "hidden",
        anchor,
        {
            "messages": native.get("output")
            or [{"role": "assistant", "content": native["content"]}],
            "visible_count": len(output),
        },
    )
    body[field].extend([*output, {"role": "user", "content": "Continue"}])
    body["tool_choice"] = (
        "required" if protocol == "responses" else {"type": "tool", "name": "shell"}
    )
    downgraded = await kernel.prepare(body, protocol, header, credential, {"id": "u"}, policy)
    assert not downgraded.tools_active
    # The opening note names the tools; no definition or hidden call may follow it.
    rest = {**downgraded.body, field: downgraded.body[field][1:]}
    assert "openviking_search" not in orjson.dumps(rest).decode()
    if protocol == "anthropic":
        assert "signature" not in orjson.dumps(downgraded.body).decode()
        assert downgraded.metrics["degradation"] == "hidden_tool_history_unavailable"
    # Re-enabling the compatible mode recovers the original immutable transcript.
    body["tool_choice"] = "auto" if protocol == "responses" else {"type": "auto"}
    restored = await kernel.prepare(body, protocol, header, credential, {"id": "u"}, policy)
    assert (
        restored.tools_active and "openviking_search" in orjson.dumps(restored.body[field]).decode()
    )


async def test_anthropic_count_tokens_uses_same_prompt_without_a_tool_loop(running_gateway):
    _, client, admin, key, seen, _ = running_gateway
    await enable_tools(client, admin)
    body = request_body("anthropic", False)
    header = {"Authorization": "Bearer " + key["key"], "X-OpenViking-Session": "count"}
    response = await client.post("/v1/messages", headers=header, json=body)
    assert response.status_code == 200
    response = await client.post("/v1/messages/count_tokens", headers=header, json=body)
    assert response.json() == {"input_tokens": 20}
    assert orjson.loads(seen[-1][1]) == orjson.loads(seen[-2][1])
    # A sub-agent's count matches its own request, which has no gateway tools.
    child = {**header, "X-Claude-Code-Agent-Id": "child"}
    for path in ("/v1/messages", "/v1/messages/count_tokens"):
        assert (await client.post(path, headers=child, json=body)).status_code == 200
    assert orjson.loads(seen[-1][1]) == orjson.loads(seen[-2][1])
    assert orjson.loads(seen[-1][1])["tools"] == body["tools"]


async def test_anthropic_count_tokens_ignores_session_tool_state_without_client_tools(
    setup_kernel, credential, policy
):
    kernel, _, _, _ = setup_kernel
    policy.update(gateway_tools=True, recall=False, capture=False)
    upstream = {"id": "u"}
    minimal = {
        "model": "model",
        "max_tokens": 2048,
        "messages": [{"role": "user", "content": "hi"}],
        "tools": [],
    }
    # Claude Code's /context counts many tool-less context sections separately; adding
    # the gateway catalogue to each of them multiplies its overhead across the probe.
    header = {"x-openviking-session": "count-minimal"}
    before = await kernel.prepare(
        minimal, "anthropic", header, credential, upstream, policy, counting=True
    )
    assert before.kind == "count"
    assert not before.tools_active and before.body["tools"] == []

    # A tool-bearing count still measures the catalogue, but counting must not register
    # client tools and turn later tool-less counts into side requests.
    tools = request_body("anthropic", False)
    tool_header = {"x-openviking-session": "count-tools-first"}
    counted = await kernel.prepare(
        tools, "anthropic", tool_header, credential, upstream, policy, counting=True
    )
    assert counted.tools_active
    after = await kernel.prepare(
        minimal, "anthropic", tool_header, credential, upstream, policy, counting=True
    )
    assert not after.tools_active and after.body["tools"] == []
    assert after.body == before.body
    # The same session's first real turn is still the conversation's own, not auxiliary.
    real = await kernel.prepare(minimal, "anthropic", tool_header, credential, upstream, policy)
    assert real.kind == "user" and real.tools_active

    # A real tool-bearing turn still registers client tools as before.
    real_header = {"x-openviking-session": "count-after-real"}
    await kernel.prepare(tools, "anthropic", real_header, credential, upstream, policy)
    after_real = await kernel.prepare(
        minimal, "anthropic", real_header, credential, upstream, policy, counting=True
    )
    assert not after_real.tools_active and after_real.body["tools"] == []


async def test_count_does_not_start_the_session(setup_kernel, credential, policy):
    kernel, store, _, _ = setup_kernel
    policy.update(gateway_tools=True, recall=False, capture=False)
    body = request_body("anthropic", False)
    header = {"x-openviking-session": "counted-first"}
    counted = await kernel.prepare(
        body, "anthropic", header, credential, {"id": "counted"}, policy, counting=True
    )
    assert counted.tools_active
    assert await store.replay.read(counted.scope, counted.session, [""]) == {}
    # The conversation's first real request, not a count before it, sets what it keeps.
    real = await kernel.prepare(
        body, "anthropic", header, credential, {"id": "real"}, {**policy, "max_tokens": 800}
    )
    assert real.session == counted.session and real.tools_active
    assert real.root["upstream_id"] == "real" and real.root["policy"]["max_tokens"] == 800
    stored = await store.replay.read(real.scope, real.session, [""])
    assert {kind for kind, _ in stored} >= {"root", "tools"}


@pytest.mark.parametrize(
    ("protocol", "extra"),
    [
        ("responses", {"store": True, "input": [{"type": "item_reference", "id": "msg_1"}]}),
        ("responses", {"store": True, "previous_response_id": "old"}),
        ("responses", {"previous_response_id": "old"}),
        ("responses", {"background": True}),
        ("responses", {"conversation": "c"}),
        ("interactions", {"agent": "deep-research-preview-04-2026"}),
        ("interactions", {"background": True}),
        ("interactions", {"store": True, "previous_interaction_id": "old"}),
        ("interactions", {"previous_interaction_id": "old"}),
        ("interactions", {"response_modalities": ["audio"]}),
        # Unreadable as a text request: Google's own error reaches the client.
        ("interactions", {"response_modalities": 1, "response_mime_type": None}),
    ],
)
async def test_hosted_responses_history_remains_passthrough(running_gateway, protocol, extra):
    _, client, admin, key, seen, _ = running_gateway
    await enable_tools(client, admin)
    body = {**request_body(protocol, False), **extra}
    response = await client.post(
        PATHS[protocol], headers={"Authorization": "Bearer " + key["key"]}, json=body
    )
    assert response.status_code == 200
    assert orjson.loads(seen[-1][1]) == body


def chain_backend(app, replies, streaming, protocol="responses"):
    """Answer each model request with ``native_response`` given the next of ``replies``.

    Returns the model requests and the recall requests; a memory is recalled until excluded.
    """
    requests, recalls = [], []

    async def backend(request):
        if request.path == "/mcp":
            return web.json_response(
                {"id": 1, "result": {"content": [{"type": "text", "text": "blue"}]}}
            )
        if request.path == "/api/v1/search/search":
            recalls.append(await request.json())
            if recalls[-1]["exclude_uris"]:
                result = {"entries": [], "rendered": ""}
                return web.json_response({"status": "ok", "result": result})
        if request.path != PATHS[protocol]:
            return None
        requests.append(await request.json())
        value = native_response(protocol, len(requests), **replies[len(requests) - 1])
        # Providers echo the id they were sent.
        parent = CHAIN[protocol][0]
        value[parent] = requests[-1].get(parent)
        return await wire_response(request, protocol, value, streaming)

    app.state.test_backend["handler"] = backend
    return requests, recalls


@pytest.mark.parametrize("protocol", ["responses", "interactions"])
@pytest.mark.parametrize("streaming", [False, True])
async def test_chain_continues_from_the_tail(running_gateway, protocol, streaming):
    app, client, admin, key, _, writes = running_gateway
    await enable_tools(client, admin, recall=True)
    requests, recalls = chain_backend(app, [{"owned": True}, {}, {}], streaming, protocol)
    headers = {"Authorization": "Bearer " + key["key"]}
    body = request_body(protocol, streaming)
    body.pop("store")
    parent, prefix = CHAIN[protocol]
    records, ending = [], b'"completed"'
    if streaming:
        ending = {
            "responses": b'"response.completed"',
            "interactions": b'"interaction.completed"',
        }[protocol]

    async def watched(scope, receive, send):
        async def check(message):
            if ending in message.get("body", b""):
                name = digest(key["id"] + prefix + "1")
                records.append(await app.state.management.get("tenant", "responses", name))
            await send(message)

        await app(scope, receive, check)

    transport = httpx.ASGITransport(app=watched, root_path="/gateway")
    async with httpx.AsyncClient(transport=transport, base_url=client.base_url) as watching:
        response = await watching.post(PATHS[protocol], headers=headers, json=body)
    # Every event shows the first round's id, and the record is there when the reply ends.
    assert visible_response(protocol, response, streaming)["id"] == prefix + "1"
    assert [record["tail"] for record in records] == [prefix + "2"]

    message = user_item(protocol, "And where is it?")
    following = {**body, parent: prefix + "1", "input": [message]}
    response = await client.post(PATHS[protocol], headers=headers, json=following)
    value = visible_response(protocol, response, streaming)
    assert (value["id"], value[parent]) == (prefix + "3", prefix + "1")
    # The provider holds the opening block and the hidden round; only the message is new.
    assert requests[2] == {**following, parent: prefix + "2", "tools": requests[0]["tools"]}
    assert "gateway-session-start" in str(requests[0]["input"])
    assert "viking://user/alice/memories/x/.abstract.md" in recalls[1]["exclude_uris"]

    logs = (await client.get("/admin/logs", headers=admin)).json()
    assert len(logs) == 2 and len({log["session"] for log in logs}) == 1
    saved = str([w["messages"] for w in writes])
    texts = ("Find blue", "answer-1", "answer-2", "And where is it?", "answer-3")
    assert [saved.count(text) for text in texts] == [1] * 5


@pytest.mark.parametrize("protocol", ["responses", "interactions"])
@pytest.mark.parametrize("streaming", [False, True])
async def test_chain_merges_the_held_gateway_output(running_gateway, protocol, streaming):
    app, client, admin, key, _, writes = running_gateway
    await enable_tools(client, admin)
    replies = [{"owned": True, "mixed": True}, {"owned": True}, {}]
    requests, _ = chain_backend(app, replies, streaming, protocol)
    headers = {"Authorization": "Bearer " + key["key"]}
    body = request_body(protocol, streaming)
    body.pop("store")
    parent, prefix = CHAIN[protocol]
    alice = {**headers, "X-OpenViking-Actor-Peer": "alice"}
    response = await client.post(PATHS[protocol], headers=alice, json=body)
    items = visible_response(protocol, response, streaming)[OUTPUT[protocol]]
    calls = [i for i in items if i["type"] == "function_call"]
    assert [i.get("call_id", i["id"]) for i in calls] == ["client-1"]

    output = result_item(protocol, "client-1", "/work/project")
    # Another person repeats the first message beside the output.
    repeated = user_item(protocol, "Find blue")
    following = {**body, parent: prefix + "1", "input": [repeated, output]}
    bob = {**headers, "X-OpenViking-Actor-Peer": "bob"}
    response = await client.post(PATHS[protocol], headers=bob, json=following)
    assert visible_response(protocol, response, streaming)["id"] == prefix + "2"
    # The provider gets the result of the gateway call it still waits for, before the client's.
    held = result_item(protocol, "gateway-1", "blue")
    if protocol == "interactions":
        held["name"] = "openviking_search"
    assert requests[1][parent] == prefix + "1"
    assert requests[1]["input"] == [held, repeated, output]

    messages = [m for w in writes for m in w["messages"]]
    assert [m["role"] for m in messages][:2] == ["user", "assistant"]
    (part,) = [p for m in messages for p in m["parts"] if p["type"] == "tool"]
    assert part["tool_id"] == "client-1" and "/work/project" in part["tool_output"]
    assert [m["peer_id"] for m in messages if m["role"] == "user"] == ["alice", "bob"]
    texts = ("answer-1", "answer-2", "answer-3")
    assert [str(messages).count(text) for text in texts] == [1] * 3


async def test_interactions_continuation_token_is_one_shot(running_gateway):
    app, client, admin, key, _, _ = running_gateway
    await enable_tools(client, admin, recall=True, show_recall=True)
    requests, recalls = [], []

    async def backend(request):
        if request.path == "/mcp":
            return web.json_response(
                {"id": 1, "result": {"content": [{"type": "text", "text": "blue"}]}}
            )
        if request.path == "/api/v1/search/search":
            recalls.append(await request.json())
        if request.path != "/v1/interactions":
            return None
        requests.append(await request.json())
        number = len(requests)
        value = native_response("interactions", number, owned=number % 2 == 1)
        if number % 2 == 0:
            token = {"continuation_token": f"token-{number}"}
            value.update(status=google.CONTINUATION_REPLY["status"], **token)
        return web.json_response(value)

    app.state.test_backend["handler"] = backend
    headers = {"Authorization": "Bearer " + key["key"]}
    body = {k: v for k, v in request_body("interactions", False).items() if k != "store"}
    first = (await client.post("/v1/interactions", headers=headers, json=body)).json()
    assert (first["id"], first["continuation_token"]) == ("int_1", "token-2")
    assert len(recalls) == 1

    following = {**google.CONTINUATION_REQUEST, "model": "model", "tools": body["tools"]}
    following["continuation_token"] = first["continuation_token"]
    second = (await client.post("/v1/interactions", headers=headers, json=following)).json()
    # The token belongs to the tail; the upstream gets no input the client did not send.
    assert requests[2] == {
        **following,
        "previous_interaction_id": "int_2",
        "tools": requests[0]["tools"],
    }
    assert requests[3]["previous_interaction_id"] == "int_3"
    assert "continuation_token" not in requests[3]
    assert [i["call_id"] for i in requests[3]["input"]] == ["gateway-3"]
    assert (second["id"], second["continuation_token"]) == ("int_3", "token-4")
    assert second["status"] == "requires_continuation"
    record = await app.state.management.get("tenant", "responses", digest(key["id"] + "int_3"))
    assert record["tail"] == "int_4"

    # Resent with its prompt, a cut-off reply gets no recall. A hidden round would lack what
    # the token stands for, so the client gets an error instead.
    unstored = {**body, "store": False}
    resumed = {**unstored, "continuation_token": "token-0"}
    fresh = {**headers, "X-OpenViking-Session": "unstored"}
    response = await client.post("/v1/interactions", headers=fresh, json=resumed)
    assert response.status_code == 502 and response.json()["reason"] == "tool_upstream_incomplete"
    assert requests[4]["input"] == resumed["input"] and len(recalls) == 1
    assert len(requests) == 5
    # So would the request that sends a token from after a hidden round.
    requests.append(None)
    response = await client.post("/v1/interactions", headers=fresh, json=unstored)
    assert response.status_code == 502 and response.json()["reason"] == "tool_upstream_incomplete"
    assert len(requests) == 8


async def test_round_the_provider_did_not_keep_is_resent(running_gateway):
    app, client, admin, key, _, _ = running_gateway
    await enable_tools(client, admin)
    requests = []

    async def backend(request):
        if request.path != "/v1/responses":
            return None
        requests.append(await request.json())
        value = native_response("responses", len(requests), owned=len(requests) == 1)
        return web.json_response({**value, "store": False})

    app.state.test_backend["handler"] = backend
    body = request_body("responses", False)
    body.pop("store")
    headers = {"Authorization": "Bearer " + key["key"]}
    response = await client.post("/v1/responses", headers=headers, json=body)
    assert response.status_code == 200, response.text
    sent = [*requests[0]["input"], *native_response("responses", 1, owned=True)["output"]]
    assert "previous_response_id" not in requests[1]
    assert requests[1]["input"][:-1] == sent
    assert requests[1]["input"][-1]["call_id"] == "gateway-1"


async def test_record_survives_a_client_that_leaves_while_it_is_written(
    running_gateway, monkeypatch
):
    app, client, _, key, _, writes = running_gateway
    chain_backend(app, [{}], True)
    body = request_body("responses", True)
    body.pop("store")
    save, left = app.state.management.save, []

    async def leaving(account, kind, *args, **kwargs):
        if kind == "responses" and not left:
            left.append(True)
            raise asyncio.CancelledError
        return await save(account, kind, *args, **kwargs)

    monkeypatch.setattr(app.state.management, "save", leaving)
    headers = {"Authorization": "Bearer " + key["key"]}
    # The test transport asserts on a stream that was cut.
    with contextlib.suppress(AssertionError):
        await client.post("/v1/responses", headers=headers, json=body)
    record = await app.state.management.get("tenant", "responses", digest(key["id"] + "resp_1"))
    # The reply had ended: it is saved as the turn's end, not held for a continuation.
    assert left and record["session"] and "open" not in record
    assert "answer-1" in str(writes)


async def test_reference_to_a_gateway_notice_is_dropped(running_gateway):
    _, client, _, key, seen, _ = running_gateway
    protocol = ResponsesProtocol({})
    protocol.open_notice()
    notice = {"type": "item_reference", "id": protocol.visible[0]["id"]}
    kept = [{"type": "item_reference", "id": "msg_1"}, {"role": "user", "content": "Next"}]
    body = {"model": "model", "input": [notice, *kept]}
    headers = {"Authorization": "Bearer " + key["key"]}
    response = await client.post("/v1/responses", headers=headers, json=body)
    assert response.status_code == 200, response.text
    assert orjson.loads(seen[-1][1]) == {**body, "input": kept}


@pytest.mark.parametrize("protocol", ["responses", "anthropic"])
async def test_native_text_streams_before_round_finishes_and_cancel_closes(protocol):
    import asyncio

    value = native_response(protocol, 1, owned=True)
    events = native_events(protocol, value)
    closed, tasks = [], []
    pending = asyncio.Event()

    class Content:
        async def iter_any(self):
            task = asyncio.current_task()
            assert task is not None
            tasks.append(task)
            for event in events:
                yield sse(event)
                if event["type"] in {"response.output_text.delta", "content_block_delta"}:
                    await pending.wait()
                    pytest.fail("Cancellation must stop reading the upstream")

    response = SimpleNamespace(
        status=200,
        headers={"content-type": "text/event-stream"},
        content=Content(),
        close=lambda: closed.append(True),
    )
    prepared = SimpleNamespace(
        body=request_body(protocol, True),
        protocol=protocol,
        root={"policy": {"tool_total_seconds": 1}},
        metrics={},
        tools_active=True,
        reply_lead="",
    )
    loop = HiddenToolLoop(
        prepared, SimpleNamespace(allowed={"openviking_search"}), None, ResponseCapture(protocol)
    )
    stream = heartbeat(loop.run(response, None), 0.01)
    while True:
        chunk = await asyncio.wait_for(stream.__anext__(), 0.5)
        if chunk is not None and b'"delta"' in chunk:
            break
    await stream.aclose()
    assert closed and tasks[0].done() and not loop.capture.complete


@pytest.mark.parametrize("protocol", ["responses", "anthropic"])
async def test_native_events_arriving_together_leave_together(protocol):
    """One write per upstream chunk, the same bytes as event by event, failures included."""
    from types import SimpleNamespace

    from openviking_gateway.tool_loop import HiddenToolLoop, ToolLoopError
    from openviking_gateway.tool_protocols import ResponseCapture

    events = native_events(protocol, native_response(protocol, 1, owned=True))[:-3]
    error = {"type": "error", "error": {"type": "overloaded_error"}}

    async def relay(chunks):
        class Content:
            async def iter_any(self):
                for chunk in chunks:
                    yield chunk

        response = SimpleNamespace(
            status=200,
            headers={"content-type": "text/event-stream"},
            content=Content(),
            close=lambda: None,
        )
        prepared = SimpleNamespace(
            body=request_body(protocol, True),
            protocol=protocol,
            root={"policy": {}},
            metrics={},
            tools_active=True,
            reply_lead="",
        )
        loop = HiddenToolLoop(
            prepared,
            SimpleNamespace(allowed={"openviking_search"}),
            None,
            ResponseCapture(protocol),
        )
        loop.adapter.identifier = "fixed"
        writes = []
        with pytest.raises(ToolLoopError, match="Model stream failed") as caught:
            async for write in loop.run(response, None):
                writes.append(write)
        writes.append(loop.error(caught.value))
        return writes

    one_by_one = await relay([sse(event) for event in [*events, error]])
    together = await relay([b"".join(sse(event) for event in [*events, error])])
    assert len(together) == 2 < len(one_by_one)
    assert b"".join(together) == b"".join(one_by_one)
    terminal = SSEDecoder.data(SSEDecoder().feed(together[-1])[0])
    if protocol == "responses":
        assert terminal["type"] == "response.failed"
        assert terminal["response"]["error"] == {
            "code": "server_error",
            "message": "Model stream failed",
        }
    else:
        assert terminal["error"] == {
            "type": "overloaded_error",
            "message": "Model stream failed",
        }


def test_streamed_text_append_keeps_the_text_on_a_bad_delta():
    from openviking_gateway.tool_protocols.common import append

    block = {"type": "text", "text": None}
    for piece in ("ab", "c", "d"):
        append(block, "text", piece)
    assert block == {"type": "text", "text": "abcd"}
    with pytest.raises(TypeError):
        append(block, "text", None)
    assert block == {"type": "text", "text": "abcd"}


@pytest.mark.parametrize("protocol", ["responses", "anthropic"])
async def test_native_replay_survives_restart_edits_and_archive_boundary(
    setup_kernel, credential, policy, protocol
):
    from openviking_gateway.compaction import apply_cut
    from openviking_gateway.storage import SQLiteKernelStore
    from openviking_gateway.tool_protocols import hidden_chain, replay_hidden

    kernel, store, _, encryption = setup_kernel
    policy.update(gateway_tools=True, recall=False)
    body = request_body(protocol, False)
    field = "input" if protocol == "responses" else "messages"
    native = native_response(protocol, 1, owned=True)
    output = (
        native["output"][:-1]
        if protocol == "responses"
        else [{"role": "assistant", "content": native["content"][:-1]}]
    )
    history = native.get("output") or [{"role": "assistant", "content": native["content"]}]
    header = {"x-openviking-session": "native-restart"}
    first = await kernel.prepare(body, protocol, header, credential, {"id": "u"}, policy)
    body[field].extend(output)
    anchor = hidden_chain(body[field], protocol)[-1]
    await store.replay.put(
        first.scope,
        first.session,
        "hidden",
        anchor,
        {"messages": history, "visible_count": len(output)},
    )
    reopened = SQLiteKernelStore(store.path, encryption)
    kernel.store = reopened
    try:
        body[field].append({"role": "user", "content": "Follow up"})
        restored = await kernel.prepare(body, protocol, header, credential, {"id": "u"}, policy)
        assert restored.body[field][1 : 1 + len(history)] == history
        edited = copy.deepcopy(body)
        target = edited[field][-2]
        for block in target.get("content", []):
            if block.get("type") in {"text", "output_text"}:
                block["text"] = "edited answer"
        branch = await kernel.prepare(edited, protocol, header, credential, {"id": "u"}, policy)
        assert branch.body[field] == [first.body[field][0], *edited[field][1:]]
        # The cut anchor is the endpoint of the visible span, never a native
        # hidden transcript index. An old record cannot expand the summary.
        restored.body[field] = copy.deepcopy(body[field])
        restored.body_chain = hidden_chain(body[field], protocol)
        restored.records["replacement", anchor] = {"source": "compaction", "text": "Archived"}
        apply_cut(restored)
        replay = replay_hidden(
            restored.body[field], restored.body_chain, restored.records, protocol
        )
        assert replay == [{"role": "user", "content": "Archived"}, body[field][-1]]
    finally:
        reopened.close()
        kernel.store = store


@pytest.mark.parametrize("protocol", ["chat", "responses", "anthropic", "interactions"])
def test_hidden_chain_continues_from_the_chain_before(protocol):
    """A reply's anchors continue the request's chain: hashing only the reply gives the same."""
    from openviking_gateway.tool_protocols import hidden_chain

    messages = [
        {"role": "system", "content": "Be brief."},
        {"role": "user", "content": [{"type": "text", "text": "héllo 🙂", "cache_control": {}}]},
        {"role": "assistant", "content": [{"type": "thinking", "thinking": "hm"}]},
        {"role": "assistant", "content": "Hi", "reasoning_content": "hm"},
        {"role": "user", "content": "<context>docs</context><user_query> why? </user_query>"},
        {"type": "function_call", "call_id": "c-1", "name": "f", "arguments": "{}"},
    ]
    if protocol == "interactions":
        steps = [*google.SYSTEM_INPUT, *google.STATELESS_STEPS, *google.RESULT_REPLY["steps"]]
        # Raw reply steps continue the chain of the viewed history before them.
        messages = [*tool_protocol(protocol).view(steps[:3]), *steps[3:]]
        assert hidden_chain(steps, protocol) == hidden_chain(messages, protocol)
    chain = hidden_chain(messages, protocol)
    # A thought is a step of its own, so it has an anchor; a thinking-only message has none.
    assert chain[0] == "" and all(chain[3:])
    assert bool(chain[2]) == (protocol == "interactions")
    for index in range(len(messages) + 1):
        head = hidden_chain(messages[:index], protocol)
        assert [*head, *hidden_chain(messages[index:], protocol, head)] == chain


@pytest.mark.parametrize("archive", [False, True])
async def test_responses_notice_removal_follows_injection_replay_and_archive_cut(
    setup_kernel, credential, policy, archive
):
    from openviking_gateway.protocols import text_content
    from openviking_gateway.tool_protocols import hidden_chain

    kernel, store, viking, _ = setup_kernel
    policy.update(gateway_tools=True, capture=False)
    header = {"x-openviking-session": "notice-order"}
    upstream = {"id": "u"}
    body = {"store": False, "input": [{"role": "user", "content": "Deploy to blue?"}]}
    first = await kernel.prepare(body, "responses", header, credential, upstream, policy)
    body["input"] += [
        {
            "type": "message",
            "role": "assistant",
            "content": [
                {
                    "type": "output_text",
                    "text": "> OpenViking read: viking://user/alice/memories/x — done\n",
                }
            ],
        },
        {
            "type": "message",
            "role": "assistant",
            "content": [{"type": "output_text", "text": "Use blue."}],
        },
        {"role": "user", "content": "What next?"},
    ]
    anchor = hidden_chain(body["input"], "responses")[2]
    await store.replay.put(
        first.scope, first.session, "hidden", anchor, {"messages": [], "visible_count": 2}
    )
    if archive:
        await store.replay.put(
            first.scope,
            first.session,
            "replacement",
            anchor,
            {"source": "compaction", "text": "Archived deployment.", "tokens": 5},
        )
    viking.entries.append({"uri": "viking://user/alice/memories/next.md", "text": "Then verify."})
    upstream["allow_gateway_tools"] = False
    second = await kernel.prepare(body, "responses", header, credential, upstream, policy)
    replay = await kernel.prepare(body, "responses", header, credential, upstream, policy)
    assert replay.body == second.body
    assert not replay.tools_active and "> OpenViking" not in str(replay.body)
    assert text_content(replay.body["input"][-1]).startswith("What next?\n<openviking-context")
    assert "Then verify." in text_content(replay.body["input"][-1])
    if archive:
        assert len(replay.body["input"]) == 2
        assert text_content(replay.body["input"][0]).startswith("Archived deployment.")
    else:
        assert replay.body["input"][0] == first.body["input"][0]
        assert len(replay.body["input"]) == 3
        assert text_content(replay.body["input"][1]) == "Use blue."
        assert replay.metrics["degradation"] == "hidden_tool_history_unavailable"


@pytest.mark.parametrize("protocol", ["responses", "anthropic"])
async def test_hidden_round_with_no_visible_anchor_does_not_write_a_root_record(
    setup_kernel, credential, policy, protocol
):
    from types import SimpleNamespace

    from openviking_gateway.tool_loop import HiddenToolLoop
    from openviking_gateway.tool_protocols import ResponseCapture

    kernel, store, _, _ = setup_kernel
    policy.update(gateway_tools=True, recall=False)
    prepared = await kernel.prepare(
        request_body(protocol, False), protocol, {}, credential, {"id": "u"}, policy
    )
    loop = HiddenToolLoop(
        prepared, SimpleNamespace(allowed={"openviking_search"}), store, ResponseCapture(protocol)
    )
    loop.hidden = True
    value = native_response(protocol, 1)
    value["output" if protocol == "responses" else "content"] = []
    loop.adapter.begin()
    loop.adapter.load(value)
    loop.adapter.end()
    await loop.persist()
    assert ("hidden", "") not in await store.replay.read(prepared.scope, prepared.session, [""])
    assert prepared.metrics["degradation"] == "hidden_reply_without_anchor"


@pytest.mark.parametrize("protocol", ["responses", "anthropic"])
def test_native_file_attachments_preserve_bytes(protocol):
    from openviking_gateway.tool_executor import attachment_bytes, attachments

    part = (
        {"type": "input_file", "filename": "note.txt", "file_data": "aGVsbG8="}
        if protocol == "responses"
        else {
            "type": "document",
            "title": "note.txt",
            "source": {"type": "base64", "media_type": "text/plain", "data": "aGVsbG8="},
        }
    )
    body = {
        "input" if protocol == "responses" else "messages": [{"role": "user", "content": [part]}]
    }
    assert attachment_bytes(attachments(body, protocol)[0], 100) == ("note.txt", b"hello")


@pytest.mark.parametrize("blocked", ["disabled", "forced", "collision"])
async def test_anthropic_blocked_tools_preserve_client_thinking(
    setup_kernel, credential, policy, blocked
):
    kernel, store, _, _ = setup_kernel
    policy.update(gateway_tools=True, recall=False, capture=False)
    body = request_body("anthropic", False)
    header, upstream = {"x-openviking-session": "client-tools"}, {"id": "u"}
    prepared = await kernel.prepare(body, "anthropic", header, credential, upstream, policy)
    # A hidden round on another branch must not invalidate this request's signatures.
    await store.replay.put(
        prepared.scope,
        prepared.session,
        "hidden",
        "another-branch",
        {"messages": [], "visible_count": 1},
    )
    reply = native_response("anthropic", 1, mixed=True)
    body["messages"].extend(
        [
            {"role": "assistant", "content": reply["content"]},
            {
                "role": "user",
                "content": [{"type": "tool_result", "tool_use_id": "client-1", "content": "/work"}],
            },
        ]
    )
    if blocked == "disabled":
        upstream["allow_gateway_tools"] = False
    elif blocked == "forced":
        body["tool_choice"] = {"type": "tool", "name": "shell"}
    else:
        body["tools"].append({"name": "openviking_search", "input_schema": {"type": "object"}})
    for _ in range(2):
        result = await kernel.prepare(body, "anthropic", header, credential, upstream, policy)
        assert not result.tools_active
        assert result.body["messages"] == [prepared.body["messages"][0], *body["messages"][1:]]
        assert result.metrics.get("degradation") != "hidden_tool_history_unavailable"


def test_exact_tool_name_clash_skips_replayed_gateway_tools():
    from types import SimpleNamespace

    from openviking_gateway.kernel import MemoryKernel
    from openviking_gateway.models import Policy
    from openviking_gateway.records import RecordKind as K

    tool = {"type": "function", "function": {"name": "openviking_search", "parameters": {}}}
    body = {"model": "m", "messages": [], "tools": [{"name": "openviking_search"}]}
    request = SimpleNamespace(
        root={"tools": [tool]},
        metrics={},
        protocol="anthropic",
        disabled=True,
        strip_replayed_thinking=False,
        thinking_as_text=False,
        original=body,
        body=copy.deepcopy(body),
        upstream={},
        records={(K.HIDDEN, "a"): {}},
        body_chain=["a"],
        tools_active=False,
        hidden_history_unavailable=False,
    )
    MemoryKernel.configure_tools(request, Policy(), owner=False)
    assert request.metrics["tool_skip_reason"] == "tool_name_collision"
    assert request.body["tools"] == body["tools"]


async def test_title_request_first_does_not_decide_tools(setup_kernel, credential, policy):
    kernel, _, _, _ = setup_kernel
    policy.update(gateway_tools=True, recall=False, capture=False)
    header, upstream = {"x-openviking-session": "title-first"}, {"id": "u"}
    # Claude Code sends the title request, with structured output and no tools, first.
    title = {
        "model": "small",
        "max_tokens": 64,
        "messages": [{"role": "user", "content": "Find blue"}],
        "output_config": {"format": {"type": "json_schema", "schema": {"type": "object"}}},
    }
    result = await kernel.prepare(title, "anthropic", header, credential, upstream, policy)
    assert not result.tools_active
    body = request_body("anthropic", False)
    result = await kernel.prepare(body, "anthropic", header, credential, upstream, policy)
    assert result.tools_active


async def test_client_openviking_tools_turn_gateway_tools_off(setup_kernel, credential, policy):
    kernel, store, _, _ = setup_kernel
    policy.update(gateway_tools=True, recall=False, capture=False)
    upstream = {"id": "u"}
    mcp = {"name": "mcp__ov__read", "description": "Read viking:// URIs", "input_schema": {}}
    body = request_body("anthropic", False)
    body["tools"].append(mcp)
    header = {"x-openviking-session": "client-ov"}
    result = await kernel.prepare(body, "anthropic", header, credential, upstream, policy)
    assert not result.tools_active
    assert result.metrics["tool_skip_reason"] == "tool_name_collision"

    # An MCP server that connects after the first turn turns them off for good.
    body = request_body("anthropic", False)
    header = {"x-openviking-session": "late-mcp"}
    first = await kernel.prepare(body, "anthropic", header, credential, upstream, policy)
    assert first.tools_active
    body["messages"] += [
        {"role": "assistant", "content": "Done"},
        {"role": "user", "content": "Why does mcp__openviking__search fail?"},
    ]
    assert (
        await kernel.prepare(body, "anthropic", header, credential, upstream, policy)
    ).tools_active
    body["tools"].append(mcp)
    later = await kernel.prepare(body, "anthropic", header, credential, upstream, policy)
    assert not later.tools_active
    body["tools"].pop()
    assert not (
        await kernel.prepare(body, "anthropic", header, credential, upstream, policy)
    ).tools_active

    # Once the model called a gateway tool, its history keeps the tools.
    body = request_body("anthropic", False)
    header = {"x-openviking-session": "used"}
    first = await kernel.prepare(body, "anthropic", header, credential, upstream, policy)
    await store.replay.put(
        first.scope,
        first.session,
        "hidden",
        first.body_chain[0],
        {"messages": [], "visible_count": 1},
    )
    body["tools"].append(mcp)
    kept = await kernel.prepare(body, "anthropic", header, credential, upstream, policy)
    assert kept.tools_active
    # Another branch turns them off, and the branch that used them still keeps them.
    other = request_body("anthropic", False)
    other["messages"][0]["content"] = "Find green"
    other["tools"].append(mcp)
    assert not (
        await kernel.prepare(other, "anthropic", header, credential, upstream, policy)
    ).tools_active
    kept = await kernel.prepare(body, "anthropic", header, credential, upstream, policy)
    assert kept.tools_active

    # A token count may cover only some of the client's tools and never turns them off.
    body = request_body("anthropic", False)
    header = {"x-openviking-session": "count"}
    assert (
        await kernel.prepare(body, "anthropic", header, credential, upstream, policy)
    ).tools_active
    counted = {**body, "tools": [mcp]}
    await kernel.prepare(counted, "anthropic", header, credential, upstream, policy, counting=True)
    assert (
        await kernel.prepare(body, "anthropic", header, credential, upstream, policy)
    ).tools_active


@pytest.mark.parametrize(
    ("arguments", "owned"),
    [(None, True), ("", True), ("{}", True), ("{broken", True), ("{broken", False)],
    ids=["no-delta", "empty-delta", "empty-object", "malformed-gateway", "malformed-client"],
)
async def test_anthropic_stream_no_argument_tool(running_gateway, arguments, owned):
    app, client, admin, key, _, _ = running_gateway
    await enable_tools(client, admin)
    requests, calls = [], []

    async def backend(request):
        if request.path == "/mcp":
            calls.append(await request.json())
            return web.json_response({"id": 1, "result": {"content": []}})
        if request.path != "/v1/messages":
            return None
        requests.append(await request.json())
        value = native_response(
            "anthropic",
            len(requests),
            owned=len(requests) == 1 and owned,
            mixed=len(requests) == 1 and not owned,
        )
        if len(requests) > 1:
            return await wire_response(request, "anthropic", value, True)
        value["content"][-1].update(input={})
        if owned:
            value["content"][-1]["name"] = "openviking_health"
        events = native_events("anthropic", value)
        events = [e for e in events if e.get("delta", {}).get("type") != "input_json_delta"]
        if arguments is not None:
            index = len(value["content"]) - 1
            position = next(
                i
                for i, e in enumerate(events)
                if e["type"] == "content_block_stop" and e["index"] == index
            )
            events.insert(
                position,
                {
                    "type": "content_block_delta",
                    "index": index,
                    "delta": {"type": "input_json_delta", "partial_json": arguments},
                },
            )
        return web.Response(body=b"".join(sse(e) for e in events), content_type="text/event-stream")

    app.state.test_backend["handler"] = backend
    response = await client.post(
        "/v1/messages",
        headers={"Authorization": "Bearer " + key["key"]},
        json=request_body("anthropic", True),
    )
    if not owned:
        assert "gateway_tool_error" in response.text and not calls
        assert len(requests) == 1
        return
    assert "gateway_tool_error" not in response.text
    visible = visible_response("anthropic", response, True)
    assert visible["stop_reason"] == "end_turn"
    assert len(requests) == 2
    assistant, result = requests[1]["messages"][-2:]
    assert assistant["content"][-1]["input"] == {}
    if arguments == "{broken":
        assert not calls
        assert result["role"] == "user"
        [block] = result["content"]
        assert block["type"] == "tool_result"
        assert block["tool_use_id"] == "gateway-1"
        assert block["is_error"] is True
        assert "Invalid tool arguments" in block["content"]
    else:
        assert len(calls) == 1
        assert not result["content"][0].get("is_error")


@pytest.mark.parametrize("strict", [True, False], ids=["strict", "regex-escapes"])
async def test_anthropic_stream_grep_arguments(running_gateway, strict):
    app, client, admin, key, _, _ = running_gateway
    await enable_tools(client, admin)
    requests, calls = [], []
    expected = {"uri": "viking://user/memories", "pattern": r'"aliases"\s*:\s*\{\d+\\a'}
    arguments = (
        r'{"uri":"viking://user/memories","pattern":"\"aliases\"\\s*:\\s*\\{\\d+\\\\\u0061"}'
    )
    if not strict:
        for escape in ("s", "{", "d"):
            arguments = arguments.replace("\\\\" + escape, "\\" + escape)

    async def backend(request):
        if request.path == "/mcp":
            calls.append(await request.json())
            return web.json_response({"id": 1, "result": {"content": []}})
        if request.path != "/v1/messages":
            return None
        requests.append(await request.json())
        value = native_response("anthropic", len(requests), owned=len(requests) == 1)
        if len(requests) > 1:
            return await wire_response(request, "anthropic", value, True)
        value["content"][-1].update(name="openviking_grep", input=expected)
        events = native_events("anthropic", value)
        split = arguments.index(r"\s") + 1
        deltas = [
            e["delta"] for e in events if e.get("delta", {}).get("type") == "input_json_delta"
        ]
        for delta, fragment in zip(deltas, (arguments[:split], arguments[split:]), strict=True):
            delta["partial_json"] = fragment
        return web.Response(body=b"".join(sse(e) for e in events), content_type="text/event-stream")

    app.state.test_backend["handler"] = backend
    response = await client.post(
        "/v1/messages",
        headers={"Authorization": "Bearer " + key["key"]},
        json=request_body("anthropic", True),
    )
    assert "gateway_tool_error" not in response.text
    assert visible_response("anthropic", response, True)["stop_reason"] == "end_turn"
    [call] = calls
    assert call["params"] == {"name": "grep", "arguments": expected}
    assert requests[1]["messages"][-2]["content"][-1]["input"] == expected
    assert not requests[1]["messages"][-1]["content"][0].get("is_error")


@pytest.mark.parametrize("used_gateway_tool", [False, True])
async def test_admin_disabling_anthropic_tools_preserves_history_and_logs(
    running_gateway, used_gateway_tool
):
    app, client, admin, key, _, _ = running_gateway
    await enable_tools(client, admin, capture=False)
    requests = []
    disabled = False

    async def backend(request):
        if request.path == "/mcp":
            return web.json_response({"id": 1, "result": {"content": []}})
        if request.path != "/v1/messages":
            return None
        payload = await request.json()
        requests.append(payload)
        if disabled:
            # Anthropic requires thinking before the last assistant's tool_use
            # when the client returns its tool result with thinking enabled.
            assistant = next(m for m in reversed(payload["messages"]) if m["role"] == "assistant")
            blocks = assistant["content"]
            if any(b["type"] == "tool_use" for b in blocks) and blocks[0]["type"] != "thinking":
                return web.json_response({"error": "missing thinking before tool_use"}, status=400)
        return web.json_response(
            native_response(
                "anthropic",
                len(requests),
                owned=used_gateway_tool and len(requests) == 1,
                mixed=not used_gateway_tool and not disabled,
            )
        )

    app.state.test_backend["handler"] = backend
    body = request_body("anthropic", False)
    headers = {"Authorization": "Bearer " + key["key"], "X-OpenViking-Session": "admin-switch"}
    first = await client.post("/v1/messages", headers=headers, json=body)
    assert first.status_code == 200, first.text
    body["messages"].extend(
        [
            {"role": "assistant", "content": first.json()["content"]},
            {
                "role": "user",
                "content": "Continue"
                if used_gateway_tool
                else [{"type": "tool_result", "tool_use_id": "client-1", "content": "/work"}],
            },
        ]
    )
    upstreams = (await client.get("/admin/upstreams", headers=admin)).json()
    upstream = next(u for u in upstreams if u["id"] == "anthropic")
    changed = await client.put(
        "/admin/upstreams/anthropic",
        headers=admin,
        json={
            "name": "anthropic",
            "protocol": "anthropic",
            "base_url": upstream["base_url"],
            "models": ["model"],
            "allow_gateway_tools": False,
        },
    )
    assert changed.status_code == 200, changed.text
    disabled = True
    response = await client.post("/v1/messages", headers=headers, json=body)
    assert response.status_code == 200, response.text
    logs = (await client.get("/admin/logs", headers=admin)).json()
    assert logs[0]["tool_skip_reason"] == "upstream_tools_disabled"
    if used_gateway_tool:
        assert logs[0]["degradation"] == "hidden_tool_history_unavailable"
        assert "signature" not in orjson.dumps(requests[-1]["messages"]).decode()
        # The echoed notices go with the hidden history they described.
        assert "> OpenViking" in orjson.dumps(body["messages"]).decode()
        assert "> OpenViking" not in orjson.dumps(requests[-1]["messages"]).decode()
    else:
        assert not logs[0].get("degradation")
        assert requests[-1]["messages"] == [requests[0]["messages"][0], *body["messages"][1:]]


async def test_tool_loop_logs_rounds_read_one_by_one(setup_kernel, credential, policy):
    """Rounds in different usage forms still add up, and nulls never break the sum."""
    kernel, store, _, _ = setup_kernel
    policy.update(gateway_tools=True, recall=False)
    prepared = await kernel.prepare(
        request_body("chat", False), "chat", {}, credential, {"id": "u"}, policy
    )
    loop = HiddenToolLoop(
        prepared, SimpleNamespace(allowed={"openviking_search"}), store, ResponseCapture("chat")
    )
    usages = [
        {"prompt_tokens": 1000, "prompt_cache_hit_tokens": 800, "prompt_tokens_details": None},
        {"prompt_tokens": 1100, "prompt_tokens_details": {"cached_tokens": 900}},
    ]
    for number, usage in enumerate(usages):
        loop.round = ToolRound([], [], usage, False)
        loop.observe()
        loop.rounds = number + 1
    loop.adapter.begin()
    loop.adapter.load(native_response("chat", 1))
    loop.round = loop.adapter.end()
    await loop.persist()
    assert loop.capture.usage["input_tokens"] == 2100
    assert loop.capture.usage["cached_tokens"] == 1700
    assert prepared.metrics["first_upstream_cached_tokens"] == 800
    assert prepared.metrics["hidden_upstream_cached_tokens"] == 900


@pytest.mark.parametrize(
    ("protocol", "streaming"),
    [("responses", False), ("responses", True), ("chat", True), ("anthropic", True)],
)
async def test_tool_continuation_transport_failure_has_fixed_detail(
    running_gateway, protocol, streaming
):
    from test_recall_notice import reply
    from test_upstream_timeout import CHAT, stream_failure

    app, client, admin, key, _, _ = running_gateway
    await enable_tools(client, admin, show_tool_calls=False)
    path, calls = {**PATHS, "chat": CHAT}[protocol], []

    async def backend(request):
        if request.path == "/mcp":
            return web.json_response({"id": 1, "result": {"content": []}})
        if request.path != path:
            return None
        calls.append(await request.json())
        if len(calls) > 1:
            # The provider drops the continuation without answering.
            request.transport.close()
            return web.Response()
        value = native_response(protocol, 1, owned=True)
        return await reply(request, protocol, value, streaming)

    app.state.test_backend["handler"] = backend
    response = await client.post(
        path,
        headers={"Authorization": "Bearer " + key["key"]},
        json=request_body(protocol, streaming),
    )
    assert len(calls) == 2
    detail = "Model upstream closed the connection"
    # aiohttp's own text names the peer; the client sees only the fixed detail.
    assert b"Server disconnected" not in response.content
    if not streaming:
        assert response.status_code == 502
        assert response.json()["reason"] == "upstream_disconnected"
        assert response.json()["detail"] == detail
        return
    assert response.status_code == 200
    kind = "server_error" if protocol == "responses" else "upstream_disconnected"
    assert stream_failure(protocol, response.content) == (kind, detail)
