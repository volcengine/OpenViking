from __future__ import annotations

from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from openviking.service.experience_dag_decider import (
    _CURRENT_DECISION_RULE,
    ExperienceDagDecider,
)
from openviking.session.memory.experience.compiler import compile_dag
from openviking.session.memory.experience.dag import Dag, DagInstance
from openviking_cli.utils.config.agent_evolution_config import DagDeciderConfig


@pytest.mark.asyncio
@pytest.mark.parametrize("select_limit", [None, 1])
async def test_temporal_scope_reaches_value_questions_without_rewriting_state(select_limit):
    instance = DagInstance(
        experience_uri="viking://user/default/memories/experiences/test.md",
        dag=Dag.model_validate_json(
            compile_dag('dag = workflow("Support")\nready = check("The agent is retrying")')
        ),
    )
    evaluator = SimpleNamespace(evaluate=AsyncMock(return_value={}))
    state = [{"role": "user", "content": "Use the latest request."}]
    await ExperienceDagDecider(config=DagDeciderConfig(), evaluator=evaluator).decide(
        [instance], state=state, select_limit=select_limit
    )
    request = evaluator.evaluate.await_args.kwargs
    assert request["state"] == state
    assert request["questions"]["slot_0"]["instructions"].count(_CURRENT_DECISION_RULE) == 1
    if select_limit:
        assert (
            _CURRENT_DECISION_RULE
            not in request["questions"]["experience_0_relevance"]["instructions"]
        )
