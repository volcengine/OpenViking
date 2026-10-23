from __future__ import annotations

from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from openviking.service.experience_dag_decider import (
    _COMPOUND_CONDITION_RULE,
    ExperienceDagDecider,
)
from openviking.session.memory.experience.compiler import compile_dag
from openviking.session.memory.experience.dag import Dag, DagInstance
from openviking_cli.utils.config.agent_evolution_config import DagDeciderConfig


@pytest.mark.asyncio
async def test_boolean_questions_receive_compound_logic_without_changing_relevance():
    instance = DagInstance(
        experience_uri="viking://user/default/memories/experiences/test.md",
        dag=Dag.model_validate_json(
            compile_dag('dag = workflow("Billing")\nready = check("Plan is basic AND paid")')
        ),
    )
    evaluator = SimpleNamespace(evaluate=AsyncMock(return_value={}))
    await ExperienceDagDecider(config=DagDeciderConfig(), evaluator=evaluator).decide(
        [instance],
        state=[{"role": "user", "content": "Plan is premium; invoice paid."}],
        select_limit=1,
    )
    questions = evaluator.evaluate.await_args.kwargs["questions"]
    assert questions["slot_0"]["instructions"].startswith(_COMPOUND_CONDITION_RULE)
    assert _COMPOUND_CONDITION_RULE not in questions["experience_0_relevance"]["instructions"]
    assert "even if other clauses are true or unknown" in _COMPOUND_CONDITION_RULE
    assert "For OR, all alternatives must be false" in _COMPOUND_CONDITION_RULE
