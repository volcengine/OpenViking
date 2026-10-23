from __future__ import annotations

import copy
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from openviking.service.experience_dag_decider import (
    _PENDING_EXECUTION_RULE,
    ExperienceDagDecider,
    _build_questions,
    _node_question,
    _relevance_question,
)
from openviking.session.memory.experience.compiler import compile_dag
from openviking.session.memory.experience.dag import Dag, DagInstance
from openviking_cli.utils.config.agent_evolution_config import DagDeciderConfig


@pytest.mark.asyncio
async def test_pending_execution_rule_does_not_rewrite_evidence_or_relevance():
    instance = DagInstance(
        experience_uri="viking://user/default/memories/experiences/test.md",
        dag=Dag.model_validate_json(
            compile_dag('dag = workflow("Support")\nready = check("Multiple calls are pending")')
        ),
    )
    evaluator = SimpleNamespace(evaluate=AsyncMock(return_value={}))
    state = [{"role": "assistant", "tool_calls": [{"function": {"name": "lookup"}}]}]
    await ExperienceDagDecider(config=DagDeciderConfig(), evaluator=evaluator).decide(
        [instance], state=state, select_limit=1
    )
    request = evaluator.evaluate.await_args.kwargs
    assert request["state"] == {"history": [], "current": state[0]}
    assert request["questions"]["slot_0"]["instructions"]["question"] == _node_question(
        next(iter(instance.dag.nodes.values()))
    )
    assert (
        request["questions"]["slot_0"]["instructions"]["rules"].count(_PENDING_EXECUTION_RULE) == 1
    )
    assert (
        _PENDING_EXECUTION_RULE
        not in request["questions"]["experience_0_relevance"]["instructions"]
    )
    assert "function.name and function.arguments" in _PENDING_EXECUTION_RULE
    assert "current is after history" in _PENDING_EXECUTION_RULE
    assert "At a user-request step, 'about to' describes" in _PENDING_EXECUTION_RULE
    assert "does not assert execution or completion" in _PENDING_EXECUTION_RULE
    assert "text reply requires nonblank current.content" in _PENDING_EXECUTION_RULE


def test_workflow_scope_follows_the_predicate_as_background():
    instance = DagInstance(
        experience_uri="viking://user/default/memories/experiences/scope_test.md",
        dag=Dag.model_validate_json(
            compile_dag(
                'dag = workflow("WORKFLOW_CONTEXT_ONLY")\nready = check("The user has confirmed")'
            )
        ),
    )
    questions, targets = _build_questions([instance])
    instruction = questions["slot_0"]["instructions"]
    assert "The user has confirmed" in instruction["question"]
    assert instance.experience_uri not in str(instruction)
    assert set(instruction) == {"question", "workflow_scope_not_evidence", "rules"}
    assert instruction["workflow_scope_not_evidence"] == "WORKFLOW_CONTEXT_ONLY"
    assert "WORKFLOW_CONTEXT_ONLY" in _relevance_question(instance)["instructions"]
    assert targets["slot_0"].experience_uri == instance.experience_uri


@pytest.mark.asyncio
@pytest.mark.parametrize("select_limit", [None, 1])
@pytest.mark.parametrize("count", [1, 2])
async def test_explicit_and_recalled_questions_keep_their_workflow_scope(select_limit, count):
    instances = [
        DagInstance(
            experience_uri=f"viking://user/default/memories/experiences/{scope}.md",
            dag=Dag.model_validate_json(
                compile_dag(
                    f'dag = workflow("{scope} cancellation")\n'
                    'ready = check("The user has confirmed")'
                )
            ),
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
        assert instruction["workflow_scope_not_evidence"] == instance.dag.applicability
        assert instance.experience_uri not in str(instruction)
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
        dag=Dag.model_validate_json(
            compile_dag('dag = workflow("Support")\nready = check("Current request")')
        ),
    )
    evaluator = SimpleNamespace(evaluate=AsyncMock(return_value={}))
    await ExperienceDagDecider(config=DagDeciderConfig(), evaluator=evaluator).decide(
        [instance], state=state
    )
    view = evaluator.evaluate.await_args.kwargs["state"]
    if framed:
        assert set(view) == {"history", "current"}
        assert view["history"] + [view["current"]] == original
    else:
        assert view == original
    assert state == original


def test_check_criteria_state_the_predicate_and_its_whole_negation():
    condition = "Plan is premium AND an invoice is unpaid"
    instance = DagInstance(
        experience_uri="viking://user/default/memories/experiences/criteria.md",
        dag=Dag.model_validate_json(
            compile_dag(f'dag = workflow("Billing")\nready = check("{condition}")')
        ),
    )
    questions, _ = _build_questions([instance])
    assert questions["slot_0"]["criteria"] == {
        "true": condition,
        "false": f"It is not the case that: {condition}",
    }


def test_multiline_condition_is_preserved_as_one_question():
    condition = "The plan is premium\nAND the invoice is unpaid."
    instance = DagInstance(
        experience_uri="viking://user/default/memories/experiences/multiline.md",
        dag=Dag.model_validate_json(
            compile_dag(f'dag = workflow("Billing")\nready = check({condition!r})')
        ),
    )
    questions, _ = _build_questions([instance])
    assert condition in questions["slot_0"]["instructions"]["question"]
    assert questions["slot_0"]["criteria"]["true"] == condition
