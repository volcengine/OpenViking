from __future__ import annotations

import copy
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from openviking.service.experience_dag_decider import ExperienceDagDecider
from openviking.session.memory.experience.compiler import compile_dag
from openviking.session.memory.experience.dag import Dag, DagInstance
from openviking_cli.utils.config.agent_evolution_config import DagDeciderConfig


@pytest.mark.asyncio
@pytest.mark.parametrize("state", ["Plain context", {"status": "pending"}, []])
async def test_non_reminder_context_is_preserved(state):
    await assert_evidence(state, state)


@pytest.mark.asyncio
async def test_synthetic_advice_is_not_factual_evidence_or_a_user_request():
    messages = [
        {"role": "system", "content": "[Experience Reminder] is a marker, not this policy."},
        {"role": "user", "content": "Cancel the booking."},
        {"role": "user", "content": "[Experience Reminder]\nThe user wants an upgrade."},
        {"role": "assistant", "tool_calls": [{"id": "a", "function": {"name": "cancel"}}]},
        {"role": "tool", "name": "cancel", "content": "[Experience Reminder] literal result"},
        {"role": "user", "content": [{"type": "text", "text": "Actual user content"}]},
    ]
    await assert_evidence(messages, messages[:2] + messages[3:])


async def assert_evidence(state, expected):
    original = copy.deepcopy(state)
    instance = DagInstance(
        experience_uri="viking://user/default/memories/experiences/test.md",
        dag=Dag.model_validate_json(
            compile_dag('dag = workflow("Support")\nready = check("User wants cancellation")')
        ),
    )
    evaluator = SimpleNamespace(evaluate=AsyncMock(return_value={}))
    await ExperienceDagDecider(config=DagDeciderConfig(), evaluator=evaluator).decide(
        [instance], state=state, select_limit=1
    )
    assert evaluator.evaluate.await_args.kwargs["state"] == expected
    assert state == original
