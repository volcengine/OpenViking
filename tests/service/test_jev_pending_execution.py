from __future__ import annotations

from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from openviking.service.experience_dag_decider import (
    _PENDING_EXECUTION_RULE,
    ExperienceDagDecider,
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
