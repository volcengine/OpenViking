from __future__ import annotations

from copy import deepcopy
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from test_case_experience_pipeline import observe
from test_case_experience_pipeline import setup_observation as setup_observation
from test_experience_oid import BASE, URI, A, B, execution, memory
from test_external_case_learning import cases as cases
from test_external_case_learning import learn
from test_gradient_estimator_component import ROOT, analysis

from openviking.session.memory.experience.version import (
    experience_oid,
    resolve_trajectory_baselines,
    trajectory_exp_oid,
)
from openviking.session.memory.extraction_output_protocol.base import ExtractionOutputProtocolError
from openviking.session.memory.utils.memory_file_utils import MemoryFileUtils
from openviking.session.train import ExperienceGradientEstimator
from openviking.session.train.components.policy_trainer import (
    StreamingPolicyTrainer,
    StreamingPolicyTrainerConfig,
    _BufferedRolloutTraining,
)
from openviking.session.train.components.session_analyzer import experience_execution_from_runtime
from openviking.session.train.components.trajectory_lifecycle import trajectory_archive_uri
from openviking.session.train.domain import PolicyApplyResult, PolicyUpdatePlan


def metadata(oid=None):
    return {"case_name": "case_a", "experience_execution": execution(oid)}


def snapshot_fs(oid=A, *, exists=True):
    return SimpleNamespace(
        exists=AsyncMock(return_value=exists),
        commit=AsyncMock(return_value={"commit_oid": oid, "ignored": 0}),
    )


@pytest.mark.asyncio
@pytest.mark.parametrize("execution_record", [{}, {"case_a": {}}, execution(None), execution("")])
async def test_missing_oid_uses_one_current_snapshot_without_fabricating_history(execution_record):
    rows = [
        {"case_name": "case_a", "experience_execution": deepcopy(execution_record)}
        for _ in range(3)
    ]
    fs = snapshot_fs()
    await resolve_trajectory_baselines([(URI, row) for row in rows], fs, "ctx")
    assert [trajectory_exp_oid(row) for row in rows] == [A, A, A]
    assert all(
        row["experience_baseline"] == {"exp_oid": A, "source": "current_fallback"} for row in rows
    )
    assert all(row["experience_execution"] == execution_record for row in rows)
    fs.commit.assert_awaited_once()
    fs.exists.assert_awaited_once_with(URI, ctx="ctx")
    fs.commit.return_value = {"commit_oid": B}
    await resolve_trajectory_baselines([(URI, row) for row in rows], fs, "ctx")
    fs.commit.assert_awaited_once()
    assert [trajectory_exp_oid(row) for row in rows] == [A, A, A]


@pytest.mark.asyncio
async def test_valid_recorded_oid_is_not_changed_or_relabelled_as_inferred():
    row = metadata(A)
    before = deepcopy(row)
    fs = snapshot_fs(B)
    await resolve_trajectory_baselines([(URI, row)], fs, "ctx")
    assert row == before
    assert trajectory_exp_oid(row) == A
    fs.commit.assert_not_awaited()
    fs.exists.assert_not_awaited()


@pytest.mark.asyncio
@pytest.mark.parametrize("value", ["main", "HEAD", "bad", "a" * 39, "A" * 40])
async def test_nonempty_invalid_oid_does_not_fallback(value):
    row = metadata(value)
    fs = snapshot_fs()
    with pytest.raises(ValueError, match="exp_oid"):
        await resolve_trajectory_baselines([(URI, row)], fs, "ctx")
    assert "experience_baseline" not in row
    fs.commit.assert_not_awaited()


@pytest.mark.asyncio
async def test_current_missing_resolves_empty_and_does_not_drift_when_file_appears():
    row = metadata()
    fs = snapshot_fs(exists=False)
    await resolve_trajectory_baselines([(URI, row)], fs, "ctx")
    assert row["experience_baseline"] == {"exp_oid": None, "source": "current_fallback"}
    fs.exists.return_value = True
    await resolve_trajectory_baselines([(URI, row)], fs, "ctx")
    assert trajectory_exp_oid(row) is None
    fs.exists.assert_awaited_once()
    fs.commit.assert_not_awaited()


@pytest.mark.asyncio
@pytest.mark.parametrize("boundary", ["exists", "commit"])
async def test_snapshot_failures_are_not_missing_version_fallback(boundary):
    row = metadata()
    fs = snapshot_fs()
    getattr(fs, boundary).side_effect = PermissionError("denied")
    with pytest.raises(PermissionError, match="denied"):
        await resolve_trajectory_baselines([(URI, row)], fs, "ctx")
    assert "experience_baseline" not in row


@pytest.mark.asyncio
async def test_ignored_current_file_does_not_get_a_false_baseline():
    fs = snapshot_fs()
    fs.commit.return_value["ignored"] = 1
    row = metadata()
    with pytest.raises(ValueError, match="excluded"):
        await resolve_trajectory_baselines([(URI, row)], fs, "ctx")
    assert "experience_baseline" not in row


@pytest.mark.parametrize(
    "baseline", [None, {}, {"exp_oid": None}, {"exp_oid": "main", "source": "current_fallback"}]
)
def test_corrupt_resolved_baseline_is_not_treated_as_empty(baseline):
    row = metadata()
    row["experience_baseline"] = baseline
    with pytest.raises(ValueError):
        trajectory_exp_oid(row)


@pytest.mark.asyncio
async def test_real_extraction_uses_current_snapshot_for_unversioned_trajectory(setup_observation):
    fs, ctx, model, _, context, policies = setup_observation
    fs.files[URI] = MemoryFileUtils.write(memory())
    fs.commit = AsyncMock(wraps=fs.commit)
    fs.show = AsyncMock(wraps=fs.show)
    fs.read_file = AsyncMock(side_effect=AssertionError("must read frozen content, not live file"))
    run = analysis()
    run.trajectories[0].metadata["experience_execution"] = execution(None)
    model.get_completion_async.return_value = (
        f"experience.content.overwrite({BASE.replace('Original', 'Corrected')!r})\nsdk.commit()"
    )
    proposals = await ExperienceGradientEstimator(viking_fs=fs, vlm=model).estimate(
        run, policies, context
    )
    assert len(proposals) == 1
    assert proposals[0].before_file.content == BASE
    assert proposals[0].after_file.content == BASE.replace("Original", "Corrected")
    assert proposals[0].metadata["baseline_source"] == "current_fallback"
    oid = trajectory_exp_oid(run.trajectories[0].metadata)
    fs.show.assert_awaited_once_with(oid, path=URI, ctx=ctx)
    fs.commit.assert_awaited_once()
    fs.read_file.assert_not_awaited()
    messages = model.get_completion_async.await_args.kwargs["messages"]
    assert any("do not claim they executed this version" in m["content"] for m in messages)
    assert run.trajectories[0].metadata["experience_execution"] == execution(None)


@pytest.mark.asyncio
@pytest.mark.parametrize("cases", [(1, 5)], indirect=True)
async def test_inbox_fills_versions_before_batching_and_persists_baseline(cases, monkeypatch):
    target = f"{ROOT}/case_0.md"
    cases.fs.files[target] = MemoryFileUtils.write(memory())
    cases.fs.commit = AsyncMock(return_value={"commit_oid": A})
    for record, oid in zip(cases.records, [None, B, A, None, B], strict=True):
        record.extra_fields["experience_execution"] = {"case_0": {"exp_oid": oid}}
        cases.fs.files[record.uri] = MemoryFileUtils.write(record)
    batches = []

    async def extract(estimator, provider, context):
        batches.append((provider.exp_oid, set(provider.current_trajectory_uris)))
        # Later batches must not recapture this changed live file.
        cases.fs.files[target] = "new live content"
        return None

    monkeypatch.setattr(ExperienceGradientEstimator, "_run_extract_loop", extract)
    result = await learn(cases)
    assert result["failed_count"] == 0
    # The deliberate live write can trigger the existing engine's replan; it
    # must repeat the same version group rather than capturing a new baseline.
    groups = [batch for i, batch in enumerate(batches) if i == 0 or batch != batches[i - 1]]
    assert groups == [
        (A, {cases.records[i].uri for i in [0, 2]}),
        (A, {cases.records[3].uri}),
        (B, {cases.records[i].uri for i in [1, 4]}),
    ]
    cases.fs.commit.assert_awaited_once()
    for index in [0, 3]:
        record = cases.records[index]
        stored = MemoryFileUtils.read(cases.fs.files[trajectory_archive_uri(record.uri)])
        assert stored.extra_fields["experience_baseline"] == {
            "exp_oid": A,
            "source": "current_fallback",
        }
        assert stored.extra_fields["experience_execution"] == {"case_0": {"exp_oid": None}}


@pytest.mark.asyncio
@pytest.mark.parametrize("cases", [(1, 3)], indirect=True)
async def test_failed_inbox_retry_reuses_the_resolved_oid(cases, monkeypatch):
    target = f"{ROOT}/case_0.md"
    cases.fs.files[target] = MemoryFileUtils.write(memory())
    cases.fs.commit = AsyncMock(return_value={"commit_oid": A})
    seen = []

    async def fail(estimator, provider, context):
        seen.append(provider.exp_oid)
        raise ExtractionOutputProtocolError("retry this chunk")

    monkeypatch.setattr(ExperienceGradientEstimator, "_run_extract_loop", fail)
    first = await learn(cases)
    assert first["failed_count"] == 1
    cases.fs.commit.return_value = {"commit_oid": B}
    cases.fs.files[target] = "new version"

    async def succeed(estimator, provider, context):
        seen.append(provider.exp_oid)
        return None

    monkeypatch.setattr(ExperienceGradientEstimator, "_run_extract_loop", succeed)
    second = await learn(cases)
    assert second["failed_count"] == 0
    assert seen == [A, A, A, A]
    cases.fs.commit.assert_awaited_once()


@pytest.mark.asyncio
@pytest.mark.parametrize("cases", [(1, 1)], indirect=True)
async def test_claim_does_not_overwrite_a_concurrently_resolved_baseline(cases):
    record = cases.records[0]
    record.extra_fields["experience_baseline"] = {"exp_oid": A, "source": "current_fallback"}
    stored = MemoryFileUtils.read(cases.fs.files[record.uri])
    stored.extra_fields["experience_baseline"] = {"exp_oid": B, "source": "current_fallback"}
    original = MemoryFileUtils.write(stored)
    cases.fs.files[record.uri] = original
    with pytest.raises(ValueError, match="baseline changed"):
        await cases.compressor._write_trajectory_update_state(
            viking_fs=cases.fs,
            memory=record,
            ctx=cases.ctx,
            state="processing",
            batch_id="test",
            lease_until=datetime.now(timezone.utc) + timedelta(minutes=5),
        )
    assert cases.fs.files[record.uri] == original


@pytest.mark.asyncio
async def test_legacy_runtime_record_reaches_trajectory_without_fabricated_oid(setup_observation):
    fs, _, _, analyzer, context, policies = setup_observation
    events = [{"experience_uri": URI, "exp_oid": None, "executed_nodes": []}]
    old = experience_execution_from_runtime({"events": events})
    assert "exp_oid" not in old[URI]
    run = analysis()
    run.metadata["experience_execution"] = old
    await observe(analyzer, run, policies, context)
    assert experience_oid(run.trajectories[0].metadata["experience_execution"], "case_a") is None
    assert "experience_baseline" not in run.trajectories[0].metadata
    assert run.trajectories[0].uri in fs.files


@pytest.mark.asyncio
async def test_streaming_fills_versions_before_count_splitting(setup_observation, monkeypatch):
    fs, ctx, _, analyzer, context, policies = setup_observation
    signals = []
    for index in range(3):
        run = analysis(session=f"viking://session/{index}/archives/001")
        signals.extend(await observe(analyzer, run, policies, context))
    fs.files[URI] = MemoryFileUtils.write(memory())
    fs.commit = AsyncMock(return_value={"commit_oid": A})
    plan = PolicyUpdatePlan()
    applied = PolicyApplyResult(updated_policy_set=policies)
    trainer = StreamingPolicyTrainer(
        policy_set=policies,
        rollout_analyzer=None,
        gradient_estimator=None,
        policy_optimizer=None,
        policy_updater=None,
        config=StreamingPolicyTrainerConfig(max_gradients_per_update=2),
    )
    core = AsyncMock(return_value=(plan, applied))
    trainer._core = SimpleNamespace(plan_and_apply=core)
    try:
        await trainer._process_batch([_BufferedRolloutTraining(signals)], "test")
    finally:
        await trainer.close()
    assert [len(call.kwargs["gradients"]) for call in core.await_args_list] == [2, 1]
    assert all(trajectory_exp_oid(signal.after_file.extra_fields) == A for signal in signals)
    assert all(
        trajectory_exp_oid(t.metadata) == A for s in signals for t in s.analysis.trajectories
    )
    fs.commit.assert_awaited_once()


@pytest.mark.parametrize("known_first", [False, True])
def test_missing_alias_metadata_does_not_override_a_known_version(known_first):
    from openviking.session.train.components.trajectory_observation import execution_paths

    pairs = [(URI, {"exp_oid": A}), ("case_a", {"exp_oid": None})]
    if not known_first:
        pairs.reverse()
    projected = execution_paths(dict(pairs))
    assert projected["case_a"]["exp_oid"] == A
