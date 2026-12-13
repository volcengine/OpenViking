from __future__ import annotations

import copy
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from openviking.service.experience_dag_decider import (
    _PENDING_EXECUTION_RULES,
    _SOURCE_VALUE_RULES,
    ExperienceDagDecider,
    _build_questions,
    _node_question,
    _relevance_question,
)
from openviking.session.memory.experience.compiler import compile_dag
from openviking.session.memory.experience.dag import Dag, DagInstance
from openviking_cli.utils.config.agent_evolution_config import DagDeciderConfig


def _single_check_dag(scope: str, condition: str) -> Dag:
    return Dag.model_validate_json(
        compile_dag(
            f'(set-info :applicability "{scope}")\n'
            "(declare-datatypes ((Kleene 0)) (((KTrue) (KFalse) (KUnknown))))\n"
            "(declare-const ready Kleene)\n"
            f'(set-info :check-ready "{condition}")\n'
            "(declare-const _ack Bool)\n"
            '(set-info :tell-note "Act")\n'
            "(assert (! (=> (= ready KTrue) _ack) :named note))"
        )
    )


@pytest.mark.asyncio
@pytest.mark.parametrize("select_limit", [None, 1])
@pytest.mark.parametrize("role", ["user", "assistant", "tool"])
async def test_pending_execution_rules_match_the_current_message_role(select_limit, role):
    instance = DagInstance(
        experience_uri="viking://user/default/memories/experiences/test.md",
        dag=_single_check_dag("Support", "Multiple calls are pending"),
    )
    evaluator = SimpleNamespace(evaluate=AsyncMock(return_value={}))
    state = [{"role": role, "content": "Current evidence"}]
    await ExperienceDagDecider(config=DagDeciderConfig(), evaluator=evaluator).decide(
        [instance], state=state, select_limit=select_limit
    )
    request = evaluator.evaluate.await_args.kwargs
    assert request["state"] == {"context": [], "history": [], "current": state[0]}
    instruction = request["questions"]["slot_0"]["instructions"]
    assert instruction.startswith(_node_question(next(iter(instance.dag.nodes.values()))))
    assert instruction.count(_SOURCE_VALUE_RULES["Check"]) == 1
    assert "evidence of absence, not missing information" in _SOURCE_VALUE_RULES["Check"]
    assert "Missing external facts remain unknown" in _SOURCE_VALUE_RULES["Check"]
    criteria = request["questions"]["slot_0"]["criteria"]
    for rule_role, rule in _PENDING_EXECUTION_RULES.items():
        assert instruction.count(rule) == int(role == rule_role)
        assert all(
            description.count(rule) == int(role == rule_role == "user")
            for description in criteria.values()
        )
        if select_limit:
            assert rule not in request["questions"]["experience_0_relevance"]["instructions"]
    assert criteria["true"].startswith("Multiple calls are pending")
    assert criteria["false"].startswith("It is not the case that: Multiple calls are pending")
    assert "does not assert execution or completion" in _PENDING_EXECUTION_RULES["user"]
    assert (
        "Do not invent mistakes in unchosen tool calls or arguments"
        in _PENDING_EXECUTION_RULES["user"]
    )
    assert "Do not invent mistakes" not in _PENDING_EXECUTION_RULES["assistant"]
    assert "function.name and function.arguments" in _PENDING_EXECUTION_RULES["assistant"]
    assert "text reply requires nonblank current.content" in _PENDING_EXECUTION_RULES["assistant"]


def test_workflow_scope_follows_the_predicate_as_background():
    instance = DagInstance(
        experience_uri="viking://user/default/memories/experiences/scope_test.md",
        dag=_single_check_dag("WORKFLOW_CONTEXT_ONLY", "The user has confirmed"),
    )
    questions, targets = _build_questions([instance])
    instruction = questions["slot_0"]["instructions"]
    assert "The user has confirmed" in instruction
    assert instance.experience_uri not in instruction
    assert instruction.index("The user has confirmed") < instruction.index("Workflow scope")
    assert instruction.endswith(
        "Workflow scope (context only, not evidence): WORKFLOW_CONTEXT_ONLY"
    )
    assert "WORKFLOW_CONTEXT_ONLY" in _relevance_question(instance)["instructions"]
    assert targets["slot_0"].experience_uri == instance.experience_uri


@pytest.mark.asyncio
@pytest.mark.parametrize("select_limit", [None, 1])
@pytest.mark.parametrize("count", [1, 2])
async def test_explicit_and_recalled_questions_keep_their_workflow_scope(select_limit, count):
    instances = [
        DagInstance(
            experience_uri=f"viking://user/default/memories/experiences/{scope}.md",
            dag=_single_check_dag(f"{scope} cancellation", "The user has confirmed"),
        )
        for scope in ("Flight", "Hotel")[:count]
    ]
    evaluator = SimpleNamespace(evaluate=AsyncMock(return_value={}))
    await ExperienceDagDecider(config=DagDeciderConfig(), evaluator=evaluator).decide(
        instances,
        state=[{"role": "user", "content": "Confirm cancelling the flight, not the hotel."}],
        select_limit=select_limit,
    )
    questions = evaluator.evaluate.await_args.kwargs["questions"]
    for index, instance in enumerate(instances):
        instruction = questions[f"slot_{index}"]["instructions"]
        assert (
            f"Workflow scope (context only, not evidence): {instance.dag.applicability}"
            in instruction
        )
        assert instance.experience_uri not in instruction
    if count == 2:
        assert questions["slot_0"]["instructions"] != questions["slot_1"]["instructions"]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "state,framed",
    [
        ([], False),
        ({"status": "pending"}, False),
        ([{"role": "account", "value": "premium"}], False),
        (["fact one", "fact two"], False),
        ([{"role": "user", "content": "Confirm the flight."}], True),
        (
            [
                {"role": "system", "content": "Policy"},
                {
                    "role": "assistant",
                    "tool_calls": [{"function": {"name": "lookup", "arguments": "{}"}}],
                },
                {"role": "tool", "name": "lookup", "content": "result"},
                {"role": "user", "content": "Change my request."},
            ],
            True,
        ),
    ],
)
async def test_conversation_view_preserves_every_message_without_mutation(state, framed):
    original = copy.deepcopy(state)
    instance = DagInstance(
        experience_uri="viking://user/default/memories/experiences/view.md",
        dag=_single_check_dag("Support", "Current request"),
    )
    evaluator = SimpleNamespace(evaluate=AsyncMock(return_value={}))
    await ExperienceDagDecider(config=DagDeciderConfig(), evaluator=evaluator).decide(
        [instance], state=state
    )
    view = evaluator.evaluate.await_args.kwargs["state"]
    if framed:
        assert set(view) == {"context", "history", "current"}
        assert view["context"] + view["history"] + [view["current"]] == original
    else:
        assert view == original
    assert state == original


def test_check_criteria_state_the_predicate_and_its_whole_negation():
    condition = "Plan is premium AND an invoice is unpaid"
    instance = DagInstance(
        experience_uri="viking://user/default/memories/experiences/criteria.md",
        dag=_single_check_dag("Billing", condition),
    )
    questions, _ = _build_questions([instance])
    assert questions["slot_0"]["criteria"] == {
        "true": condition,
        "false": f"It is not the case that: {condition}",
    }


@pytest.mark.asyncio
@pytest.mark.parametrize("prefix_roles", [[], ["system"], ["system", "developer"]])
async def test_only_leading_context_is_separated_and_later_messages_keep_their_order(prefix_roles):
    instance = DagInstance(
        experience_uri="viking://user/default/memories/experiences/context.md",
        dag=_single_check_dag("Support", "Current request"),
    )
    context = [
        {"role": role, "content": [{"type": "text", "text": "Context"}]} for role in prefix_roles
    ]
    history = [
        {"role": "user", "content": "First request"},
        {"role": "system", "content": "A later context update"},
        {"role": "tool", "name": "lookup", "content": "A result"},
    ]
    current = {"role": "assistant", "tool_calls": [{"function": {"name": "confirm"}}]}
    state = context + history + [current]
    original = copy.deepcopy(state)
    evaluator = SimpleNamespace(evaluate=AsyncMock(return_value={}))
    await ExperienceDagDecider(DagDeciderConfig(), evaluator).decide([instance], state=state)
    view = evaluator.evaluate.await_args.kwargs["state"]
    assert view == {"context": context, "history": history, "current": current}
    assert view["context"] + view["history"] + [view["current"]] == original
    assert state == original


@pytest.mark.asyncio
@pytest.mark.parametrize("select_limit", [None, 1])
@pytest.mark.parametrize("role", ["user", "assistant", "tool"])
async def test_pending_rules_apply_only_to_boolean_checks_in_mixed_source_batches(
    select_limit, role
):
    instance = DagInstance(
        experience_uri="viking://user/default/memories/experiences/mixed_sources.md",
        dag=Dag.model_validate_json(
            compile_dag(
                """(set-info :applicability "Support")
(declare-datatypes ((Kleene 0)) (((KTrue) (KFalse) (KUnknown))))
(declare-datatypes ((IntentOpt 0)) (((yes) (no) (IntentOptUnk))))
(set-info :choices-IntentOpt "{\\"yes\\": \\"Cancel\\", \\"no\\": \\"Modify\\"}")
(declare-datatypes ((StatusOpt 0)) (((st_yes) (st_no) (StatusOptUnk))))
(set-info :choices-StatusOpt "{\\"st_yes\\": \\"Active\\", \\"st_no\\": \\"Cancelled\\"}")
(declare-const pending Kleene)
(set-info :check-pending "Multiple calls are pending")
(declare-const confirmed Kleene)
(set-info :ask-confirmed "Do you confirm cancellation?")
(declare-const stock Kleene)
(set-info :call-stock "{\\"tool_name\\": \\"lookup_inventory\\", \\"param_suggest\\": \\"Use the requested item\\", \\"result_question\\": \\"Is the item in stock?\\"}")
(declare-const intent IntentOpt)
(set-info :check-intent "Which activity is pending?")
(declare-const choice IntentOpt)
(set-info :ask-choice "Which operation?")
(declare-const tool_choice StatusOpt)
(set-info :call-tool_choice "{\\"tool_name\\": \\"lookup_status\\", \\"param_suggest\\": \\"Use the current booking\\", \\"result_question\\": \\"Which status?\\"}")
(declare-const _ack Bool)
(set-info :tell-note "Act")
(assert (! (=> (or (= pending KTrue) (= confirmed KTrue) (= stock KTrue) (= intent yes) (= choice yes) (= tool_choice st_yes)) _ack) :named note))"""
            )
        ),
    )
    _, targets = _build_questions([instance])
    answers = {
        question_id: (
            {
                "type": "choice",
                "choice": "st_yes" if target.slot_name == "tool_choice" else "yes",
                "confidence": 0.9,
            }
            if target.question_type == "choice"
            else {"type": "noul", "noul": 0.1 if target.source_type == "AskUser" else 0.9}
        )
        for question_id, target in targets.items()
    }
    if select_limit:
        answers["experience_0_relevance"] = {"type": "score", "score": 4}
    evaluator = SimpleNamespace(evaluate=AsyncMock(return_value=answers))
    result = await ExperienceDagDecider(DagDeciderConfig(), evaluator).decide(
        [instance], state=[{"role": role, "content": "Current evidence"}], select_limit=select_limit
    )
    evaluator.evaluate.assert_awaited_once()
    questions = evaluator.evaluate.await_args.kwargs["questions"]
    for question_id, target in targets.items():
        question = questions[question_id]
        assert "source_type" not in question
        assert question["instructions"].count(_SOURCE_VALUE_RULES[target.source_type]) == 1
        eligible = target.source_type == "Check" and target.question_type == "noul"
        for rule_role, rule in _PENDING_EXECUTION_RULES.items():
            assert question["instructions"].count(rule) == int(eligible and role == rule_role)
            assert all(
                value.count(rule) == int(eligible and role == rule_role == "user")
                for value in question["criteria"].values()
            )
    if select_limit:
        relevance = questions["experience_0_relevance"]["instructions"]
        assert all(rule not in relevance for rule in _PENDING_EXECUTION_RULES.values())
    assert result == {
        instance.experience_uri: {
            "pending": True,
            "confirmed": False,
            "stock": True,
            "intent": "yes",
            "choice": "yes",
            "tool_choice": "st_yes",
        }
    }
