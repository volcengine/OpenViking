from __future__ import annotations

from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from openviking.service.experience_dag_decider import (
    _PENDING_EXECUTION_RULE,
    ExperienceDagDecider,
    _build_questions,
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
    assert request["state"] is state
    assert request["questions"]["slot_0"]["instructions"].count(_PENDING_EXECUTION_RULE) == 1
    assert (
        _PENDING_EXECUTION_RULE
        not in request["questions"]["experience_0_relevance"]["instructions"]
    )
    assert "function.name and function.arguments" in _PENDING_EXECUTION_RULE
    assert "User-intent questions still refer to the user's request" in _PENDING_EXECUTION_RULE


def test_workflow_context_is_not_repeated_as_node_truth_evidence():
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
    assert "The user has confirmed" in instruction
    assert instance.experience_uri not in instruction
    assert "WORKFLOW_CONTEXT_ONLY" not in instruction
    assert "WORKFLOW_CONTEXT_ONLY" in _relevance_question(instance)["instructions"]
    assert targets["slot_0"].experience_uri == instance.experience_uri
