# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
from __future__ import annotations

import asyncio
from collections import Counter
from unittest.mock import AsyncMock

import httpx
import pytest
from test_case_experience_pipeline import setup_observation as setup_observation
from test_external_case_learning import cases as cases
from test_external_case_learning import learn, states
from test_gradient_estimator_component import ROOT, operations, validated_operations

from openviking.session.memory.extraction_output_protocol.base import ExtractionOutputProtocolError
from openviking.session.train import ExperienceGradientEstimator
from openviking.session.train.components.trajectory_lifecycle import trajectory_archive_uri


@pytest.mark.asyncio
@pytest.mark.parametrize("cases", [(1, 240)], indirect=True)
@pytest.mark.parametrize("error_type", [ExtractionOutputProtocolError, OSError])
async def test_content_failure_continues_but_system_error_leaves_tail_unclaimed(
    cases, monkeypatch, error_type
):
    cases.compressor.streaming_trainer_config.max_gradients_per_update = 16
    untouched = {r.uri: cases.fs.files[r.uri] for r in cases.records[32:]}
    batches = []

    async def synthesize(estimator, provider, context):
        batches.append(set(provider.current_trajectory_uris))
        current = states(cases)
        offset = (len(batches) - 1) * 16
        assert batches[-1] == {r.uri for r in cases.records[offset : offset + 16]}
        assert all(s["state"] == "processing" for s in current[offset : offset + 16])
        assert all(s["attempts"] == 0 and s["batch_id"] is None for s in current[offset + 16 :])
        if len(batches) == 1:
            return await validated_operations(
                provider,
                operations(
                    name="case_0",
                    content=(
                        '(set-info :applicability "case")\n'
                        "(declare-const _ack Bool)\n"
                        '(set-info :tell-r "chunk zero completed")\n'
                        "(assert (! _ack :named r))"
                    ),
                ),
            )
        assert "chunk zero completed" in cases.fs.files[f"{ROOT}/case_0.md"]
        if len(batches) == 2:
            # Identical text must not make an infrastructure error recoverable.
            raise error_type("Could not find the exact text")
        return None

    monkeypatch.setattr(ExperienceGradientEstimator, "_run_extract_loop", synthesize)
    result = await asyncio.wait_for(learn(cases), timeout=10)
    recoverable = error_type is ExtractionOutputProtocolError
    assert len(batches) == (15 if recoverable else 2)
    assert result["failed_count"] == 1
    assert result["trajectory_count"] == (240 if recoverable else 32)
    assert result["written_experience_uris"] == [f"{ROOT}/case_0.md"]
    item = result["results"][0]
    assert item["state"] == "failed"
    assert item["plan_metadata"]["chunk_count"] == (14 if recoverable else 1)
    assert item["failed_chunks"] == [
        {
            "chunk_index": 1,
            "exp_oid": None,
            "error_type": error_type.__name__,
            "error": "Could not find the exact text",
            "trajectory_uris": [r.uri for r in cases.records[16:32]],
        }
    ]
    current = states(cases)
    tail = "no_op" if recoverable else "pending"
    assert [s["state"] for s in current] == ["applied"] * 16 + ["failed"] * 16 + [tail] * 208
    assert [s["attempts"] for s in current] == [1] * 32 + [int(recoverable)] * 208
    assert len({s["batch_id"] for s in current[:16]}) == 1
    assert len({s["batch_id"] for s in current[16:32]}) == 1
    assert current[0]["batch_id"] != current[16]["batch_id"]
    if not recoverable:
        assert all(cases.fs.files[uri] == before for uri, before in untouched.items())
    assert all(r.uri not in cases.fs.files for r in cases.records[:16])
    assert all(trajectory_archive_uri(r.uri) in cases.fs.files for r in cases.records[:16])
    cases.fs.commit.assert_awaited_once()


@pytest.mark.asyncio
@pytest.mark.parametrize("cases", [(1, 5)], indirect=True)
async def test_resubmission_retries_older_failures_before_newer_pending(cases, monkeypatch):
    calls = []

    async def synthesize(estimator, provider, context):
        calls.append(set(provider.current_trajectory_uris))
        if len(calls) == 2:
            raise ExtractionOutputProtocolError("second batch failed")
        return None

    monkeypatch.setattr(ExperienceGradientEstimator, "_run_extract_loop", synthesize)
    first = await asyncio.wait_for(learn(cases), timeout=3)
    assert first["trajectory_count"] == 5 and first["failed_count"] == 1
    assert [s["state"] for s in states(cases)] == ["no_op", "no_op", "failed", "failed", "no_op"]
    second = await asyncio.wait_for(learn(cases), timeout=3)
    assert second["trajectory_count"] == 2 and second["no_op_count"] == 1
    assert calls[-1:] == [{r.uri for r in cases.records[2:4]}]
    assert second["results"][0]["plan_metadata"]["chunk_count"] == 1
    assert [s["attempts"] for s in states(cases)] == [1, 1, 2, 2, 1]
    assert [s["state"] for s in states(cases)] == ["no_op"] * 5
    # Even explicit retry cannot relearn already completed records.
    third = await asyncio.wait_for(learn(cases, retry_failed=True), timeout=3)
    assert third["trajectory_count"] == 0
    assert len(calls) == 4


@pytest.mark.asyncio
@pytest.mark.parametrize("cases", [(1, 5)], indirect=True)
async def test_cancelled_batch_does_not_claim_the_tail(cases, monkeypatch):
    ready = asyncio.Event()
    finish = asyncio.Event()
    calls = 0

    async def synthesize(estimator, provider, context):
        nonlocal calls
        calls += 1
        if calls == 2:
            ready.set()
            await finish.wait()
        return None

    monkeypatch.setattr(ExperienceGradientEstimator, "_run_extract_loop", synthesize)
    task = asyncio.create_task(learn(cases))
    try:
        await asyncio.wait_for(ready.wait(), timeout=3)
        assert [s["state"] for s in states(cases)] == [
            "no_op",
            "no_op",
            "processing",
            "processing",
            "pending",
        ]
    finally:
        task.cancel()
        # Existing trainer.close() drains an active batch rather than abandoning
        # an in-flight write. Release it and verify cancellation never claims more.
        finish.set()
        with pytest.raises(asyncio.CancelledError):
            await asyncio.wait_for(task, timeout=3)
    assert [s["state"] for s in states(cases)] == ["no_op"] * 4 + ["pending"]
    assert states(cases)[-1]["attempts"] == 0
    assert not cases.compressor._experience_learning_lock.locked()
    assert not cases.fs.policy_lock.locked()


@pytest.mark.asyncio
@pytest.mark.parametrize("cases", [(1, 5)], indirect=True)
async def test_archive_failure_does_not_claim_tail_or_relearn_terminal_batch(cases, monkeypatch):
    synthesize = AsyncMock(return_value=None)
    monkeypatch.setattr(ExperienceGradientEstimator, "_run_extract_loop", synthesize)
    original_cp = cases.fs.cp
    failed_source = cases.records[2].uri

    async def copy(old_uri, new_uri, **kwargs):
        if old_uri == failed_source:
            raise OSError("archive unavailable")
        return await original_cp(old_uri, new_uri, **kwargs)

    cases.fs.cp = copy
    first = await asyncio.wait_for(learn(cases), timeout=3)
    assert first["failed_count"] == 1 and first["trajectory_count"] == 4
    assert [s["state"] for s in states(cases)] == ["no_op"] * 4 + ["pending"]
    assert [s["attempts"] for s in states(cases)] == [1] * 4 + [0]
    assert synthesize.await_count == 2
    cases.fs.cp = original_cp
    second = await asyncio.wait_for(learn(cases), timeout=3)
    assert second["no_op_count"] == 1 and second["trajectory_count"] == 1
    assert synthesize.await_count == 3
    assert [s["state"] for s in states(cases)] == ["no_op"] * 5
    assert [s["attempts"] for s in states(cases)] == [1] * 5


@pytest.mark.asyncio
@pytest.mark.parametrize("cases", [(1, 5)], indirect=True)
@pytest.mark.parametrize("error_type", [OSError, ExtractionOutputProtocolError])
async def test_partial_claim_failure_does_not_touch_unclaimed_records(
    cases, monkeypatch, error_type
):
    synthesize = AsyncMock(return_value=None)
    monkeypatch.setattr(ExperienceGradientEstimator, "_run_extract_loop", synthesize)
    original = cases.compressor._write_trajectory_update_state
    blocked_uri = cases.records[3].uri

    async def write_state(**kwargs):
        if kwargs["state"] == "processing" and kwargs["memory"].uri == blocked_uri:
            raise error_type("claim unavailable")
        return await original(**kwargs)

    cases.compressor._write_trajectory_update_state = write_state
    result = await asyncio.wait_for(learn(cases), timeout=3)
    assert result["failed_count"] == 1 and result["trajectory_count"] == 3
    assert synthesize.await_count == 1
    assert [s["state"] for s in states(cases)] == ["no_op", "no_op", "failed", "pending", "pending"]
    assert [s["attempts"] for s in states(cases)] == [1, 1, 1, 0, 0]


@pytest.mark.asyncio
@pytest.mark.parametrize("cases", [(2, 5)], indirect=True)
@pytest.mark.parametrize(
    "error_type", [OSError, PermissionError, httpx.ConnectError, RuntimeError, ValueError]
)
async def test_failure_stops_only_its_case_and_short_tail_flushes_immediately(
    cases, monkeypatch, error_type
):
    calls = Counter()
    sizes = {"case_0": [], "case_1": []}

    async def synthesize(estimator, provider, context):
        name = provider.trajectories[0].metadata["case_name"]
        calls[name] += 1
        sizes[name].append(len(provider.current_trajectory_uris))
        if name == "case_0" and calls[name] == 2:
            raise error_type("case zero second batch failed")
        return None

    monkeypatch.setattr(ExperienceGradientEstimator, "_run_extract_loop", synthesize)
    result = await asyncio.wait_for(learn(cases), timeout=3)
    assert result["failed_count"] == result["no_op_count"] == 1
    assert sizes == {"case_0": [2, 2], "case_1": [2, 2, 1]}
    assert [s["state"] for s in states(cases)] == [
        "no_op",
        "no_op",
        "failed",
        "failed",
        "pending",
    ] + ["no_op"] * 5
    successful = next(r for r in result["results"] if r["case_name"] == "case_1")
    assert successful["plan_metadata"]["chunk_count"] == 3
    assert successful["plan_metadata"]["chunk_item_counts"] == [0, 0, 0]
    assert all(
        m["optimizer"] == "trajectory_comparison" for m in successful["plan_metadata"]["chunks"]
    )
    assert cases.compressor.streaming_trainer_config.max_gradients_per_update == 2
    assert cases.compressor.streaming_trainer_config.max_wait_seconds == 3600


@pytest.mark.asyncio
@pytest.mark.parametrize("cases", [(1, 2)], indirect=True)
async def test_failed_batch_retries_once_then_is_archived_as_failed_exhausted(cases, monkeypatch):
    from openviking.session.memory.utils.memory_file_utils import MemoryFileUtils

    attempts = []

    async def synthesize(estimator, provider, context):
        attempts.append(set(provider.current_trajectory_uris))
        raise ExtractionOutputProtocolError(f"persistent edit failure {len(attempts)}")

    monkeypatch.setattr(ExperienceGradientEstimator, "_run_extract_loop", synthesize)
    original_evidence = [r.content for r in cases.records]

    # First failure: kept in the inbox for the next invocation.
    result = await asyncio.wait_for(learn(cases), timeout=3)
    assert result["failed_count"] == 1 and result["trajectory_count"] == 2
    assert len(attempts) == 1  # Never retries its own failed batch in this invocation.
    assert [(s["state"], s["attempts"]) for s in states(cases)] == [("failed", 1)] * 2
    assert all(r.uri in cases.fs.files for r in cases.records)

    # Second failure uses the last automatic attempt: closed and archived, last error kept.
    result = await asyncio.wait_for(learn(cases), timeout=3)
    assert result["failed_count"] == 1 and result["trajectory_count"] == 2
    assert len(attempts) == 2
    assert [(s["state"], s["attempts"]) for s in states(cases)] == [("failed_exhausted", 2)] * 2
    assert all(s["error"] == "persistent edit failure 2" for s in states(cases))
    for record, content in zip(cases.records, original_evidence, strict=True):
        assert record.uri not in cases.fs.files
        archived = MemoryFileUtils.read(cases.fs.files[trajectory_archive_uri(record.uri)])
        assert archived.content == content

    # Archived: neither automatic nor explicit retry claims them again.
    before = dict(cases.fs.files)
    for retry_failed in (False, True):
        result = await asyncio.wait_for(learn(cases, retry_failed=retry_failed), timeout=3)
        assert result["trajectory_count"] == result["case_count"] == 0
    assert len(attempts) == 2 and cases.fs.files == before


@pytest.mark.asyncio
@pytest.mark.parametrize("cases", [(1, 5)], indirect=True)
async def test_failed_retry_stops_this_case_without_claiming_later_records(cases, monkeypatch):
    from openviking.session.memory.utils.memory_file_utils import MemoryFileUtils

    failed = cases.records[:4]
    pending = cases.records[-1]
    for memory in failed:
        memory.extra_fields["experience_update"].update(state="failed", attempts=1)
        cases.fs.files[memory.uri] = MemoryFileUtils.write(memory)
    batches = []

    async def synthesize(estimator, provider, context):
        batches.append(set(provider.current_trajectory_uris))
        if batches[-1] == {pending.uri}:
            return None
        raise ValueError("retry still fails")

    monkeypatch.setattr(ExperienceGradientEstimator, "_run_extract_loop", synthesize)
    result = await asyncio.wait_for(learn(cases), timeout=3)
    assert batches == [{r.uri for r in failed[:2]}]
    assert result["trajectory_count"] == 2 and result["failed_count"] == 1
    assert [s["attempts"] for s in states(cases)] == [2, 2, 1, 1, 0]
    # The claimed pair used its last automatic attempt; the rest stay in the inbox.
    assert [s["state"] for s in states(cases)] == ["failed_exhausted"] * 2 + ["failed"] * 2 + [
        "pending"
    ]
    assert [r.uri in cases.fs.files for r in cases.records] == [False, False, True, True, True]
    assert pending.uri in cases.fs.files
    assert trajectory_archive_uri(pending.uri) not in cases.fs.files


@pytest.mark.asyncio
@pytest.mark.parametrize("cases", [(1, 5)], indirect=True)
async def test_eligible_states_share_chronological_batches(cases, monkeypatch):
    from openviking.session.memory.utils.memory_file_utils import MemoryFileUtils

    for memory, state, attempts in zip(
        cases.records,
        ["failed", "pending", "processing", "failed", "pending"],
        [1, 0, 1, 1, 0],
        strict=True,
    ):
        memory.extra_fields["experience_update"].update(
            state=state, attempts=attempts, lease_until="2000-01-01T00:00:00+00:00"
        )
        cases.fs.files[memory.uri] = MemoryFileUtils.write(memory)
    batches = []

    async def synthesize(estimator, provider, context):
        batches.append(set(provider.current_trajectory_uris))
        return None

    monkeypatch.setattr(ExperienceGradientEstimator, "_run_extract_loop", synthesize)
    result = await asyncio.wait_for(learn(cases), timeout=3)
    assert batches == [
        {r.uri for r in cases.records[:2]},
        {r.uri for r in cases.records[2:4]},
        {cases.records[4].uri},
    ]
    assert result["trajectory_count"] == 5 and result["no_op_count"] == 1
    assert [s["attempts"] for s in states(cases)] == [2, 1, 2, 2, 1]
    assert [s["state"] for s in states(cases)] == ["no_op"] * 5


@pytest.mark.asyncio
@pytest.mark.parametrize("cases", [(1, 3)], indirect=True)
async def test_old_output_failure_does_not_block_newer_work_before_attempt_limit(
    cases, monkeypatch
):
    from openviking.session.memory.utils.memory_file_utils import MemoryFileUtils

    cases.compressor.streaming_trainer_config.max_gradients_per_update = 1
    oldest = cases.records[0]
    oldest.extra_fields["experience_update"].update(state="failed", attempts=1)
    cases.fs.files[oldest.uri] = MemoryFileUtils.write(oldest)
    batches = []

    async def synthesize(estimator, provider, context):
        batches.append(set(provider.current_trajectory_uris))
        if oldest.uri in batches[-1]:
            raise ExtractionOutputProtocolError("oldest record keeps failing")
        return None

    monkeypatch.setattr(ExperienceGradientEstimator, "_run_extract_loop", synthesize)
    result = await asyncio.wait_for(learn(cases), timeout=3)
    assert result["failed_count"] == 1 and result["trajectory_count"] == 3
    # The oldest record used its last automatic attempt and is archived; newer work went on.
    assert [s["attempts"] for s in states(cases)] == [2, 1, 1]
    assert [s["state"] for s in states(cases)] == ["failed_exhausted", "no_op", "no_op"]
    result = await asyncio.wait_for(learn(cases), timeout=3)
    assert result["trajectory_count"] == result["case_count"] == 0
    assert batches == [{oldest.uri}, {cases.records[1].uri}, {cases.records[2].uri}]


@pytest.mark.asyncio
@pytest.mark.parametrize("cases", [(1, 6)], indirect=True)
async def test_multiple_output_failures_are_reported_even_when_last_batch_succeeds(
    cases, monkeypatch
):
    batches = []
    progress = []

    async def synthesize(estimator, provider, context):
        batches.append(set(provider.current_trajectory_uris))
        if len(batches) <= 2:
            raise ExtractionOutputProtocolError(f"invalid generated batch {len(batches)}")
        return None

    async def report(value):
        progress.append(value)

    monkeypatch.setattr(ExperienceGradientEstimator, "_run_extract_loop", synthesize)
    result = await asyncio.wait_for(learn(cases, on_progress=report), timeout=3)
    assert len(batches) == 3
    assert result["trajectory_count"] == 6
    assert result["failed_count"] == 1 and result["no_op_count"] == 0
    item = result["results"][0]
    assert item["error"] == "invalid generated batch 2"
    assert [chunk["chunk_index"] for chunk in item["failed_chunks"]] == [0, 1]
    assert [chunk["error"] for chunk in item["failed_chunks"]] == [
        "invalid generated batch 1",
        "invalid generated batch 2",
    ]
    assert item["plan_metadata"]["chunk_count"] == 1
    assert [s["state"] for s in states(cases)] == ["failed"] * 4 + ["no_op"] * 2
    assert [s["attempts"] for s in states(cases)] == [1] * 6
    assert progress[-1] == {
        "total": 1,
        "completed": 1,
        "running": 0,
        "applied": 0,
        "no_op": 0,
        "failed": 1,
    }


@pytest.mark.asyncio
@pytest.mark.parametrize("cases", [(1, 6)], indirect=True)
async def test_failure_state_write_error_stops_after_recoverable_output_error(cases, monkeypatch):
    calls = 0
    original_write = cases.compressor._write_trajectory_update_state

    async def synthesize(estimator, provider, context):
        nonlocal calls
        calls += 1
        if calls == 2:
            raise ExtractionOutputProtocolError("invalid generated candidate")
        return None

    async def write_state(**kwargs):
        if kwargs["state"] == "failed" and kwargs["memory"].uri == cases.records[2].uri:
            raise OSError("failure state storage unavailable")
        return await original_write(**kwargs)

    monkeypatch.setattr(ExperienceGradientEstimator, "_run_extract_loop", synthesize)
    cases.compressor._write_trajectory_update_state = write_state
    result = await asyncio.wait_for(learn(cases), timeout=3)
    assert calls == 2
    assert result["failed_count"] == 1 and result["trajectory_count"] == 4
    assert "invalid generated candidate" in result["results"][0]["error"]
    assert "failure state storage unavailable" in result["results"][0]["error"]
    assert [s["state"] for s in states(cases)] == [
        "no_op",
        "no_op",
        "processing",
        "failed",
        "pending",
        "pending",
    ]
    assert [s["attempts"] for s in states(cases)] == [1, 1, 1, 1, 0, 0]
