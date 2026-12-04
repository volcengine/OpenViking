# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

import json
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from openviking.message import Message, TextPart, ToolPart
from openviking.models.vlm.base import ToolCall, VLMResponse
from openviking.session.checkpoints import CheckpointRequest
from openviking.session.compressor_v3 import SessionCompressorV3
from openviking.session.extraction_batch import (
    ExtractionBatchLimits,
    plan_extraction_batches,
    resolve_extraction_batch_limits,
)
from openviking.session.session import Session
from openviking.utils.token_estimation import estimate_text_tokens


def _message(message_id: str, role: str = "user", text: str = "content") -> Message:
    return Message(id=message_id, role=role, parts=[TextPart(text)])


def _summary_input_tokens(kwargs):
    prompt = kwargs.get("prompt")
    input_tokens = estimate_text_tokens(prompt) + (4 if prompt else 0)
    input_tokens += sum(
        estimate_text_tokens(message["content"]) + 4 for message in kwargs.get("messages") or []
    )
    if kwargs.get("tools"):
        input_tokens += estimate_text_tokens(json.dumps(kwargs["tools"], ensure_ascii=False))
    return input_tokens


def _render_small_summary(_template, variables):
    return variables["latest_archive_overview"] + "\n" + variables["messages"]


@pytest.mark.parametrize(
    ("path", "checkpoint"),
    [("create", False), ("update", False), ("create", True), ("update", True), ("batched", True)],
)
@pytest.mark.asyncio
async def test_summary_requests_keep_tool_inputs(monkeypatch, path, checkpoint):
    monkeypatch.setattr(
        "openviking.session.session.get_openviking_config",
        lambda: SimpleNamespace(memory=SimpleNamespace(summary_budget_retry_enabled=True)),
    )
    overview = "## Current State\nCompact"
    checkpoint_summary = "Checkpoint summary"
    window = 8192
    batched = path == "batched"
    request = CheckpointRequest(
        turn_anchor_message_id="u1",
        source_message_ids=("a1",),
        retained_message_token_budget=100,
        estimated_active_tokens=100,
    )
    image_data = "A" * 64
    json_image = "B" * 64
    image_placeholder = "[OpenViking inline image omitted: mime=image/*, base64_chars=64]"
    json_body = json.dumps({"data": [{"b64_json": json_image}], "enabled": False})
    arguments = [
        {"path": "config/a.toml", "content": "a" * 6000 + "\nmode = 'safe'"},
        {"path": "config/b.toml", "content": "b" * 6000 + "\nmode = 'fast'"},
    ]

    def response_for(name, **args):
        return VLMResponse(tool_calls=[ToolCall(id="1", name=name, arguments=args)])

    if path == "update":
        args = {"sections": {"Current State": {"op": "KEEP"}}}
        if checkpoint:
            args["checkpoint_summaries"] = [checkpoint_summary]
        responses = [response_for("update_working_memory", **args)]
    elif batched:
        responses = [
            overview,
            response_for("update_working_memory", sections={"Current State": {"op": "KEEP"}}),
            checkpoint_summary,
        ]
    elif checkpoint:
        responses = [
            response_for(
                "create_working_memory",
                working_memory=overview,
                checkpoint_summaries=[checkpoint_summary],
            )
        ]
    else:
        responses = [overview]

    materials = []
    for args in arguments:
        completion = AsyncMock(side_effect=responses)
        session = Session(viking_fs=None)
        session._get_vlm_config = AsyncMock(
            return_value=SimpleNamespace(is_available=lambda: True, get_completion_async=completion)
        )
        messages = [
            _message("u1", text="outside checkpoint source " + ("x" * 16500 if batched else "")),
            Message(
                id="a1",
                role="assistant",
                parts=[
                    ToolPart(
                        tool_name="write_file",
                        tool_input={
                            **args,
                            "image": f"data:image/png;base64,{image_data}",
                            "attachments": [{"b64_json": image_data}],
                            "json_body": json_body,
                        },
                        tool_status="completed",
                        tool_output="ok",
                    )
                ],
            ),
        ]
        generate = (
            session._generate_archive_summary_with_batching
            if batched
            else session._generate_archive_summary_async
        )
        result = await generate(
            messages,
            latest_archive_overview=overview if path == "update" else "",
            checkpoint_requests=[request] if checkpoint else None,
            session_window_context=window,
            output_language_override="en",
        )

        assert completion.await_count == len(responses)
        for call in completion.await_args_list:
            assert 0 < call.kwargs["max_tokens"] <= window - _summary_input_tokens(call.kwargs)
        prompt = completion.await_args.kwargs["prompt"]
        if checkpoint:
            assert result.checkpoint_summaries == (checkpoint_summary,)
            if not batched:
                prompt = prompt.split('<checkpoint_source index="0">', 1)[1].split(
                    "</checkpoint_source>", 1
                )[0]
            assert "outside checkpoint source" not in prompt
        materials.append(prompt)

    assert materials[0] != materials[1]
    for material, expected in zip(materials, arguments, strict=True):
        assert image_data not in material
        assert json_image not in material
        tool_record = material.split("[tool:write_file (completed)]", 1)[1]
        serialized_input = tool_record.split("input=", 1)[1].lstrip()
        actual, end = json.JSONDecoder().raw_decode(serialized_input)
        assert actual == {
            **expected,
            "image": "[OpenViking inline image omitted: mime=image/png, base64_chars=64]",
            "attachments": [{"b64_json": image_placeholder}],
            "json_body": json_body.replace(json_image, image_placeholder),
        }
        assert serialized_input[end:].splitlines()[0].strip() == "output=ok"


@pytest.mark.asyncio
@pytest.mark.parametrize("reserve_placeholder_keys", [False, True])
async def test_summary_request_preserves_entries_with_colliding_redacted_image_keys(
    reserve_placeholder_keys,
):
    image_one = "A" * 64
    image_two = "B" * 64
    first_key = f"data:image/png;base64,{image_one}"
    second_key = f"data:image/png;base64,{image_two}"
    placeholder = "[OpenViking inline image omitted: mime=image/png, base64_chars=64]"
    literal_suffix = f"{placeholder} (2)"
    original_descriptions = {
        first_key: "First image description",
        second_key: "Second image description",
    }
    ordinary = (
        {
            placeholder: "Ordinary key matching the placeholder",
            literal_suffix: "Ordinary key matching a generated suffix",
        }
        if reserve_placeholder_keys
        else {}
    )
    arguments = {"images": {**original_descriptions, **ordinary}}
    completion = AsyncMock(return_value="Compact summary")
    session = Session(viking_fs=None)
    session._get_vlm_config = AsyncMock(
        return_value=SimpleNamespace(is_available=lambda: True, get_completion_async=completion)
    )
    tool = ToolPart(
        tool_name="caption",
        tool_input=arguments,
        tool_status="completed",
        tool_output="ok",
    )
    message = Message(id="a1", role="assistant", parts=[tool])

    await session._generate_archive_summary_async([message], output_language_override="en")

    prompt = completion.await_args.kwargs["prompt"]
    assert image_one not in prompt
    assert image_two not in prompt
    serialized = prompt.split("[tool:caption (completed)] input=", 1)[1]
    actual, _ = json.JSONDecoder().raw_decode(serialized)
    images = actual["images"]
    assert {key: images[key] for key in ordinary} == ordinary
    descriptions = {key: value for key, value in images.items() if key not in ordinary}
    assert len(descriptions) == 2
    assert all(key.startswith(placeholder) for key in descriptions)
    assert set(descriptions.values()) == set(original_descriptions.values())
    assert tool.tool_input == {"images": {**original_descriptions, **ordinary}}


@pytest.mark.asyncio
@pytest.mark.parametrize("failover", [False, True])
@pytest.mark.parametrize("configured_limit", [None, 128, 20000])
@pytest.mark.parametrize("path", ["create", "update", "fallback", "retry"])
async def test_summary_output_budget_respects_configured_limit(
    monkeypatch, configured_limit, path, failover
):
    monkeypatch.setattr(
        "openviking.session.session.get_openviking_config",
        lambda: SimpleNamespace(
            output_language_override="en",
            memory=SimpleNamespace(summary_budget_retry_enabled=True),
        ),
    )
    update = VLMResponse(
        tool_calls=[
            ToolCall(
                id="1",
                name="update_working_memory",
                arguments={"sections": {"Current State": {"op": "UPDATE", "content": "compact"}}},
            )
        ]
    )
    responses = {
        "create": ["compact"],
        "update": [update],
        "fallback": ["no tool call", "compact"],
        "retry": ["x" * 12000, "x" * 12000, "compact"],
    }
    completion = AsyncMock(side_effect=responses[path])
    vlm = SimpleNamespace(
        is_available=lambda: True,
        get_completion_async=completion,
        max_tokens=configured_limit,
    )
    if failover:
        from openviking.models.vlm.backends.openai_vlm import OpenAIVLM
        from openviking.models.vlm.base import FailoverVLM

        primary = OpenAIVLM({"model": "gpt-4o", "api_key": "test", "max_tokens": configured_limit})
        backup = OpenAIVLM({"model": "gpt-4o", "api_key": "test", "max_tokens": configured_limit})
        vlm = FailoverVLM(primary, backup)
        vlm.is_available = lambda: True
        vlm.get_completion_async = completion
    session = Session(viking_fs=None)
    session._get_vlm_config = AsyncMock(return_value=vlm)

    await session._generate_archive_summary_async(
        [_message("u1")],
        latest_archive_overview="## Current State\nPrevious work"
        if path in ("update", "fallback")
        else "",
        session_window_context=10000,
    )

    assert completion.await_count == len(responses[path])
    for index, call in enumerate(completion.await_args_list):
        kwargs = call.kwargs
        input_tokens = _summary_input_tokens(kwargs)
        automatic_limit = 2500 if path == "retry" and index == 2 else 10000 - input_tokens
        expected_limit = (
            automatic_limit if configured_limit is None else min(automatic_limit, configured_limit)
        )
        assert kwargs["max_tokens"] == expected_limit
        assert input_tokens + kwargs["max_tokens"] <= 10000


@pytest.mark.asyncio
async def test_session_context_reserves_summary_before_active_messages():
    session = Session(viking_fs=None)
    summary = "Earlier decisions " * 10
    session._collect_session_context_components = AsyncMock(
        return_value={
            "messages": [_message("u1", text="latest question " * 100)],
            "latest_archive": {
                "overview": summary,
                "overview_tokens": estimate_text_tokens(summary),
            },
            "total_archives": 1,
            "failed_archives": 0,
        }
    )
    result = await session.get_session_context(token_budget=100)
    assert result["latest_archive_overview"] == summary
    assert result["messages"]
    assert result["estimatedTokens"] <= 100


@pytest.mark.asyncio
async def test_rolling_summary_stops_when_generated_summary_fills_material_window(monkeypatch):
    monkeypatch.setattr(
        "openviking.session.session._load_render_prompt", lambda: _render_small_summary
    )
    session = Session(viking_fs=None)
    session._get_vlm_config = AsyncMock(return_value=SimpleNamespace(is_available=lambda: True))
    generate = AsyncMock(return_value="x" * 400)
    session._generate_archive_summary_async = generate
    with pytest.raises(ValueError, match="summary exceeds the rolling material budget"):
        await session._generate_archive_summary_with_batching(
            [_message("u1", text="x" * 200), _message("u2", text="x" * 200)],
            latest_archive_overview="",
            session_window_context=100,
        )
    assert generate.await_count == 1


@pytest.mark.asyncio
async def test_rolling_summary_splits_a_single_oversized_message(monkeypatch):
    monkeypatch.setattr(
        "openviking.session.session._load_render_prompt", lambda: _render_small_summary
    )
    session = Session(viking_fs=None)
    session._get_vlm_config = AsyncMock(return_value=SimpleNamespace(is_available=lambda: True))
    chunks = []

    async def generate(messages, **kwargs):
        chunks.append(messages[0].content)
        assert messages[0].created_at == "2026-10-28T23:59:00Z"
        assert (
            sum(message.estimated_tokens for message in messages)
            + estimate_text_tokens(kwargs["latest_archive_overview"])
            <= 70
        )
        return "summary"

    session._generate_archive_summary_async = generate
    source = "word " * 200
    message = _message("u1", text=source)
    message.created_at = "2026-10-28T23:59:00Z"
    await session._generate_archive_summary_with_batching(
        [message], latest_archive_overview="", session_window_context=100
    )
    assert len(chunks) > 1
    assert "".join(chunks) == source


@pytest.mark.asyncio
async def test_rolling_summary_includes_compression_template_in_material_budget():
    from openviking.prompts import render_prompt
    from openviking.session import working_memory as wm

    session = Session(viking_fs=None)
    session._get_vlm_config = AsyncMock(return_value=SimpleNamespace(is_available=lambda: True))
    prior = "## Current State\n" + "x" * 4000
    source = "x" * 14000
    chunks = []

    async def generate(messages, latest_archive_overview="", **kwargs):
        chunks.extend(message.content for message in messages)
        prompt = render_prompt(
            "compression.ov_wm_v2_update",
            {
                "messages": wm.format_messages_for_wm(messages, []),
                "latest_archive_overview": latest_archive_overview,
                "wm_section_reminders": wm.build_wm_section_reminders(latest_archive_overview),
                "checkpoint_instructions": "",
                "output_language": "en",
            },
        )
        assert _summary_input_tokens({"prompt": prompt, "tools": [wm.WM_UPDATE_TOOL]}) <= int(
            8192 * 0.7
        )
        return "## Current State\ncompact"

    session._generate_archive_summary_async = AsyncMock(side_effect=generate)
    await session._generate_archive_summary_with_batching(
        [_message("u1", text=source)],
        latest_archive_overview=prior,
        session_window_context=8192,
        output_language_override="en",
    )
    assert len(chunks) > 1
    assert "".join(chunks) == source


@pytest.mark.asyncio
async def test_rolling_summary_with_real_update_template_fits_small_window(monkeypatch):
    monkeypatch.setattr(
        "openviking.session.session.get_openviking_config",
        lambda: SimpleNamespace(
            output_language_override="en",
            memory=SimpleNamespace(summary_budget_retry_enabled=True),
        ),
    )
    completion = AsyncMock(
        return_value=VLMResponse(
            tool_calls=[
                ToolCall(
                    id="1",
                    name="update_working_memory",
                    arguments={
                        "sections": {"Current State": {"op": "UPDATE", "content": "compact"}}
                    },
                )
            ]
        )
    )
    session = Session(viking_fs=None)
    session._get_vlm_config = AsyncMock(
        return_value=SimpleNamespace(is_available=lambda: True, get_completion_async=completion)
    )
    await session._generate_archive_summary_with_batching(
        [_message("u1", text="x" * 14000)],
        latest_archive_overview="## Current State\n" + "x" * 8000,
        session_window_context=8192,
    )
    assert completion.await_count > 1
    for call in completion.await_args_list:
        assert call.kwargs["tools"][0]["function"]["name"] == "update_working_memory"
        assert 0 < call.kwargs["max_tokens"] <= 8192 - _summary_input_tokens(call.kwargs)


@pytest.mark.asyncio
@pytest.mark.parametrize("path", ["missing_tool", "invalid_arguments", "checkpoint"])
async def test_update_fallback_and_checkpoint_check_final_summary_budget(monkeypatch, path):
    session = Session(viking_fs=None)
    checkpoint = path == "checkpoint"
    prior = "## Current State\n" + "x" * 12000
    response = (
        VLMResponse(
            tool_calls=[
                ToolCall(
                    id="1",
                    name="update_working_memory",
                    arguments={
                        "sections": {"Current State": {"op": "KEEP"}},
                        "checkpoint_summaries": ["checkpoint"],
                    },
                )
            ]
        )
        if checkpoint
        else "no tool call"
    )
    if path == "invalid_arguments":
        response = VLMResponse(
            tool_calls=[ToolCall(id="1", name="update_working_memory", arguments={})]
        )
    completion = AsyncMock(
        side_effect=[response, "compact"] if checkpoint else [response, "x" * 12000, "compact"]
    )
    vlm = SimpleNamespace(is_available=lambda: True, get_completion_async=completion)
    session._get_vlm_config = AsyncMock(return_value=vlm)
    monkeypatch.setattr(
        "openviking.session.session.get_openviking_config",
        lambda: SimpleNamespace(
            output_language_override="en",
            memory=SimpleNamespace(summary_budget_retry_enabled=True),
        ),
    )
    result = await session._generate_archive_summary_async(
        [_message("u1")],
        latest_archive_overview=prior,
        session_window_context=10000,
        checkpoint_requests=[
            CheckpointRequest(
                turn_anchor_message_id="u1",
                source_message_ids=("u1",),
                retained_message_token_budget=100,
                estimated_active_tokens=100,
            )
        ]
        if checkpoint
        else None,
    )
    assert (result.overview if checkpoint else result) == "compact"
    for call in completion.await_args_list:
        kwargs = call.kwargs
        assert kwargs["max_tokens"] == 10000 - _summary_input_tokens(kwargs)
    if checkpoint:
        assert result.checkpoint_summaries == ("checkpoint",)
    assert completion.await_args_list[-1].kwargs["messages"][0]["role"] == "system"
    if checkpoint:
        from openviking.session.working_memory import merge_wm_sections

        expected_overview = merge_wm_sections(prior, {"Current State": {"op": "KEEP"}})
    else:
        expected_overview = "x" * 12000
    assert completion.await_args_list[-1].kwargs["messages"][1]["content"] == expected_overview


@pytest.mark.asyncio
async def test_update_budget_retry_uses_complete_merged_summary(monkeypatch):
    from openviking.session.working_memory import merge_wm_sections

    prior = "## Current State\n" + "x" * 12000 + "\n\n## Key Facts & Decisions\n- Old fact"
    operations = {
        "Current State": {"op": "KEEP"},
        "Key Facts & Decisions": {"op": "APPEND", "items": ["New fact"]},
    }
    merged = merge_wm_sections(prior, operations)
    completion = AsyncMock(
        side_effect=[
            VLMResponse(
                tool_calls=[
                    ToolCall(
                        id="1",
                        name="update_working_memory",
                        arguments={"sections": operations},
                    )
                ]
            ),
            "compact",
        ]
    )
    session = Session(viking_fs=None)
    session._get_vlm_config = AsyncMock(
        return_value=SimpleNamespace(is_available=lambda: True, get_completion_async=completion)
    )
    monkeypatch.setattr(
        "openviking.session.session.get_openviking_config",
        lambda: SimpleNamespace(
            output_language_override="en",
            memory=SimpleNamespace(summary_budget_retry_enabled=True),
        ),
    )

    result = await session._generate_archive_summary_async(
        [_message("u1", text="New fact")],
        latest_archive_overview=prior,
        session_window_context=10000,
    )

    assert result == "compact"
    assert completion.await_count == 2
    retry = completion.await_args_list[-1].kwargs
    assert retry["messages"][1]["content"] == merged
    assert "Old fact" in merged and "New fact" in merged
    assert not retry.get("tools")
    assert "complete Working Memory" in retry["messages"][0]["content"]


@pytest.mark.asyncio
async def test_fallback_rejects_input_larger_than_model_window():
    session = Session(viking_fs=None)
    completion = AsyncMock()
    session._get_vlm_config = AsyncMock(
        return_value=SimpleNamespace(get_completion_async=completion)
    )
    with pytest.raises(ValueError, match="prompt exceeds session_window_context"):
        await session._fallback_generate_wm_creation(
            "source", [_message("u1")], session_window_context=20
        )
    completion.assert_not_awaited()


def test_auto_commit_policy_resolves_phase2_batch_limits():
    limits = resolve_extraction_batch_limits(
        {
            "pending_token_threshold": 8000,
            "message_count_threshold": 40,
        }
    )

    assert limits == ExtractionBatchLimits(max_message_tokens=8000, max_messages=40)
    assert resolve_extraction_batch_limits(None).enabled is False
    assert resolve_extraction_batch_limits({}).enabled is False


def test_phase2_batches_split_an_oversized_batch_by_message_count():
    messages = [_message(f"m{index}") for index in range(5)]

    batches = plan_extraction_batches(
        messages,
        ExtractionBatchLimits(max_messages=2),
    )

    assert [[message.id for message in batch.messages] for batch in batches] == [
        ["m0", "m1"],
        ["m2", "m3"],
        ["m4"],
    ]


def test_phase2_batches_split_an_oversized_batch_by_token_count():
    messages = [_message(f"m{index}", text="word " * 80) for index in range(3)]
    one_message_tokens = messages[0].estimated_tokens

    batches = plan_extraction_batches(
        messages,
        ExtractionBatchLimits(max_message_tokens=one_message_tokens),
    )

    assert [[message.id for message in batch.messages] for batch in batches] == [
        ["m0"],
        ["m1"],
        ["m2"],
    ]
    assert all(batch.estimated_tokens <= one_message_tokens for batch in batches)


def test_phase2_batches_keep_a_turn_together_when_it_fits():
    messages = [
        _message("u1", text="question"),
        _message("a1", role="assistant", text="answer"),
        _message("u2", text="next"),
        _message("a2", role="assistant", text="done"),
    ]

    batches = plan_extraction_batches(
        messages,
        ExtractionBatchLimits(max_messages=2),
    )

    assert [[message.id for message in batch.messages] for batch in batches] == [
        ["u1", "a1"],
        ["u2", "a2"],
    ]


@pytest.mark.asyncio
async def test_working_memory_batches_carry_the_previous_summary_forward(monkeypatch):
    monkeypatch.setattr(
        "openviking.session.session._load_render_prompt", lambda: _render_small_summary
    )
    vlm = type("VLM", (), {"is_available": lambda self: True})()
    session = Session(
        viking_fs=None,
        vlm_resolver=type(
            "Resolver",
            (),
            {"get_vlm": AsyncMock(return_value=vlm)},
        )(),
    )
    messages = [_message(f"u{index}", text="x" * 100) for index in range(1, 4)]
    calls = []

    async def generate(batch, latest_archive_overview="", checkpoint_requests=None, **kwargs):
        calls.append(
            (
                [message.id for message in batch],
                latest_archive_overview,
                list(checkpoint_requests or []),
            )
        )
        return f"{latest_archive_overview}|{batch[0].id}"

    session._generate_archive_summary_async = AsyncMock(side_effect=generate)

    result = await session._generate_archive_summary_with_batching(
        messages,
        latest_archive_overview="previous",
        session_window_context=60,
    )

    assert result == "previous|u1|u2|u3"
    assert [(ids, previous) for ids, previous, _ in calls] == [
        (["u1"], "previous"),
        (["u2"], "previous|u1"),
        (["u3"], "previous|u1|u2"),
    ]


@pytest.mark.asyncio
async def test_working_memory_batches_reserve_room_for_rolling_summary(monkeypatch):
    monkeypatch.setattr(
        "openviking.session.session._load_render_prompt", lambda: _render_small_summary
    )
    vlm = type("VLM", (), {"is_available": lambda self: True})()
    session = Session(
        viking_fs=None,
        vlm_resolver=type(
            "Resolver",
            (),
            {"get_vlm": AsyncMock(return_value=vlm)},
        )(),
    )
    messages = [_message(f"u{index}", text="x" * 90) for index in range(1, 5)]
    calls = []
    summaries = [f"summary{index}".ljust(48, "x") for index in range(1, 4)]

    async def generate(batch, latest_archive_overview="", checkpoint_requests=None, **kwargs):
        calls.append(([message.id for message in batch], latest_archive_overview))
        return summaries[len(calls) - 1]

    session._generate_archive_summary_async = AsyncMock(side_effect=generate)

    result = await session._generate_archive_summary_with_batching(
        messages,
        latest_archive_overview="",
        session_window_context=100,
    )

    assert result == summaries[2]
    assert calls == [
        (["u1", "u2"], ""),
        (["u3"], summaries[0]),
        (["u4"], summaries[1]),
    ]


@pytest.mark.asyncio
async def test_working_memory_no_vlm_fallback_uses_all_messages(monkeypatch):
    messages = [_message("u1"), _message("u2"), _message("u3")]
    config = type("Config", (), {"vlm": None})()
    monkeypatch.setattr("openviking.session.session.get_openviking_config", lambda: config)
    session = Session(
        viking_fs=None,
        vlm_resolver=type(
            "Resolver",
            (),
            {"get_vlm": AsyncMock(return_value=None)},
        )(),
    )

    result = await session._generate_archive_summary_with_batching(
        messages,
        latest_archive_overview="",
    )

    assert result == "# Session Summary\n\n**Overview**: 3 turns, 3 messages"


@pytest.mark.asyncio
@pytest.mark.parametrize("path", ["create", "update", "fallback"])
@pytest.mark.parametrize(
    "message",
    [
        "Error code: 400 - InvalidParameter: Total tokens of multi-modal content "
        "and text exceed max message tokens.",
        "503 Service Unavailable",
    ],
)
async def test_working_memory_propagates_model_errors(monkeypatch, path, message):
    error = RuntimeError(message)
    completion = AsyncMock(side_effect=["no tool call", error] if path == "fallback" else error)
    vlm = SimpleNamespace(is_available=lambda: True, get_completion_async=completion)
    monkeypatch.setattr(
        "openviking.session.session.get_openviking_config",
        lambda: SimpleNamespace(output_language_override="en"),
    )
    session = Session(
        viking_fs=None,
        vlm_resolver=SimpleNamespace(get_vlm=AsyncMock(return_value=vlm)),
    )

    async def summarize():
        return await session._generate_archive_summary_async(
            [_message("u1")],
            latest_archive_overview="" if path == "create" else "## Current State\nPrevious work",
        )

    with pytest.raises(RuntimeError) as raised:
        await summarize()

    assert raised.value is error
    assert completion.await_count == (2 if path == "fallback" else 1)


@pytest.mark.asyncio
async def test_working_memory_prompt_uses_turn_created_at_in_messages(monkeypatch):
    prompts = []

    def render_prompt(_prompt_id, variables):
        prompts.append(dict(variables))
        return "prompt"

    monkeypatch.setattr("openviking.session.session._load_render_prompt", lambda: render_prompt)
    monkeypatch.setattr(
        "openviking.session.session.get_openviking_config",
        lambda: SimpleNamespace(output_language_override="en"),
    )
    vlm = SimpleNamespace(
        is_available=lambda: True,
        get_completion_async=AsyncMock(return_value="wm"),
    )
    session = Session(
        viking_fs=None,
        vlm_resolver=SimpleNamespace(get_vlm=AsyncMock(return_value=vlm)),
    )

    await session._generate_archive_summary_async(
        [
            Message(
                id="u0",
                role="user",
                parts=[TextPart("content")],
                created_at="2026-10-28T23:59:00Z",
            )
        ]
    )
    await session._generate_archive_summary_async(
        [
            Message(
                id="u1",
                role="user",
                parts=[TextPart("content")],
                created_at="2026-10-29T08:00:00Z",
            )
        ],
        latest_archive_overview="## Current State\nPrevious work",
    )

    assert all("created_at" not in prompt for prompt in prompts)
    assert '<turn created_at="2026-10-28">' in prompts[0]["messages"]
    assert '<turn created_at="2026-10-29">' in prompts[1]["messages"]


@pytest.mark.asyncio
async def test_long_term_memory_batches_follow_the_planned_limit():
    session = Session(viking_fs=None)
    messages = [_message("u1"), _message("u2"), _message("u3")]
    recorded_batches = []

    async def extract(batch, memory_types):
        return [batch[0].id]

    async def record(operation_name, step, batch, fn):
        result = await fn()
        recorded_batches.append((operation_name, step, [message.id for message in batch]))
        return result

    result = await session._extract_long_term_memories_with_batching(
        batches=SessionCompressorV3.plan_long_term_extraction(
            messages,
            ExtractionBatchLimits(max_messages=1),
            allowed_memory_types={"events"},
        ),
        archive_uri="viking://user/default/sessions/s1/history/archive_001",
        extract_batch=extract,
        record_batch=record,
    )

    assert result == ["u1", "u2", "u3"]
    assert [message_ids for _, _, message_ids in recorded_batches] == [
        ["u1"],
        ["u2"],
        ["u3"],
    ]
    assert all(step == "long_term" for _, step, _ in recorded_batches)
