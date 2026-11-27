# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
from __future__ import annotations

import asyncio

import pytest
from test_case_experience_pipeline import setup_observation as setup_observation
from test_external_case_learning import cases as cases
from test_external_case_learning import learn, states

from openviking.session.memory.extraction_output_protocol.base import ExtractionOutputProtocolError
from openviking.session.train import ExperienceGradientEstimator, StreamingPolicyTrainerConfig
from openviking.session.train.components.trajectory_optimizer import TrajectoryExperienceOptimizer


def record_events(cases, monkeypatch, *, fail_chunk=None, error_type=OSError, hang_chunk=None):
    """Log estimate/plan boundaries per chunk (2 Trajectories each, in learning order)."""
    chunk_of = {r.uri: index // 2 for index, r in enumerate(cases.records)}
    events, active, peak = [], set(), [0]
    original_plan = TrajectoryExperienceOptimizer.plan

    async def synthesize(estimator, provider, context):
        chunk = chunk_of[next(iter(provider.current_trajectory_uris))]
        events.append(("estimate_start", chunk))
        active.add(chunk)
        peak[0] = max(peak[0], len(active))
        try:
            if chunk == hang_chunk:
                await asyncio.Event().wait()
            await asyncio.sleep(0.01)
            if chunk == fail_chunk:
                raise error_type("estimate failed")
        finally:
            active.discard(chunk)
        events.append(("estimate_end", chunk))
        return None

    async def plan(self, gradients, policy_set, context):
        chunk = chunk_of[gradients[0].after_file.uri]
        events.append(("plan_start", chunk))
        try:
            return await original_plan(self, gradients, policy_set, context)
        finally:
            events.append(("plan_end", chunk))

    monkeypatch.setattr(ExperienceGradientEstimator, "_run_extract_loop", synthesize)
    monkeypatch.setattr(TrajectoryExperienceOptimizer, "plan", plan)
    return events, peak


def test_config_rejects_non_positive_estimate_concurrency():
    assert StreamingPolicyTrainerConfig().max_concurrent_gradient_estimates == 4
    with pytest.raises(ValueError, match="max_concurrent_gradient_estimates"):
        StreamingPolicyTrainerConfig(max_concurrent_gradient_estimates=0)


@pytest.mark.asyncio
@pytest.mark.parametrize("cases", [(1, 10)], indirect=True)
async def test_window_one_keeps_estimate_inside_each_serial_chunk(cases, monkeypatch):
    events, peak = record_events(cases, monkeypatch)
    result = await asyncio.wait_for(learn(cases), timeout=10)
    assert result["results"][0]["plan_metadata"]["chunk_count"] == 5
    assert peak[0] == 1
    assert events == [
        event
        for chunk in range(5)
        for event in [
            ("plan_start", chunk),
            ("estimate_start", chunk),
            ("estimate_end", chunk),
            ("plan_end", chunk),
        ]
    ]


@pytest.mark.asyncio
@pytest.mark.parametrize("cases", [(1, 10)], indirect=True)
async def test_estimates_run_ahead_while_merges_stay_serial_in_chunk_order(cases, monkeypatch):
    cases.compressor.streaming_trainer_config.max_concurrent_gradient_estimates = 3
    events, peak = record_events(cases, monkeypatch)
    result = await asyncio.wait_for(learn(cases), timeout=10)
    assert result["results"][0]["plan_metadata"]["chunk_count"] == 5
    assert [s["state"] for s in states(cases)] == ["no_op"] * 10
    # Bounded overlap: chunks 0-2 estimate together before chunk 0 merges.
    assert peak[0] == 3
    assert {("estimate_start", c) for c in range(3)} <= set(events[: events.index(("plan_end", 0))])
    plans = [e for e in events if e[0].startswith("plan")]
    assert plans == [(kind, c) for c in range(5) for kind in ("plan_start", "plan_end")]
    for chunk in range(5):
        assert events.index(("estimate_end", chunk)) < events.index(("plan_end", chunk))


@pytest.mark.asyncio
@pytest.mark.parametrize("cases", [(1, 10)], indirect=True)
@pytest.mark.parametrize("error_type", [ExtractionOutputProtocolError, OSError])
async def test_failed_estimate_is_handled_at_its_serial_turn(cases, monkeypatch, error_type):
    cases.compressor.streaming_trainer_config.max_concurrent_gradient_estimates = 3
    # Chunk 3 is a look-ahead estimate when chunk 1 fails; a stop must cancel it.
    events, _ = record_events(
        cases,
        monkeypatch,
        fail_chunk=1,
        error_type=error_type,
        hang_chunk=None if error_type is ExtractionOutputProtocolError else 3,
    )
    result = await asyncio.wait_for(learn(cases), timeout=10)
    item = result["results"][0]
    assert item["state"] == "failed"
    assert [f["chunk_index"] for f in item["failed_chunks"]] == [1]
    assert item["failed_chunks"][0]["error_type"] == error_type.__name__
    current = states(cases)
    if error_type is ExtractionOutputProtocolError:
        assert [s["state"] for s in current] == ["no_op"] * 2 + ["failed"] * 2 + ["no_op"] * 6
        assert [s["attempts"] for s in current] == [1] * 10
    else:
        # Look-ahead estimates never claim: the tail stays pending and untouched.
        assert [s["state"] for s in current] == ["no_op"] * 2 + ["failed"] * 2 + ["pending"] * 6
        assert [s["attempts"] for s in current] == [1] * 4 + [0] * 6
        assert ("estimate_end", 3) not in events
        assert not [e for e in events if e[0] == "plan_start" and e[1] > 1]
