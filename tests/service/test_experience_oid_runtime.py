from __future__ import annotations

from unittest.mock import AsyncMock

import pytest
from test_experience_runtime import EXPERIENCE, PROGRAM
from test_experience_runtime import env as env

from openviking.service.experience_runtime import (
    AdvanceExperienceRequest,
    ExperienceRuntime,
    SearchExperienceRequest,
)


@pytest.mark.asyncio
async def test_pinned_oid_reuses_old_experience_after_live_update(env):
    ctx, fs, model, resolver = env
    model.get_completion_async.return_value = '{"slot_values":{}}'
    service = ExperienceRuntime(fs, resolver)
    state = [{"role": "user", "content": "Review the order"}]
    first = await service.advance(
        "viking://session/s", AdvanceExperienceRequest(experience_uri=EXPERIENCE, state=state), ctx
    )
    fs.files[fs._uri_to_path(EXPERIENCE, ctx)] = fs.files[fs._uri_to_path(EXPERIENCE, ctx)].replace(
        "identified order", "updated order"
    )
    fs.commit = AsyncMock(wraps=fs.commit)
    old = await service.advance(
        "viking://session/s",
        AdvanceExperienceRequest(experience_uri=EXPERIENCE, state=state, exp_oid=first.exp_oid),
        ctx,
    )
    assert old.exp_oid == first.exp_oid
    assert old.actions[0].provider.question == "Do you confirm the identified order?"
    fs.commit.assert_not_awaited()
    new = await service.advance(
        "viking://session/s", AdvanceExperienceRequest(experience_uri=EXPERIENCE, state=state), ctx
    )
    assert new.exp_oid != first.exp_oid
    assert new.actions[0].provider.question == "Do you confirm the updated order?"


@pytest.mark.asyncio
async def test_snapshot_and_executed_content_cannot_race(env):
    ctx, fs, model, resolver = env
    model.get_completion_async.return_value = '{"slot_values":{}}'
    commit = fs.commit

    async def capture_then_change(**kwargs):
        snapshot = await commit(**kwargs)
        fs.files[fs._uri_to_path(EXPERIENCE, ctx)] = PROGRAM.replace("identified", "raced")
        return snapshot

    fs.commit = capture_then_change
    result = await ExperienceRuntime(fs, resolver).advance(
        "viking://session/s",
        AdvanceExperienceRequest(
            experience_uri=EXPERIENCE, state=[{"role": "user", "content": "Review the order"}]
        ),
        ctx,
    )
    assert result.actions[0].provider.question == "Do you confirm the identified order?"
    assert b"identified" in await fs.show(result.exp_oid, path=EXPERIENCE, ctx=ctx)


@pytest.mark.asyncio
async def test_missing_pinned_snapshot_never_uses_live_or_creates_new_version(env):
    ctx, fs, model, resolver = env
    fs.commit = AsyncMock(wraps=fs.commit)
    fs.read_file = AsyncMock(wraps=fs.read_file)
    result = await ExperienceRuntime(fs, resolver).search(
        SearchExperienceRequest(
            query="order",
            state=[{"role": "user", "content": "Order"}],
            experience_names=["order"],
            experience_oids={EXPERIENCE: "f" * 40},
        ),
        ctx,
    )
    assert not result.instructions
    assert result.errors
    fs.commit.assert_not_awaited()
    fs.read_file.assert_not_awaited()
    model.get_completion_async.assert_not_awaited()


@pytest.mark.parametrize("ref", ["main", "HEAD", "a" * 39, "A" * 40])
def test_advice_only_accepts_immutable_commit_oids(ref):
    with pytest.raises(ValueError, match="exp_oid"):
        SearchExperienceRequest(
            query="q",
            state=[{"role": "user", "content": "q"}],
            experience_oids={EXPERIENCE: ref},
        )


@pytest.mark.asyncio
async def test_ignored_current_experience_cannot_silently_use_an_old_commit(env):
    ctx, fs, model, resolver = env
    fs.commit = AsyncMock(return_value={"result": "noop", "ignored": 1, "commit_oid": "a" * 40})
    fs.show = AsyncMock()
    result = await ExperienceRuntime(fs, resolver).search(
        SearchExperienceRequest(query="order", state=[{"role": "user", "content": "Order"}]), ctx
    )
    assert not result.instructions
    assert "excluded from snapshots" in result.errors[0].error
    fs.show.assert_not_awaited()
    model.get_completion_async.assert_not_awaited()
