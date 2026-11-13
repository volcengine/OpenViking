# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
from __future__ import annotations

import asyncio
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from test_case_experience_pipeline import setup_observation as setup_observation
from test_external_case_learning import cases as cases
from test_external_case_learning import states
from test_two_phase_learning import _policy_set, result

from openviking.session.memory.extraction_output_protocol.base import ExtractionOutputProtocolError
from openviking.session.memory.memory_type_registry import get_default_registry
from openviking.session.memory.utils.memory_file_utils import MemoryFileUtils
from openviking.session.memory.utils.uri import generate_uri
from openviking.session.train import ExperienceGradientEstimator
from openviking.session.train.components.experience_learner import RemoteExperienceLearner
from openviking.session.train.components.trajectory_lifecycle import (
    archive_trajectory,
    trajectory_archive_uri,
)


async def candidates(cases, *, names=None, retry_failed=False):
    return await cases.compressor._load_pending_trajectory_memories(
        viking_fs=cases.fs,
        ctx=cases.ctx,
        registry=get_default_registry(),
        case_names=names,
        retry_failed=retry_failed,
    )


@pytest.mark.asyncio
@pytest.mark.parametrize("cases", [(2, 3)], indirect=True)
async def test_named_case_includes_older_pending_but_not_unrelated_case(cases):
    newest = cases.records[2]
    cases.fs.ls = AsyncMock(wraps=cases.fs.ls)
    selected = await candidates(cases, names=["case_0", "case_0"])
    assert [m.uri for m in selected] == [m.uri for m in cases.records[:3]]
    assert [c.args[0] for c in cases.fs.ls.await_args_list] == [newest.uri.rsplit("/", 1)[0]]
    assert all(s["state"] == "pending" and s["attempts"] == 0 for s in states(cases))


@pytest.mark.asyncio
@pytest.mark.parametrize("cases", [(2, 3)], indirect=True)
async def test_remote_experiment_trigger_consumes_backlog_without_resubmitting_sessions(
    cases, monkeypatch
):
    seen = []

    async def synthesize(estimator, provider, context):
        seen.append(set(provider.current_trajectory_uris))
        return None

    monkeypatch.setattr(ExperienceGradientEstimator, "_run_extract_loop", synthesize)
    outcome = None

    async def submit(**kwargs):
        nonlocal outcome
        assert kwargs.pop("wait") is False
        outcome = await cases.compressor.learn_pending_experiences(ctx=cases.ctx, **kwargs)
        return {"task_id": "inbox-job"}

    async def task(_task_id):
        return {"status": "completed", "result": outcome}

    client = SimpleNamespace(
        learn_experiences=AsyncMock(side_effect=submit), get_task=AsyncMock(side_effect=task)
    )
    batch = result()
    batch.apply_result.metadata["commit_results"] = [
        {
            "task_status": "completed",
            "trajectory_uris": [cases.records[2].uri],
            "case_names": ["case_0"],
        }
    ]
    learned = await asyncio.wait_for(
        RemoteExperienceLearner(client=client).learn([batch], _policy_set()), timeout=3
    )
    learning = learned.apply_result.metadata["experience_learning"]
    assert learning["trigger_case_count"] == 1
    assert learning["trajectory_count"] == 3
    assert learning["selection_mode"] == "case_inbox"
    assert seen == [{m.uri for m in cases.records[:2]}, {cases.records[2].uri}]
    assert [s["state"] for s in states(cases)] == ["no_op"] * 3 + ["pending"] * 3
    assert [s["attempts"] for s in states(cases)] == [1] * 3 + [0] * 3
    client.learn_experiences.assert_awaited_once()


@pytest.mark.asyncio
@pytest.mark.parametrize("cases", [(1, 6)], indirect=True)
async def test_state_filters_and_terminal_archival_recovery_are_preserved(cases):
    for index, updates in {
        1: {"state": "failed", "attempts": 1},
        2: {"state": "processing", "attempts": 1, "lease_until": "2099-01-01T00:00:00+00:00"},
        3: {"state": "processing", "attempts": 1, "lease_until": "2000-01-01T00:00:00+00:00"},
        4: {"state": "no_op", "attempts": 1},
    }.items():
        m = cases.records[index]
        m.extra_fields["experience_update"].update(updates)
        cases.fs.files[m.uri] = MemoryFileUtils.write(m)
    selected = await candidates(cases, names=["case_0"])
    assert [m.uri for m in selected] == [cases.records[i].uri for i in [0, 1, 3, 5]]
    assert cases.records[4].uri not in cases.fs.files
    assert trajectory_archive_uri(cases.records[4].uri) in cases.fs.files
    selected = await candidates(cases, names=["case_0"], retry_failed=True)
    assert [m.uri for m in selected] == [cases.records[i].uri for i in [0, 1, 3, 5]]
    assert states(cases)[4]["attempts"] == 1


@pytest.mark.asyncio
@pytest.mark.parametrize("cases", [(1, 3)], indirect=True)
async def test_named_case_consumes_inbox_without_reading_archived_records(cases):
    old = cases.records[0]
    old.extra_fields["experience_update"]["state"] = "no_op"
    cases.fs.files[old.uri] = MemoryFileUtils.write(old)
    archived = await archive_trajectory(
        old, viking_fs=cases.fs, ctx=cases.ctx, registry=get_default_registry(), vikingdb=None
    )
    archive_dir = archived.uri.rsplit("/", 1)[0]
    cases.fs.files[archive_dir + "/S_unrelated.md"] = "Must not read archival history"
    original_ls, original_read = cases.fs.ls, cases.fs.read_file

    async def listing(uri, **kwargs):
        assert uri == old.uri.rsplit("/", 1)[0]
        return await original_ls(uri, **kwargs)

    async def read(uri, **kwargs):
        assert "/archive/" not in uri
        return await original_read(uri, **kwargs)

    cases.fs.ls, cases.fs.read_file = listing, read
    assert [m.uri for m in await candidates(cases, names=["case_0"])] == [
        r.uri for r in cases.records[1:]
    ]


@pytest.mark.asyncio
@pytest.mark.parametrize("cases", [(3, 2)], indirect=True)
async def test_multiple_case_names_form_a_union(cases):
    selected = await candidates(cases, names=["case_0", "case_1"])
    assert [m.uri for m in selected] == [r.uri for r in cases.records[:4]]


@pytest.mark.asyncio
@pytest.mark.parametrize("cases", [(1, 1)], indirect=True)
async def test_empty_notifications_do_not_expand_into_unfiltered_consumption(cases):
    cases.fs.ls = AsyncMock(side_effect=AssertionError("No global scan for an empty notification"))
    assert await candidates(cases, names=[]) == []
    cases.fs.ls.assert_not_awaited()


@pytest.mark.asyncio
@pytest.mark.parametrize("cases", [(2, 1)], indirect=True)
async def test_scope_is_resolved_from_logical_case_name_not_portable_directory_name(cases):
    schema = get_default_registry().get("trajectories")
    logical_name = "case:quoted"
    directory = generate_uri(
        schema.model_copy(update={"filename_template": ""}),
        {"case_name": logical_name},
        user_space=cases.ctx.user.user_id,
    )
    m = cases.records[0].model_copy(deep=True)
    old_uri = m.uri
    m.uri = directory + "/inbox/" + old_uri.rsplit("/", 1)[1]
    m.extra_fields["case_name"] = logical_name
    m.extra_fields["archive_uri"] = trajectory_archive_uri(m.uri)
    assert directory.rsplit("/", 1)[-1] != logical_name
    cases.fs.files[m.uri] = MemoryFileUtils.write(m)
    del cases.fs.files[old_uri]
    selected = await candidates(cases, names=[logical_name])
    assert [r.uri for r in selected] == [m.uri]
    assert selected[0].extra_fields["case_name"] == logical_name


@pytest.mark.asyncio
@pytest.mark.parametrize("cases", [(2, 1)], indirect=True)
@pytest.mark.parametrize("failure", ["other_user", "missing", "wrong_case", "permission"])
async def test_bad_inbox_record_never_widens_scope_or_swallows_errors(cases, failure):
    uri = cases.records[0].uri
    before = dict(cases.fs.files)
    if failure == "other_user":
        uri = uri.replace("/user/u/", "/user/someone_else/")
        error = ValueError
    elif failure == "missing":
        del cases.fs.files[uri]
        error = FileNotFoundError
    elif failure == "wrong_case":
        m = cases.records[0].model_copy(deep=True)
        m.extra_fields["case_name"] = "case_1"
        cases.fs.files[uri] = MemoryFileUtils.write(m)
        error = ValueError
    else:
        cases.fs.read_file = AsyncMock(side_effect=PermissionError("denied"))
        error = PermissionError
    cases.fs.ls = AsyncMock(return_value=[{"uri": uri, "isDir": False}])
    if failure == "other_user":
        assert await candidates(cases, names=["case_0"]) == []
    else:
        with pytest.raises(error):
            await candidates(cases, names=["case_0"])
    assert all(call.args[0].endswith("/case_0/inbox") for call in cases.fs.ls.await_args_list)
    assert cases.fs.files[cases.records[1].uri] == before[cases.records[1].uri]


@pytest.mark.asyncio
@pytest.mark.parametrize("cases", [(1, 5)], indirect=True)
async def test_next_round_case_trigger_retries_failed_batch_without_relearning_successful_tail(
    cases, setup_observation, monkeypatch
):
    from test_case_experience_pipeline import observe, trajectory_program
    from test_gradient_estimator_component import analysis

    batches = []

    async def synthesize(estimator, provider, context):
        batches.append(set(provider.current_trajectory_uris))
        if len(batches) == 2:
            raise ExtractionOutputProtocolError("current batch failed")
        return None

    monkeypatch.setattr(ExperienceGradientEstimator, "_run_extract_loop", synthesize)
    first = await asyncio.wait_for(
        cases.compressor.learn_pending_experiences(ctx=cases.ctx, case_names=["case_0"]),
        timeout=3,
    )
    assert first["failed_count"] == 1 and first["trajectory_count"] == 5
    assert [s["state"] for s in states(cases)] == ["no_op", "no_op", "failed", "failed", "no_op"]

    fs, ctx, model, analyzer, context, policies = setup_observation
    model.get_completion_async.return_value = trajectory_program(case_name="case_0")
    fresh = analysis(name="case_0", session="viking://session/next_round/history/archive_001")
    await observe(analyzer, fresh, policies, context)
    new_memory = fresh.metadata["trajectory_memory"]
    cases.records.append(new_memory)
    second = await asyncio.wait_for(
        cases.compressor.learn_pending_experiences(
            ctx=cases.ctx, case_names=[new_memory.extra_fields["case_name"]]
        ),
        timeout=3,
    )
    assert second["no_op_count"] == 1 and second["trajectory_count"] == 3
    assert batches[-2:] == [
        {cases.records[2].uri, cases.records[3].uri},
        {new_memory.uri},
    ]
    assert [s["state"] for s in states(cases)] == ["no_op"] * 6
    assert [s["attempts"] for s in states(cases)] == [1, 1, 2, 2, 1, 1]


@pytest.mark.asyncio
@pytest.mark.parametrize("cases", [(1, 3)], indirect=True)
@pytest.mark.parametrize("mixed_states", [False, True])
async def test_creation_order_is_not_notification_or_filename_order(cases, mixed_states):
    dates = ["2026-10-20T01:00:00+00:00", "2026-10-20T10:00:00+08:00", "2026-10-20T00:30:00Z"]
    for index, (m, date) in enumerate(zip(cases.records, dates, strict=True)):
        m.extra_fields["created_at"] = date
        if mixed_states and index != 1:
            m.extra_fields["experience_update"].update(state="failed", attempts=1)
        cases.fs.files[m.uri] = MemoryFileUtils.write(m)
    selected = await candidates(cases, names=["case_0"])
    assert [m.uri for m in selected] == [cases.records[i].uri for i in [2, 0, 1]]


@pytest.mark.asyncio
@pytest.mark.parametrize("cases", [(1, 2)], indirect=True)
@pytest.mark.parametrize("created_at", [None, "invalid timestamp"])
async def test_invalid_creation_metadata_is_not_silently_ordered_or_claimed(cases, created_at):
    m = cases.records[0]
    m.extra_fields["created_at"] = created_at
    cases.fs.files[m.uri] = MemoryFileUtils.write(m)
    with pytest.raises(ValueError, match="Invalid Trajectory created_at"):
        await candidates(cases, names=["case_0"])
    assert all(s["state"] == "pending" and s["attempts"] == 0 for s in states(cases))


@pytest.mark.asyncio
@pytest.mark.parametrize("cases", [(1, 1)], indirect=True)
@pytest.mark.parametrize("retry_failed", [False, True])
@pytest.mark.parametrize(
    "state,attempts,lease_until,outcome",
    [
        ("pending", 0, None, "select"),
        ("failed", 1, None, "select"),
        ("failed", 2, None, "exhaust"),
        ("failed", 5, None, "exhaust"),
        ("processing", 1, "2000-01-01T00:00:00+00:00", "select"),
        ("processing", 2, "2000-01-01T00:00:00+00:00", "exhaust"),
        ("processing", 1, "2099-01-01T00:00:00+00:00", "skip"),
        ("processing", 3, "2099-01-01T00:00:00+00:00", "skip"),
    ],
)
async def test_automatic_attempt_limit_archives_leftovers_and_explicit_retry_keeps_them(
    cases, state, attempts, lease_until, outcome, retry_failed
):
    memory = cases.records[0]
    memory.extra_fields["experience_update"].update(
        state=state, attempts=attempts, lease_until=lease_until, error="previous failure"
    )
    cases.fs.files[memory.uri] = MemoryFileUtils.write(memory)
    before = dict(cases.fs.files)

    selected = await candidates(
        cases, names=[memory.extra_fields["case_name"]], retry_failed=retry_failed
    )

    if outcome == "exhaust" and retry_failed:
        outcome = "select"  # an explicit retry still reaches records left in the inbox
    assert [m.uri for m in selected] == ([memory.uri] if outcome == "select" else [])
    if outcome != "exhaust":
        # Selection neither spends an attempt nor clears diagnostics.
        assert cases.fs.files == before
        return
    # A leftover at the limit is closed and archived with its last error.
    assert memory.uri not in cases.fs.files
    (exhausted,) = states(cases)
    assert exhausted["state"] == "failed_exhausted"
    assert exhausted["attempts"] == attempts and exhausted["error"] == "previous failure"


@pytest.mark.asyncio
@pytest.mark.parametrize("cases", [(1, 1)], indirect=True)
async def test_claim_rechecks_latest_attempt_limit_under_lock(cases):
    from datetime import datetime, timedelta, timezone

    memory = cases.records[0]
    memory.extra_fields["experience_update"].update(state="failed", attempts=1)
    cases.fs.files[memory.uri] = MemoryFileUtils.write(memory)
    (stale,) = await candidates(cases, names=[memory.extra_fields["case_name"]])

    # Another worker exhausted the last attempt after this request's snapshot.
    memory.extra_fields["experience_update"].update(attempts=2, error="last failure")
    cases.fs.files[memory.uri] = MemoryFileUtils.write(memory)
    before = dict(cases.fs.files)
    kwargs = {
        "viking_fs": cases.fs,
        "memory": stale,
        "ctx": cases.ctx,
        "state": "processing",
        "batch_id": "explicit-retry",
        "lease_until": datetime.now(timezone.utc) + timedelta(minutes=15),
    }
    with pytest.raises(ValueError, match="automatic learning limit reached.*retry_failed=True"):
        await cases.compressor._write_trajectory_update_state(**kwargs)
    assert cases.fs.files == before

    claimed = await cases.compressor._write_trajectory_update_state(**kwargs, retry_failed=True)
    assert claimed.extra_fields["experience_update"]["attempts"] == 3
    before = dict(cases.fs.files)
    with pytest.raises(ValueError, match="already being learned"):
        await cases.compressor._write_trajectory_update_state(**kwargs, retry_failed=True)
    assert cases.fs.files == before
