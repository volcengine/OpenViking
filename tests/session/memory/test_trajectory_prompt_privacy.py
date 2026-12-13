import json
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from openviking.session.memory.experience.trajectory_prompt import TrajectoryPromptModel


@pytest.mark.asyncio
async def test_outbound_arguments_skip_internal_metadata_and_scrub_retry():
    fake = SimpleNamespace(get_completion_async=AsyncMock(return_value="ok"))
    ctx = SimpleNamespace(user=SimpleNamespace(user_id="TenantSecret"), account_id="AccountSecret")
    model = TrajectoryPromptModel(fake, ctx, [])
    for body in (
        json.dumps({"case": {"owner": "TenantSecret", "name": "OpenViking task"}}),
        "Repair /Users/TenantSecret/private/FILE_SENTINEL viking://user/TenantSecret/URI_SENTINEL AccountSecret",
    ):
        await model.get_completion_async(messages=[{"role": "user", "content": body}])
    sent = json.dumps([x.kwargs for x in fake.get_completion_async.await_args_list])
    assert not any(
        x in sent
        for x in ("TenantSecret", "AccountSecret", "URI_SENTINEL", "FILE_SENTINEL")
    )
    with pytest.raises(ValueError):
        await model.get_completion_async(
            messages=[{"role": "user", "content": "_commit_effects_v1"}]
        )
    assert fake.get_completion_async.await_count == 2
    assert "OpenViking task" in sent


@pytest.mark.asyncio
async def test_learner_target_uri_becomes_request_local_alias():
    target = "viking://user/u1/memories/experiences/airline.md"
    fake = SimpleNamespace(get_completion_async=AsyncMock(return_value="ok"))
    ctx = SimpleNamespace(user=SimpleNamespace(user_id="u1"), account_id="default")
    model = TrajectoryPromptModel(fake, ctx, [], {target: "target_1"})
    await model.get_completion_async(
        messages=[{"role": "user", "content": f"Target: {target}; other viking://user/u1/x.md"}]
    )
    sent = fake.get_completion_async.await_args.kwargs["messages"][0]["content"]
    assert sent == "Target: target_1; other [private location]"
