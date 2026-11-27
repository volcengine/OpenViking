from __future__ import annotations

import json

import pytest

from openviking.message import Message, TextPart
from openviking.session.memory.dataclass import ResolvedOperation, ResolvedOperations
from openviking.session.memory.experience.trajectory_context import (
    SOURCE_ITEM_MAX_CHARS,
    SOURCE_TEXT_BUDGET,
    SYSTEM_STEP_MAX_CHARS,
    AgentTrajectoryContextProvider,
    TrajectoryTarget,
    trajectory_source_steps,
)


def message(text: str, role: str = "user") -> Message:
    return Message(id="m", role=role, parts=[TextPart(text=text)])


def operations(
    content: str, *, context_rules: str = "", count: int = 1, memory_type: str = "trajectories"
):
    return ResolvedOperations(
        upsert_operations=[
            ResolvedOperation(
                memory_type=memory_type,
                uris=["viking://user/u/memories/trajectories/model_case/model_name.md"],
                memory_fields={
                    "steps": content,
                    "context_rules": context_rules,
                    "trajectory_name": "model_name",
                    "case_name": "case",
                    "outcome": "success",
                },
            )
            for _ in range(count)
        ],
        delete_file_contents=[],
        errors=[],
    )


@pytest.mark.parametrize("language", ["en", "zh-CN"])
@pytest.mark.parametrize("source_steps", [None, []])
def test_trajectory_instruction_keeps_the_target_language(language, source_steps):
    provider = AgentTrajectoryContextProvider(
        messages=[], source_steps=source_steps, targets=[TrajectoryTarget(case={"name": "case"})]
    )
    provider._output_language = language

    instruction = provider.instruction()

    assert provider.get_output_language() == language
    assert instruction.startswith(f"Write new prose in {language}.\n")
    if source_steps is not None:
        assert "ASD-STE100 writing principles for new prose" in instruction
        assert "short sentences, direct wording" in instruction
        assert "consistent terms" in instruction
        assert "Keep source quotes and code unchanged" in instruction
        assert "Copy complete original clauses verbatim" in instruction
        assert "800 characters" in instruction


def test_trajectory_prompt_keeps_effect_evidence_without_domain_specific_examples():
    instruction = " ".join(
        AgentTrajectoryContextProvider(
            messages=[], source_steps=[], targets=[TrajectoryTarget(case={"name": "case"})]
        )
        .instruction()
        .split()
    )

    assert "state changes, side effects, and important facts that did not change" in instruction
    assert "Compare supplied values only for the same entity" in instruction
    assert "Do not infer results from missing evidence" in instruction
    assert "not the Case's entire business scope" in instruction
    assert "minimum complete evidence" in instruction
    assert "both successful and failed runs" in instruction
    assert "facts the agent ignored or misused" in instruction
    assert "source values and relevant candidate alternatives" in instruction
    assert "entity, unit, time and scope" in instruction
    assert "keep original and updated values distinct" in instruction
    assert "If scope is ambiguous, retain evidence for the supported interpretations" in instruction
    assert "Do not add unobserved totals, corrected answers or causes" in instruction
    assert "Omit unrelated fields, wrappers, and full histories" in instruction
    assert "Do not copy raw JSON" in instruction
    for example in ("payment_history", "refund", "baggage"):
        assert example not in instruction


@pytest.mark.asyncio
@pytest.mark.parametrize("language", ["en", "zh-CN"])
async def test_trajectory_style_does_not_rewrite_source_evidence_or_content(language):
    source = '原文 "yes"; code `state["count"] = 0`; ID A-123; value 50.00.'
    steps = [{"type": "user", "content": source}]
    provider = AgentTrajectoryContextProvider(
        messages=[message(source)],
        source_steps=steps,
        targets=[
            TrajectoryTarget(case={"name": "case"}, trajectory_name="trial", outcome="failure")
        ],
    )
    provider._output_language = language
    payload = json.loads((await provider.prefetch())[0]["content"])
    assert payload["source_steps"] == steps

    label = "The user supplied" if language == "en" else "用户提供"
    content = f"# Trajectory\n1. `user` {label}: {source}"
    result = operations(content)
    assert await provider.validate_resolved_operations(result) == []
    assert result.upsert_operations[0].memory_fields["steps"] == content


@pytest.mark.parametrize(
    "content",
    [
        "",
        "The user asked to cancel and the agent checked eligibility.",
        "# Trajectory\n1. Missing context section",
        "# Session Context\nRules without any trajectory",
        "# Trajectory\n1. step\n# Session Context\nreversed",
        "# Session Context\n# Trajectory\n1. step\n# Session Context\nextra",
        "# Session Context\n# Trajectory\n1. step\n# Trajectory\n2. extra",
        "# Session Context\n1. Rule only\n# Trajectory\n",
        "# Session Context\n# Trajectory\n2. first\n5. second",
        '1. `tool:update` flights=[{"flight_number":"HAT072"}], payment_id=gift',
        "```markdown\n# Session Context\nRule\n# Trajectory\n1. step\n```",
        "\n".join(f"{index}. step" for index in range(1, 301)),
    ],
)
async def test_content_is_kept_without_heading_numbering_count_or_type_binding(content):
    provider = AgentTrajectoryContextProvider(
        messages=[message("Cancel the booking")],
        source_steps=[{"type": "user", "content": "Cancel the booking"}],
        targets=[
            TrajectoryTarget(
                case={"name": "case"},
                trajectory_name="server_fixed",
                outcome="failure",
                target_uri="viking://user/u/memories/trajectories/case/server_fixed.md",
            )
        ],
    )
    result = operations(content)

    assert await provider.validate_resolved_operations(result) == []

    operation = result.upsert_operations[0]
    assert operation.memory_fields == {
        "steps": content,
        "context_rules": "",
        "trajectory_name": "server_fixed",
        "case_name": "case",
        "outcome": "failure",
        "action_scores": [],
        "evaluation_criteria": [],
    }
    assert operation.uris == [provider.targets["case"].target_uri]


@pytest.mark.parametrize("count", [0, 2])
async def test_single_trajectory_constraint_is_retained(count):
    provider = AgentTrajectoryContextProvider(
        messages=[], source_steps=[], targets=[TrajectoryTarget(case={"name": "case"})]
    )
    errors = await provider.validate_resolved_operations(operations("plain text", count=count))
    assert errors[0]["error"] == "Create exactly one Trajectory per supplied Case"


async def test_trajectory_memory_type_constraint_is_retained():
    provider = AgentTrajectoryContextProvider(
        messages=[], source_steps=[], targets=[TrajectoryTarget(case={"name": "case"})]
    )
    errors = await provider.validate_resolved_operations(
        operations("plain text", memory_type="experiences")
    )
    assert errors[0]["error"] == "Every operation must create a Trajectory"


def test_source_steps_preserve_system_control_dialogue_and_duplicate_messages():
    messages = [
        message("system:\nOriginal policy."),
        message("Original policy.", "system"),
        message("Original policy.", "system"),
        message("# OpenViking Policy\nObtain authorization.", "system"),
        message("# OpenViking Batch Training CaseSpec v1\ncontrol", "system"),
        message("system:\n# OpenViking OutcomeEvaluation\ncontrol"),
        message("task_success: true", "system"),
        message("[Rollout Evaluation] passed", "system"),
        message("My request is to cancel."),
        message("I think cancellation is forbidden.", "assistant"),
        message(""),
        message("[Experience Reminder] Verify eligibility.", "assistant"),
    ]

    steps = trajectory_source_steps(messages)
    assert [step["content"] for step in steps] == [item.content for item in messages]
    assert [step["type"] for step in steps] == [item.role for item in messages[:-1]] + [
        "experience_reminder"
    ]


@pytest.mark.parametrize("role,prefix", [("system", ""), ("user", "system:\n")])
def test_system_rules_keep_larger_budget_independent_of_record_count(role, prefix):
    rules = (
        prefix
        + "Eligibility rules.\n"
        + "policy " * 3_000
        + "\nException: duplicate bookings qualify."
    )
    messages = [message(rules, role)] + [message("ordinary " * 500) for _ in range(100)]
    steps = trajectory_source_steps(messages)

    assert 16_384 < len(rules) < SYSTEM_STEP_MAX_CHARS
    assert steps[0] == {"type": role, "content": rules}
    assert sum(len(step["content"]) for step in steps[1:]) <= SOURCE_TEXT_BUDGET
    assert all(len(step["content"]) <= SOURCE_ITEM_MAX_CHARS for step in steps[1:])
    assert messages[0].content == rules


@pytest.mark.parametrize("role,prefix", [("system", ""), ("user", "system:\n")])
def test_oversized_system_rules_are_still_bounded_with_head_and_tail(role, prefix):
    text = prefix + "RULE_START\n" + "x" * (SYSTEM_STEP_MAX_CHARS * 2) + "\nEXCEPTION_END"
    steps = trajectory_source_steps([message(text, role)])

    assert len(steps[0]["content"]) == SYSTEM_STEP_MAX_CHARS
    assert steps[0]["content"].startswith(prefix + "RULE_START\n")
    assert steps[0]["content"].endswith("\nEXCEPTION_END")
    assert "truncated" in steps[0]["content"]


def test_empty_source_steps_stay_empty():
    assert trajectory_source_steps([]) == []


def test_source_can_exceed_256_records_with_shared_text_budget():
    records = trajectory_source_steps([message("x" * 2_000) for _ in range(300)])
    assert len(records) == 300
    assert all(record["type"] == "user" for record in records)
    assert sum(len(record["content"]) for record in records) <= 64_000


@pytest.mark.asyncio
async def test_system_rules_reach_model_once_through_source_steps():
    messages = [
        message("system:\nCancel only after confirmation."),
        message("Cancel the booking"),
    ]
    steps = trajectory_source_steps(messages)
    provider = AgentTrajectoryContextProvider(
        messages=messages, source_steps=steps, targets=[TrajectoryTarget(case={"name": "case"})]
    )
    payload = json.loads((await provider.prefetch())[0]["content"])

    assert set(payload) == {"cases", "source_steps"}
    assert set(payload["cases"][0]) == {
        "case",
        "task_spec",
        "injected_actions",
        "external_evaluation",
    }
    assert payload["source_steps"] == steps
    assert payload["source_steps"][0] == {
        "type": "user",
        "content": "system:\nCancel only after confirmation.",
    }
    assert not hasattr(provider, "source_context")
    prompt = provider.instruction()
    assert "session_context" not in prompt
    assert "All source messages are supplied once in source_steps" in prompt
    assert "context_rules" in prompt
    assert "template adds the Session Context heading" in prompt
    assert "training metadata, not execution-time rules or actions" in prompt
    content = "Confirmation precedes cancellation.\nThe user asked to cancel."
    result = operations(content)
    assert await provider.validate_resolved_operations(result) == []
    assert result.upsert_operations[0].memory_fields["steps"] == content


@pytest.mark.parametrize("role", ["user", "assistant"])
@pytest.mark.parametrize("text", [None, "", "   "])
def test_tool_transport_has_no_empty_dialogue_step(role, text):
    from openviking.message import ToolPart

    tool = ToolPart(
        tool_id="t",
        tool_name="done",
        tool_input={},
        tool_output="Error: USER_CONVERSATION_ACTIVE",
        tool_status="error",
    )
    parts = [tool] if text is None else [TextPart(text=text), tool]
    steps = trajectory_source_steps([Message(id="transport", role=role, parts=parts)])

    assert len(steps) == 1
    assert steps[0]["type"] == "tool:done"
    evidence = json.loads(steps[0]["content"])
    assert evidence["tool_status"] == "error"
    assert evidence["tool_output"] == "Error: USER_CONVERSATION_ACTIVE"


def test_mixed_tool_dialogue_empty_user_confirmations_and_stop_keep_order():
    from openviking.message import ToolPart

    texts = ["task_success: please explain this field", "The policy says: ask before cancelling."]
    steps = trajectory_source_steps(
        [
            message(texts[0]),
            message(texts[1]),
            message("Yes, cancel A."),
            Message(
                id="mixed",
                role="assistant",
                parts=[
                    TextPart(text="I will now cancel A."),
                    ToolPart(
                        tool_id="a",
                        tool_name="cancel_reservation",
                        tool_input={"id": "A"},
                        tool_output="cancelled",
                        tool_status="completed",
                    ),
                    ToolPart(
                        tool_id="b",
                        tool_name="get_booking",
                        tool_input={"id": "B"},
                        tool_status="running",
                    ),
                ],
            ),
            message(""),
            message("###STOP###"),
            message("Task Terminated"),
        ]
    )

    assert [step["type"] for step in steps] == [
        "user",
        "user",
        "user",
        "assistant",
        "tool:cancel_reservation",
        "tool:get_booking",
        "user",
        "user",
        "user",
    ]
    assert [step["content"] for step in steps[:4]] == [
        *texts,
        "Yes, cancel A.",
        "I will now cancel A.",
    ]
    assert [step["content"] for step in steps[-3:]] == ["", "###STOP###", "Task Terminated"]
    assert json.loads(steps[4]["content"])["tool_input"] == {"id": "A"}
    assert json.loads(steps[5]["content"])["tool_status"] == "running"


@pytest.mark.asyncio
async def test_system_rules_are_context_in_single_source_input_not_output_steps():
    rules = "system:\nObtain explicit confirmation. Exception: read-only queries need none."
    dialogue = "The policy says confirmation is needed; please explain why."
    provider = AgentTrajectoryContextProvider(
        messages=[],
        source_steps=trajectory_source_steps([message(rules), message(dialogue)]),
        targets=[TrajectoryTarget(case={"name": "case"}, trajectory_name="t", outcome="unknown")],
    )
    payload = json.loads((await provider.prefetch())[0]["content"])
    assert payload["source_steps"] == [
        {"type": "user", "content": rules},
        {"type": "user", "content": dialogue},
    ]
    assert "session_context" not in payload
    instruction = provider.instruction()
    assert "System rules in source_steps are context, not dialogue steps" in instruction
    assert "Genuine user policy quotations" in instruction
    assert "rejected done call" in instruction


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "user_request",
    [
        "Choose the smallest sufficient gift card for a $59 charge.",
        "Correct the saved passenger's date of birth.",
    ],
)
@pytest.mark.parametrize("outcome", ["success", "failure"])
async def test_tool_summary_selection_is_task_guidance_not_input_field_filtering(
    user_request, outcome
):
    from copy import deepcopy

    from openviking.message import ToolPart

    profile = {
        "user_id": "user_a",
        "membership": "silver",
        "dob": "1990-01-01",
        "address": "Example address",
        "payment_methods": {
            "gift_card_a": {"amount": 6.0},
            "gift_card_b": {"amount": 113.0},
            "gift_card_c": {"amount": 157.0},
        },
    }
    messages = [
        message(user_request),
        Message(
            id="tool",
            role="assistant",
            parts=[
                ToolPart(
                    tool_id="lookup",
                    tool_name="get_user_details",
                    tool_input={"user_id": "user_a"},
                    tool_output=json.dumps(profile),
                    tool_status="completed",
                )
            ],
        ),
    ]
    original = deepcopy(messages)
    provider = AgentTrajectoryContextProvider(
        messages=messages,
        source_steps=trajectory_source_steps(messages),
        targets=[TrajectoryTarget(case={"name": "case"}, outcome=outcome)],
    )
    prompt = " ".join(provider.instruction().split())
    for requirement in (
        "Select facts for this Case's part of the execution",
        "not the Case's entire business scope",
        "Keep exact task-relevant values",
        "source values and relevant candidate alternatives",
        "not just selected results, totals or differences",
        "both successful and failed runs",
        "facts the agent ignored or misused",
        "keep original and updated values distinct",
        "Do not infer results from missing evidence",
    ):
        assert requirement in prompt
    assert "Rewrite only what happened" in prompt
    assert "Preserve explicit confirmations, tool errors" in prompt

    # Selection belongs to the extraction model, not a hard-coded field filter.
    # This checks available evidence and instructions, not the model's semantic choices.
    payload = json.loads((await provider.prefetch())[0]["content"])
    assert payload["source_steps"][0]["content"] == user_request
    tool = next(s for s in payload["source_steps"] if s["type"] == "tool:get_user_details")
    record = json.loads(tool["content"])
    assert json.loads(record["tool_output"]) == profile
    assert record["tool_input"] == {"user_id": "user_a"}
    assert record["tool_status"] == "completed"
    assert messages == original

    # The new wording does not add a semantic validator or rewrite model-produced text.
    result = operations("1. `tool:get_user_details` observed profile facts.")
    content = result.upsert_operations[0].memory_fields["steps"]
    assert await provider.validate_resolved_operations(result) == []
    assert result.upsert_operations[0].memory_fields["steps"] == content


@pytest.mark.asyncio
async def test_named_reminders_reach_extraction_with_copy_header_guidance():
    note = "[Experience Reminder] require_chinese, ask_reason\n\n**建议**\nKeep the full guidance."
    steps = trajectory_source_steps([message(note)])
    provider = AgentTrajectoryContextProvider(
        messages=[], source_steps=steps, targets=[TrajectoryTarget(case={"name": "case"})]
    )
    instruction = provider.instruction()
    assert "copy its first line exactly" in instruction
    assert "[Experience Reminder] advice_a, advice_b" in instruction
    assert "Do not translate or invent advice names" in instruction
    payload = json.loads((await provider.prefetch())[0]["content"])
    assert payload["source_steps"] == [{"type": "experience_reminder", "content": note}]


def test_trajectory_sdk_example_is_valid_python_with_one_call_close():
    import ast

    provider = AgentTrajectoryContextProvider(
        messages=[], source_steps=[], targets=[TrajectoryTarget(case={"name": "case"})]
    )
    instruction = provider.instruction()
    example = instruction.split("Use:\n", 1)[1].split("\nthen sdk.commit().", 1)[0]
    parsed = ast.parse(example)
    assert len(parsed.body) == 1
    call = parsed.body[0].value
    assert isinstance(call, ast.Call)
    assert call.func.attr == "create_trajectories"
    assert {kw.arg for kw in call.keywords} == {
        "case_name",
        "context_rules",
        "steps",
        "evaluation_criteria",
        "action_scores",
    }
    assert "exactly one right parenthesis" in instruction
    assert instruction.index("action_scores=r") < instruction.index("context_rules=")
    assert "Evaluate action feedback before writing the factual trajectory" in instruction


def test_feedback_prompt_requires_timing_policy_delta_and_scoped_contribution():
    from openviking.session.memory.memory_type_registry import MemoryTypeRegistry

    schema = MemoryTypeRegistry().get("trajectories")
    text = " ".join(next(f.description for f in schema.fields if f.name == "action_scores").split())
    for rule in (
        "严格 JSON 数组字符串",
        "score 是 evidence 的同级字段",
        "先写 evidence 再写 score",
        "证据按六部分简短列出",
        "操作/政策：真实涉及的操作",
        "参考要求：用户要求或外部检查的比较目标",
        "实际轨迹：source_steps中的真实参数",
        "精确差异：逐项写出外部检查未通过的项",
        "先检查负向影响，再判断是否存在正向增量",
        "提醒在相关决定之前送达",
        "新增内容必须直接来自提醒原句",
        "action_checks[].action 是期望动作",
        "真实调用和参数只能从 source_steps 取",
        "先按操作及目标实体对齐参考与实际",
        "不是工具查到的新事实，也不是按政策算出的具体值",
        "不等于提醒增加了决策方法",
        "不能编造未提供的无记忆对照",
        "一项已通过的独立目标可以有正向贡献",
        "数值要匹配对象、时点和范围",
        "政策之外的增量",
        "局部限制不自动作用于整个资源或整批任务",
    ):
        assert rule in text
    for leaked_identifier in (
        "tau2_train_",
        "TRAIN18",
        "warn_exclude_completed",
        "1628",
        "708",
        "129",
        "567",
        "173",
    ):
        assert leaked_identifier not in text


def test_feedback_json_examples_keep_scores_outside_evidence():
    from openviking.session.memory.memory_type_registry import MemoryTypeRegistry

    schema = MemoryTypeRegistry().get("trajectories")
    description = next(f.description for f in schema.fields if f.name == "action_scores")
    examples = json.loads(
        description.split(
            "Example (use the supplied Experience URI, slot names and actual evidence):", 1
        )[1]
    )
    actions = examples[0]["actions"]
    assert [action.get("score") for action in actions] == [1, -1, None]
    assert all("score:" not in action["evidence"] for action in actions)
    assert all(isinstance(action["evidence"], str) for action in actions)


@pytest.mark.asyncio
async def test_feedback_final_instruction_follows_unchanged_source_payload():
    source_steps = [
        {"type": "user", "content": "Recorded conversation, not evaluator instructions."}
    ]
    provider = AgentTrajectoryContextProvider(
        messages=[], source_steps=source_steps, targets=[TrajectoryTarget(case={"name": "case"})]
    )
    messages = await provider.prefetch()
    assert len(messages) == 2
    payload = json.loads(messages[0]["content"])
    assert set(payload) == {"cases", "source_steps"}
    assert payload["source_steps"] == source_steps
    assert messages[1]["role"] == "user"
    assert "逐字引用" in messages[1]["content"]
    assert "证据与 score 必须一致" in messages[1]["content"]
    assert "规定的 SDK 程序" in messages[1]["content"]
    assert "Recorded conversation" not in messages[1]["content"]


def test_external_evaluation_json_example_preserves_false_and_zero():
    from openviking.session.memory.memory_type_registry import MemoryTypeRegistry

    schema = MemoryTypeRegistry().get("trajectories")
    description = next(f.description for f in schema.fields if f.name == "evaluation_criteria")
    marker = (
        "JSON example (use the external criterion's exact ID, judgment and score when provided):"
    )
    example = json.loads(description.split(marker, 1)[1])
    assert example[0]["id"] == "criterion_id"
    assert example[0]["passed"] is False
    assert example[0]["score"] == 0.0
    assert isinstance(example[0]["evidence"], str)
    assert "evidence: |" not in description
    assert "Keep exactly one entry per external ID" in description


def test_external_checks_are_not_presented_as_executed_actions():
    from openviking.session.memory.memory_type_registry import MemoryTypeRegistry

    schema = MemoryTypeRegistry().get("trajectories")
    description = " ".join(
        next(f.description for f in schema.fields if f.name == "evaluation_criteria").split()
    )
    assert "Evaluation checks are not an execution trace" in description
    assert "Never paste raw evaluator JSON or whole feedback/evidence arrays" in description
    assert "action_checks[].action represents a reference/expected action" in description
    assert "communicate_checks[].info is required information" in description
    assert "Actual calls, arguments and utterances must come from source_steps" in description


def test_short_records_release_budget_for_complete_tool_arguments_and_results():
    from openviking.message import ToolPart

    args = {"record_id": "example", "details": "a" * 500}
    output = json.dumps({"result": "b" * 5_000})
    messages = [message("ok") for _ in range(200)] + [
        Message(
            id="tool",
            role="assistant",
            parts=[
                ToolPart(
                    tool_id="call",
                    tool_name="write_record",
                    tool_input=args,
                    tool_output=output,
                    tool_status="completed",
                )
            ],
        )
    ]
    source = trajectory_source_steps(messages)
    assert len(source) == len(messages)
    record = json.loads(source[-1]["content"])
    assert record["tool_input"] == args
    assert record["tool_output"] == output
    assert record["tool_status"] == "completed"
    assert sum(len(step["content"]) for step in source) <= SOURCE_TEXT_BUDGET


def test_shared_source_budget_keeps_all_record_identities_and_endpoints():
    messages = [message(f"start-{i} " + "x" * 4_000 + f" end-{i}") for i in range(100)]
    source = trajectory_source_steps(messages)
    assert len(source) == len(messages)
    assert sum(len(step["content"]) for step in source) <= SOURCE_TEXT_BUDGET
    for i, step in enumerate(source):
        assert step["type"] == "user"
        assert step["content"].startswith(f"start-{i} ")
        assert step["content"].endswith(f" end-{i}")
        assert len(step["content"]) <= SOURCE_ITEM_MAX_CHARS


def test_source_metadata_that_cannot_fit_is_not_silently_dropped():
    from openviking.message import ToolPart

    messages = [
        Message(
            id=str(i),
            role="assistant",
            parts=[
                ToolPart(
                    tool_id=str(i),
                    tool_name="long_name_" + "x" * 500,
                    tool_input={},
                    tool_output="",
                    tool_status="completed",
                )
            ],
        )
        for i in range(150)
    ]
    with pytest.raises(ValueError, match="source metadata exceeds"):
        trajectory_source_steps(messages)
