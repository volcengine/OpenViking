import asyncio
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from openviking.config.vlm import AccountVLMProvider
from openviking.message import Message
from openviking.models.model_error import ModelError, ModelErrorKind
from openviking.server.identity import RequestContext, Role
from openviking.service.compile.memory import MemoryCompileRunner
from openviking.service.task.store_file import FileTaskWorkStore
from openviking.service.task.tracker import TaskStatus, TaskTracker
from openviking.session.memory.extract_loop import ExtractLoop
from openviking.session.memory.patch_merge_context_provider import PatchMergeContextProvider
from openviking.session.train.components.gradient_estimator import (
    ExperienceGradientContext,
    ExperienceGradientEstimator,
)
from openviking.session.train.components.policy_optimizer import (
    PatchMergePolicyOptimizer,
    PatchMergePolicyOptimizerContext,
)
from openviking.session.train.components.trajectory_analyzer import TrajectoryRolloutAnalyzer
from openviking.session.train.domain import ExperienceSet, Trajectory
from openviking.utils import model_aimd
from openviking_cli.session.user_id import UserIdentifier
from openviking_cli.utils.config.vlm_config import VLMConfig
from tests.test_task_tracker import _FakeAgfs


@pytest.fixture
def ctx():
    return RequestContext(user=UserIdentifier("account", "user"), role=Role.USER)


@pytest.fixture
async def model_provider(monkeypatch):
    observations = []

    async def complete(self, prompt, **kwargs):
        observations.append((prompt, model_aimd.model_request_audit.get()))
        assert not model_aimd.raise_semantic_model_errors.get()
        if len(observations) == 1:
            raise ModelError(ModelErrorKind.RATE_LIMIT_ERROR, "429")
        return "ok"

    monkeypatch.setattr(VLMConfig, "get_completion_async", complete)
    monkeypatch.setattr(model_aimd, "MODEL_RATE_LIMIT_COOLDOWN_SECONDS", 0)
    monkeypatch.setattr(model_aimd, "MODEL_RATE_LIMIT_PROBE_SECONDS", 0)
    config = VLMConfig(provider="openai", model="model", api_key="test", max_concurrent=2)
    provider = AccountVLMProvider(SimpleNamespace(add_update_consumer=lambda **kwargs: None))
    provider._view = AsyncMock(
        return_value=SimpleNamespace(
            account=SimpleNamespace(vlm=None), cluster=SimpleNamespace(vlm=config)
        )
    )
    try:
        yield provider, observations
    finally:
        await provider.close()


def _assert_admitted_retry(observations):
    audits = [audit for _, audit in observations]
    assert all(audits)
    assert [audit["attempt"] for audit in audits] == [1, 2]
    assert audits[0]["job"] == audits[1]["job"]


@pytest.mark.parametrize("outcome", ["success", "error", "cancel"])
async def test_compile_admission_and_cleanup(monkeypatch, model_provider, ctx, outcome):
    provider, observations = model_provider
    model = await provider.get_vlm(ctx.account_id)
    tracker = TaskTracker(FileTaskWorkStore(_FakeAgfs()))
    task = await tracker.create("compile", account_id=ctx.account_id, user_id=ctx.user.user_id)
    monkeypatch.setattr("openviking.service.compile.memory.get_task_tracker", lambda: tracker)
    runner = MemoryCompileRunner(SimpleNamespace())
    runner._snapshot = AsyncMock()

    async def consolidate(**kwargs):
        await model.get_completion_async(prompt="compile")
        if outcome == "error":
            raise ValueError("compile failed")
        if outcome == "cancel":
            raise asyncio.CancelledError()
        return {"errors": [], "adds": [], "updates": [], "deletes": []}

    runner._consolidate = consolidate
    await runner._run(
        task_id=task.task_id,
        target="viking://user/user/memories",
        memory_type=None,
        peer_id=None,
        instruction=None,
        ctx=ctx,
    )
    _assert_admitted_retry(observations)
    assert not model_aimd.offline_model_calls.get()
    if outcome != "cancel":
        current = await tracker.get(
            task.task_id, account_id=ctx.account_id, user_id=ctx.user.user_id
        )
        assert current.status is (TaskStatus.FAILED if outcome == "error" else TaskStatus.COMPLETED)
    await model.get_completion_async(prompt="online")
    assert observations[-1] == ("online", None)


async def _training_call(stage, provider, ctx):
    fs = SimpleNamespace()
    if stage == "gradient":
        return await ExperienceGradientEstimator(
            viking_fs=fs, vlm_resolver=provider
        )._run_extract_loop(
            Trajectory(
                name="task",
                uri="viking://user/user/memories/trajectories/task.md",
                content="trajectory",
                outcome="success",
                retrieval_anchor="final",
            ),
            ExperienceGradientContext(request_context=ctx),
        )
    if stage == "trajectory":
        return await TrajectoryRolloutAnalyzer(
            viking_fs=fs, vlm_resolver=provider
        ).extract_trajectory_memories(
            messages=[Message(id="message", role="user", parts=[])],
            ctx=ctx,
            strict_extract_errors=True,
        )
    return await PatchMergePolicyOptimizer(
        viking_fs=fs, vlm_resolver=provider
    )._run_merge_extract_loop(
        gradients=[],
        policy_set=ExperienceSet(root_uri="viking://user/user/memories/experiences", policies=[]),
        context=PatchMergePolicyOptimizerContext(request_context=ctx),
    )


@pytest.mark.parametrize("stage", ["gradient", "trajectory", "policy"])
@pytest.mark.parametrize("inherited", [False, True])
@pytest.mark.parametrize("outcome", ["success", "error", "cancel"])
async def test_training_admission_and_cleanup(
    monkeypatch, model_provider, ctx, stage, inherited, outcome
):
    provider, observations = model_provider

    async def prefetch(self):
        assert model_aimd.offline_model_calls.get()
        return []

    async def extract(self):
        await self.vlm.get_completion_async(prompt=stage)
        if outcome == "error":
            raise ValueError("extract failed")
        if outcome == "cancel":
            raise asyncio.CancelledError()
        return None, []

    monkeypatch.setattr(PatchMergeContextProvider, "prefetch", prefetch)
    monkeypatch.setattr(ExtractLoop, "run", extract)
    monkeypatch.setattr(
        "openviking.config.generation.get_output_language_override", AsyncMock(return_value="en")
    )
    with model_aimd.model_admission_scope(inherited):
        if outcome == "success":
            await _training_call(stage, provider, ctx)
        else:
            expected_error = ValueError if outcome == "error" else asyncio.CancelledError
            with pytest.raises(expected_error):
                await _training_call(stage, provider, ctx)
        assert model_aimd.offline_model_calls.get() is inherited
    _assert_admitted_retry(observations)
