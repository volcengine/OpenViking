import asyncio
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from openviking.config.vlm import AccountVLMProvider
from openviking.server.identity import RequestContext, Role
from openviking.service.compile.memory import MemoryCompileRunner
from openviking.service.task.store_file import FileTaskWorkStore
from openviking.service.task.tracker import TaskStatus, TaskTracker
from openviking.session.memory.agent_trajectory_context_provider import (
    AgentTrajectoryContextProvider,
)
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
from openviking.storage.queuefs.session_commit_msg import SessionCommitMsg
from openviking.storage.queuefs.session_commit_processor import SessionCommitProcessor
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
        observations.append(
            (
                prompt,
                model_aimd.model_request_audit.get() is not None,
                model_aimd.raise_semantic_model_errors.get(),
            )
        )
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


async def _compile_runner(monkeypatch, ctx, consolidate):
    tracker = TaskTracker(FileTaskWorkStore(_FakeAgfs()))
    task = await tracker.create("compile", account_id=ctx.account_id, user_id=ctx.user.user_id)
    monkeypatch.setattr("openviking.service.compile.memory.get_task_tracker", lambda: tracker)
    runner = MemoryCompileRunner(SimpleNamespace())
    runner._snapshot = AsyncMock()
    runner._consolidate = consolidate

    async def run():
        await runner._run(
            task_id=task.task_id,
            target="viking://user/user/memories",
            memory_type=None,
            peer_id=None,
            instruction=None,
            ctx=ctx,
        )
        return await tracker.get(task.task_id, account_id=ctx.account_id, user_id=ctx.user.user_id)

    return run


@pytest.mark.parametrize("inherited", [False, True])
@pytest.mark.parametrize("outcome", ["success", "error", "cancel"])
async def test_compile_uses_model_queue_and_restores_scope(
    monkeypatch, model_provider, ctx, inherited, outcome
):
    provider, observations = model_provider
    model = await provider.get_vlm(ctx.account_id)

    async def consolidate(**kwargs):
        await model.get_completion_async(prompt="compile")
        if outcome == "error":
            raise ValueError("compile failed")
        if outcome == "cancel":
            raise asyncio.CancelledError()
        return {"errors": [], "adds": [], "updates": [], "deletes": []}

    run = await _compile_runner(monkeypatch, ctx, consolidate)
    with model_aimd.model_admission_scope(inherited):
        task = await run()
        assert model_aimd.offline_model_calls.get() is inherited
    assert observations == [("compile", True, False)]
    if outcome != "cancel":
        expected = TaskStatus.FAILED if outcome == "error" else TaskStatus.COMPLETED
        assert task.status is expected


async def _training_call(stage, provider, ctx):
    model = await provider.get_vlm(ctx.account_id)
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
        context_provider = AgentTrajectoryContextProvider(messages=[], vlm_config=model)
        return await TrajectoryRolloutAnalyzer(
            viking_fs=fs, vlm_resolver=provider
        )._run_trajectory_extract_phase(
            provider=context_provider, messages=[], ctx=ctx, strict_extract_errors=True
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
async def test_training_model_stages_use_queue_and_restore_scope(
    monkeypatch, model_provider, ctx, stage, inherited, outcome
):
    provider, observations = model_provider
    prefetch_scopes = []

    async def prefetch(self):
        prefetch_scopes.append(model_aimd.offline_model_calls.get())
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
    assert observations == [(stage, True, False)]
    if stage == "policy":
        assert prefetch_scopes == [True]


async def test_session_and_compile_share_admission_but_online_calls_do_not(
    monkeypatch, model_provider, ctx
):
    provider, _ = model_provider
    release = asyncio.Event()
    full = asyncio.Event()
    submitted = asyncio.Event()
    starts = []
    submissions = 0
    original_call = model_aimd.OfflineModelQueue.call

    async def count_submission(self, invoke, *args, **kwargs):
        nonlocal submissions
        submissions += 1
        if submissions == 3:
            submitted.set()
        return await original_call(self, invoke, *args, **kwargs)

    async def complete(self, prompt, **kwargs):
        starts.append((prompt, model_aimd.model_request_audit.get() is not None))
        if len(starts) == 2:
            full.set()
        await release.wait()
        return "ok"

    monkeypatch.setattr(model_aimd.OfflineModelQueue, "call", count_submission)
    monkeypatch.setattr(VLMConfig, "get_completion_async", complete)
    session_model = await provider.get_vlm(ctx.account_id)
    compile_model = await provider.get_vlm("other-account")

    async def resume(message):
        await session_model.get_completion_async(prompt="session")
        return True

    processor = SessionCommitProcessor(
        SimpleNamespace(
            session=lambda *args, **kwargs: SimpleNamespace(
                exists=AsyncMock(return_value=True), resume_queued_commit=resume
            )
        )
    )
    message = SessionCommitMsg(
        task_id="session-task",
        session_id="session",
        session_uri="viking://user/user/sessions/session",
        archive_uri="viking://user/user/sessions/session/history/archive_001",
        user=ctx.user.to_dict(),
    )

    async def consolidate(**kwargs):
        await compile_model.get_completion_async(prompt="compile")
        return {"errors": [], "adds": [], "updates": [], "deletes": []}

    compile_run = await _compile_runner(monkeypatch, ctx, consolidate)
    jobs = [asyncio.create_task(processor._process(message, ctx)) for _ in range(2)]
    jobs.append(asyncio.create_task(compile_run()))
    try:
        await asyncio.wait_for(asyncio.gather(full.wait(), submitted.wait()), timeout=2)
        assert len(provider._offline_queues) == 1
        queue, _ = next(iter(provider._offline_queues.values()))
        assert queue.active == 2
        assert len(starts) == 2
    finally:
        release.set()
        results = await asyncio.gather(*jobs)
    assert all(admitted for _, admitted in starts)
    assert results[-1].status is TaskStatus.COMPLETED
    assert queue.active == 0
    await session_model.get_completion_async(prompt="online")
    assert starts[-1] == ("online", False)


async def test_compile_requeues_rate_limit_in_shared_model_queue(monkeypatch, model_provider, ctx):
    from openviking.models.model_error import ModelError, ModelErrorKind

    provider, _ = model_provider
    attempts = []

    async def complete(self, prompt, **kwargs):
        attempts.append(model_aimd.model_request_audit.get())
        if len(attempts) == 1:
            raise ModelError(ModelErrorKind.RATE_LIMIT_ERROR, "429")
        return "ok"

    monkeypatch.setattr(VLMConfig, "get_completion_async", complete)
    model = await provider.get_vlm(ctx.account_id)

    async def consolidate(**kwargs):
        await model.get_completion_async(prompt="compile")
        return {"errors": [], "adds": [], "updates": [], "deletes": []}

    run = await _compile_runner(monkeypatch, ctx, consolidate)
    assert (await run()).status is TaskStatus.COMPLETED
    assert [attempt["attempt"] for attempt in attempts] == [1, 2]
    assert attempts[0]["job"] == attempts[1]["job"]


async def test_compile_cancel_cleans_up_running_model_call(monkeypatch, model_provider, ctx):
    provider, _ = model_provider
    started = asyncio.Event()
    finished = asyncio.Event()

    async def complete(self, prompt, **kwargs):
        started.set()
        try:
            await asyncio.Future()
        finally:
            finished.set()

    monkeypatch.setattr(VLMConfig, "get_completion_async", complete)
    model = await provider.get_vlm(ctx.account_id)

    async def consolidate(**kwargs):
        await model.get_completion_async(prompt="compile")

    run = await _compile_runner(monkeypatch, ctx, consolidate)
    worker = asyncio.create_task(run())
    try:
        await asyncio.wait_for(started.wait(), timeout=2)
    finally:
        worker.cancel()
        await worker
    assert finished.is_set()
    queue, _ = next(iter(provider._offline_queues.values()))
    assert queue.active == queue._inflight == 0
    assert not queue._jobs
