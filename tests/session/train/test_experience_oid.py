from __future__ import annotations

from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from test_case_experience_pipeline import setup_observation as setup_observation
from test_external_case_learning import cases as cases
from test_external_case_learning import learn
from test_gradient_estimator_component import ROOT, analysis

from openviking.session.memory.dataclass import MemoryFile
from openviking.session.memory.experience.experience_context import AgentExperienceContextProvider
from openviking.session.memory.experience.version import experience_oid, trajectory_exp_oid
from openviking.session.memory.utils.memory_file_utils import MemoryFileUtils
from openviking.session.train import ExperienceGradientEstimator
from openviking.session.train.components.policy_optimizer import PatchMergePolicyOptimizer
from openviking.session.train.components.policy_trainer import (
    _BufferedRolloutTraining,
    _chunks_buffered_items_by_gradient_count,
)
from openviking.session.train.components.session_analyzer import experience_execution_from_runtime
from openviking.session.train.components.trajectory_observation import ObservationGradient
from openviking.session.train.components.trajectory_optimizer import TrajectoryExperienceOptimizer
from openviking.session.train.domain import PolicyPlanItem, PolicyUpdatePlan
from openviking.session.train.gradients import PatchSemanticGradient

A, B = "a" * 40, "b" * 40
URI = f"{ROOT}/case_a.md"
BASE = (
    '(set-info :applicability "case")\n'
    "(declare-const _ack Bool)\n"
    '(set-info :tell-step "Original advice")\n'
    "(assert (! _ack :named step))"
)


def memory(content=BASE, version=1):
    return MemoryFile(
        uri=URI,
        content=content,
        memory_type="experiences",
        extra_fields={"experience_name": "case_a", "case_name": "case_a", "version": version},
    )


def execution(oid=A):
    return {
        "case_a": {"exp_oid": oid, "current_nodes": [], "executed_nodes": [], "slot_values": {}}
    }


@pytest.mark.parametrize("oid", ["main", "a" * 39, "A" * 40])
def test_used_experience_requires_immutable_oid(oid):
    with pytest.raises(ValueError, match="exp_oid"):
        experience_oid(execution(oid), "case_a")
    assert experience_oid({}, "case_a") is None


def test_runtime_does_not_silently_overwrite_mixed_version_evidence():
    with pytest.raises(ValueError, match="changed"):
        experience_execution_from_runtime(
            {"events": [{"experience_uri": URI, "exp_oid": oid} for oid in [A, B]]}
        )


@pytest.mark.asyncio
async def test_prefetch_reads_snapshot_not_current_content(setup_observation):
    fs, ctx, _, _, _, _ = setup_observation
    fs.files[URI] = MemoryFileUtils.write(memory(BASE.replace("Original", "Newer"), 2))
    fs.show = AsyncMock(return_value=MemoryFileUtils.write(memory()).encode("utf-8"))
    fs.read_file = AsyncMock(side_effect=AssertionError("must not read the live Experience"))
    run = analysis()
    run.trajectories[0].metadata["experience_execution"] = execution()
    provider = AgentExperienceContextProvider(
        messages=[],
        case=run.rollout.case,
        target_uri=URI,
        source_session_uri="session",
        trajectories=run.trajectories,
        exp_oid=A,
    )
    provider._ctx, provider._viking_fs = ctx, fs
    messages = provider.format_prefetch_messages(await provider.prefetch())
    assert "Original advice" in messages[1]["content"]
    assert "Newer advice" not in messages[1]["content"]
    assert provider.read_file_contents[URI].extra_fields["version"] == 1
    fs.show.assert_awaited_once_with(A, path=URI, ctx=ctx)
    fs.read_file.assert_not_awaited()


@pytest.mark.asyncio
async def test_missing_snapshot_is_not_a_create_or_live_read(setup_observation):
    fs, ctx, _, _, _, _ = setup_observation
    fs.show = AsyncMock(side_effect=FileNotFoundError("missing snapshot"))
    fs.read_file = AsyncMock(side_effect=AssertionError("must not read latest"))
    run = analysis()
    provider = AgentExperienceContextProvider(
        messages=[],
        case=run.rollout.case,
        target_uri=URI,
        source_session_uri="session",
        trajectories=run.trajectories,
        exp_oid=A,
    )
    provider._ctx, provider._viking_fs = ctx, fs
    with pytest.raises(ValueError, match="Cannot read Experience baseline"):
        await provider.prefetch()
    fs.read_file.assert_not_awaited()


@pytest.mark.asyncio
async def test_explicit_empty_provider_baseline_is_not_replaced_by_current(setup_observation):
    fs, ctx, _, _, _, _ = setup_observation
    fs.files[URI] = MemoryFileUtils.write(memory())
    fs.show = AsyncMock(side_effect=AssertionError("no snapshot to read"))
    fs.read_file = AsyncMock(side_effect=AssertionError("must not infer historical baseline"))
    run = analysis()
    provider = AgentExperienceContextProvider(
        messages=[],
        case=run.rollout.case,
        target_uri=URI,
        source_session_uri="session",
        trajectories=run.trajectories,
        exp_oid=None,
    )
    provider._ctx, provider._viking_fs = ctx, fs
    messages = provider.format_prefetch_messages(await provider.prefetch())
    assert "empty Experience baseline" in messages[1]["content"]
    assert URI not in provider.read_file_contents
    fs.show.assert_not_awaited()
    fs.read_file.assert_not_awaited()


@pytest.mark.asyncio
@pytest.mark.parametrize("cases", [(1, 6)], indirect=True)
async def test_inbox_groups_oid_before_count_limit(cases, monkeypatch):
    oids = [A, B, A, None, B, A]
    for record, oid in zip(cases.records, oids, strict=True):
        record.extra_fields["experience_execution"] = (
            {"case_0": {"exp_oid": oid}} if oid is not None else {}
        )
        cases.fs.files[record.uri] = MemoryFileUtils.write(record)
    batches = []

    async def extract(estimator, provider, context):
        batches.append((provider.exp_oid, set(provider.current_trajectory_uris)))
        assert {trajectory_exp_oid(t.metadata) for t in provider.trajectories} == {provider.exp_oid}
        return None

    monkeypatch.setattr(ExperienceGradientEstimator, "_run_extract_loop", extract)
    result = await learn(cases)
    assert result["case_count"] == 1
    assert result["trajectory_count"] == 6
    assert batches == [
        (A, {cases.records[i].uri for i in [0, 2]}),
        (A, {cases.records[5].uri}),
        (B, {cases.records[i].uri for i in [1, 4]}),
        (None, {cases.records[3].uri}),
    ]


def test_streaming_trainer_also_groups_case_and_oid_before_splitting():
    signals = []
    for case, oid in [("case_a", A), ("case_a", B), ("case_b", A), ("case_a", A)]:
        record = MemoryFile(
            extra_fields={"case_name": case, "experience_execution": {case: {"exp_oid": oid}}}
        )
        signals.append(ObservationGradient(SimpleNamespace(), case, f"{ROOT}/{case}.md", record))
    chunks = _chunks_buffered_items_by_gradient_count([_BufferedRolloutTraining(signals)], 2)
    assert [x.gradients for x in chunks] == [[signals[0], signals[3]], [signals[1]], [signals[2]]]


@pytest.mark.asyncio
async def test_historical_proposal_is_merged_not_relabelled_as_current(
    setup_observation, monkeypatch
):
    fs, ctx, _, _, context, policies = setup_observation
    run = analysis()
    run.trajectories[0].metadata["experience_execution"] = execution()
    baseline = memory()
    candidate = memory(BASE.replace("Original", "Corrected"))
    concurrent_tail = '\n(set-info :tell-other "Concurrent change")\n(assert (! _ack :named other))'
    current = memory(BASE + concurrent_tail, 2)
    fs.files[URI] = MemoryFileUtils.write(current)
    policies = await policies.reload()
    proposal = PatchSemanticGradient(
        before_file=baseline,
        after_file=candidate,
        base_version=1,
        rationale="Correct historical advice",
        links=[],
        confidence=1.0,
        metadata={"exp_oid": A, "experience_proposal_gate": {"passed": True, "gates": []}},
    )
    estimator = SimpleNamespace(
        estimate=AsyncMock(return_value=[proposal]), vlm=None, vlm_resolver=None
    )
    merged_item = PolicyPlanItem(
        kind="upsert",
        memory_type="experiences",
        target_uri=URI,
        target_name="case_a",
        before_content=current.content,
        after_content=candidate.content + concurrent_tail,
        base_version=2,
    )
    merge = AsyncMock(return_value=PolicyUpdatePlan(items=[merged_item]))
    monkeypatch.setattr(PatchMergePolicyOptimizer, "plan", merge)
    signal = ObservationGradient(run, "case_a", URI, MemoryFile())
    plan = await TrajectoryExperienceOptimizer(fs, estimator).plan(
        [signal], policies, SimpleNamespace(request_context=ctx)
    )
    merge.assert_awaited_once()
    assert merge.await_args.args[0][0].before_file.content == BASE
    assert plan.items == [merged_item]
    assert plan.metadata["comparisons"][0]["exp_oid"] == A
    assert plan.items[0].base_version == 2


@pytest.mark.asyncio
async def test_mixed_oid_batch_is_rejected_before_estimation(setup_observation):
    fs, ctx, _, _, _, policies = setup_observation
    run = analysis()
    other = analysis(session="different")
    run.trajectories[0].metadata["experience_execution"] = execution(A)
    other.trajectories[0].metadata["experience_execution"] = execution(B)
    estimator = SimpleNamespace(estimate=AsyncMock())
    with pytest.raises(ValueError, match="mixes exp_oid"):
        await TrajectoryExperienceOptimizer(fs, estimator).plan(
            [ObservationGradient(x, "case_a", URI, MemoryFile()) for x in [run, other]],
            policies,
            SimpleNamespace(request_context=ctx),
        )
    estimator.estimate.assert_not_awaited()


@pytest.mark.asyncio
async def test_history_comparison_does_not_mix_experience_oids(setup_observation):
    from test_success_trajectory_references import ann_result, make_run

    from openviking.session.train.components.trajectory_observation import (
        find_successful_trajectory,
    )

    fs, ctx, *_ = setup_observation
    other, _ = await make_run(setup_observation, passed=True, session="other-version")
    same, _ = await make_run(setup_observation, passed=True, session="same-version")
    for run, oid in [(other, B), (same, A)]:
        trajectory = run.trajectories[0]
        stored = MemoryFileUtils.read(fs.files[trajectory.uri], uri=trajectory.uri)
        stored.extra_fields["experience_execution"] = execution(oid)
        fs.files[trajectory.uri] = MemoryFileUtils.write(stored)
    current = analysis(passed=False).trajectories[0]
    current.metadata["experience_execution"] = execution(A)
    fs.find.return_value = ann_result(other, same)
    selected = await find_successful_trajectory(
        fs,
        ctx,
        trajectory=current,
        directory=f"{ROOT.replace('/experiences', '/trajectories')}/case_a/archive",
        case_name="case_a",
        exclude_uris={current.uri},
    )
    assert selected.uri == same.trajectories[0].uri
    assert trajectory_exp_oid(selected.metadata) == A


def test_native_rollout_uses_and_records_exact_snapshot_without_live_fallback():
    from unittest.mock import Mock

    from benchmark.tau2.train.rollout_executor_native import (
        _experience_execution_from_simulation,
        _read_memory_text,
    )
    from openviking.session.train.components.session_commit import _evaluation_payload_json

    snapshot = SimpleNamespace(
        commit=Mock(return_value={"commit_oid": A}),
        show=Mock(return_value={"bytes": b"historical experience"}),
    )
    client = SimpleNamespace(snapshot=snapshot, read=Mock(side_effect=AssertionError("live read")))
    match = SimpleNamespace(uri=URI, abstract="unversioned fallback")
    pins = {}
    assert _read_memory_text(client, match, experience_oids=pins) == ("historical experience", None)
    assert pins == {URI: A}
    assert _read_memory_text(client, match, experience_oids=pins)[0] == "historical experience"
    snapshot.commit.assert_called_once()
    snapshot.show.assert_called_with(A, path=URI)
    snapshot.show.side_effect = FileNotFoundError("lost snapshot")
    text, error = _read_memory_text(client, match, experience_oids=pins)
    assert text == "" and "lost snapshot" in error
    client.read.assert_not_called()
    metadata = _experience_execution_from_simulation(
        SimpleNamespace(
            messages=[SimpleNamespace(raw_data={"experience_execution": {URI: {"exp_oid": A}}})]
        )
    )
    run = analysis().rollout
    run.metadata["experience_execution"] = metadata
    assert A in _evaluation_payload_json(run)


@pytest.mark.asyncio
async def test_real_extraction_can_propose_from_empty_baseline_when_target_now_exists(
    setup_observation,
):
    from openviking.session.train.domain import ExperienceSet

    fs, _, model, _, context, _ = setup_observation
    fs.files[URI] = MemoryFileUtils.write(
        memory(
            BASE + '\n(set-info :tell-other "Concurrent update")\n(assert (! _ack :named other))',
            2,
        )
    )
    fs.read_file = AsyncMock(side_effect=AssertionError("extraction must not read current"))
    fs.exists = AsyncMock(side_effect=AssertionError("live create checks belong to application"))
    run = analysis()
    # An explicitly resolved empty baseline stays empty even if a file appears later.
    run.trajectories[0].metadata["experience_baseline"] = {
        "exp_oid": None,
        "source": "current_fallback",
    }
    model.get_completion_async.return_value = (
        "sdk.create_experiences(experience_name='case_a', content=" + repr(BASE) + ")\nsdk.commit()"
    )
    proposals = await ExperienceGradientEstimator(viking_fs=fs, vlm=model).estimate(
        run,
        ExperienceSet(ROOT, []),
        context,
    )
    assert len(proposals) == 1
    assert proposals[0].before_file is None
    assert proposals[0].base_version is None
    assert proposals[0].metadata["exp_oid"] is None
    assert proposals[0].after_file.content == BASE
    model.get_completion_async.assert_awaited_once()
    fs.read_file.assert_not_awaited()
    fs.exists.assert_not_awaited()
