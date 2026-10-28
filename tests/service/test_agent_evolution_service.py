# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

from unittest.mock import AsyncMock, Mock

import pytest

from openviking.server.identity import RequestContext, Role
from openviking.service.agent_evolution_service import AgentEvolutionService
from openviking.session.memory.experience_lineage import (
    TRAJECTORY_OUTCOMES,
    experience_source_tag,
    trajectory_outcome_tag,
)
from openviking.storage.expr import And, Eq, PathScope, TimeRange
from openviking_cli.exceptions import InvalidArgumentError
from openviking_cli.session.user_id import UserIdentifier


def _ctx() -> RequestContext:
    return RequestContext(user=UserIdentifier("account", "alice"), role=Role.USER)


@pytest.mark.asyncio
@pytest.mark.parametrize("filename", ["exchange.md", "vikingdb_fe_repo_workflows.md"])
async def test_list_trajectories_by_experience_uses_exact_scalar_filter_and_pagination(filename):
    experience_uri = f"viking://user/alice/memories/experiences/{filename}"
    viking_fs = Mock()
    viking_fs.stat = AsyncMock(return_value={"isDir": False})
    vikingdb = Mock()
    vikingdb.filter = AsyncMock(
        return_value=[
            {
                "uri": "viking://user/alice/memories/trajectories/exchange-2.md",
                "name": "exchange-2.md",
                "updated_at": "2026-08-03T12:00:00Z",
                "_score": 1,
            }
        ]
    )
    vikingdb.count = AsyncMock(return_value=3)
    service = AgentEvolutionService(viking_fs=viking_fs, vikingdb=vikingdb)

    result = await service.list_trajectories_by_experience(
        experience_uri=experience_uri,
        ctx=_ctx(),
        limit=1,
        offset=1,
    )

    assert result == {
        "experience_uri": experience_uri,
        "items": [
            {
                "uri": "viking://user/alice/memories/trajectories/exchange-2.md",
                "name": "exchange-2.md",
                "updated_at": "2026-08-03T12:00:00Z",
            }
        ],
        "total": 3,
        "limit": 1,
        "offset": 1,
        "has_more": True,
    }
    expected_filter = And(
        [
            PathScope(
                "uri",
                "viking://user/alice/memories/trajectories",
                depth=1,
            ),
            Eq("context_type", "memory"),
            Eq("level", 2),
            Eq("search_tags", experience_source_tag(experience_uri)),
        ]
    )
    assert vikingdb.filter.await_args.kwargs["filter"] == expected_filter
    assert vikingdb.filter.await_args.kwargs["limit"] == 1
    assert vikingdb.filter.await_args.kwargs["offset"] == 1
    assert vikingdb.filter.await_args.kwargs["order_by"] == "updated_at"
    assert vikingdb.filter.await_args.kwargs["order_desc"] is True
    assert vikingdb.count.await_args.kwargs["filter"] == expected_filter


@pytest.mark.asyncio
async def test_list_trajectories_by_experience_rejects_other_user_uri():
    service = AgentEvolutionService(viking_fs=Mock(), vikingdb=Mock())

    with pytest.raises(InvalidArgumentError):
        await service.list_trajectories_by_experience(
            experience_uri="viking://user/bob/memories/experiences/exchange.md",
            ctx=_ctx(),
        )


@pytest.mark.asyncio
async def test_learn_experiences_delegates_to_session_compressor():
    compressor = Mock()
    compressor.learn_pending_experiences = AsyncMock(
        return_value={"case_count": 1, "trajectory_count": 2}
    )
    service = AgentEvolutionService(
        viking_fs=Mock(),
        vikingdb=Mock(),
        session_compressor=compressor,
    )

    result = await service.learn_experiences(
        ctx=_ctx(),
        case_names=["case_a"],
        thinking=False,
        python_edit_mode=None,
        max_cases=5,
        retry_failed=True,
        lease_seconds=120,
    )

    assert result == {"case_count": 1, "trajectory_count": 2}
    compressor.learn_pending_experiences.assert_awaited_once_with(
        ctx=_ctx(),
        case_names=["case_a"],
        thinking=False,
        python_edit_mode=None,
        max_cases=5,
        retry_failed=True,
        lease_seconds=120,
    )


@pytest.mark.asyncio
async def test_list_trajectories_by_experience_filters_created_at_by_utc_date():
    experience_uri = "viking://user/alice/memories/experiences/exchange.md"
    viking_fs = Mock()
    viking_fs.stat = AsyncMock(return_value={"isDir": False})
    vikingdb = Mock()
    vikingdb.filter = AsyncMock(return_value=[])
    vikingdb.count = AsyncMock(return_value=0)
    service = AgentEvolutionService(viking_fs=viking_fs, vikingdb=vikingdb)

    await service.list_trajectories_by_experience(
        experience_uri=experience_uri,
        ctx=_ctx(),
        start_date="2026-08-01",
        end_date="2026-08-10",
    )

    expected_filter = And(
        [
            PathScope("uri", "viking://user/alice/memories/trajectories", depth=1),
            Eq("context_type", "memory"),
            Eq("level", 2),
            Eq("search_tags", experience_source_tag(experience_uri)),
            TimeRange(
                "created_at",
                start="2026-08-01T00:00:00+00:00",
                end="2026-08-11T00:00:00+00:00",
            ),
        ]
    )
    assert vikingdb.filter.await_args.kwargs["filter"] == expected_filter
    assert vikingdb.count.await_args.kwargs["filter"] == expected_filter


@pytest.mark.asyncio
async def test_list_trajectories_by_experience_rejects_invalid_date_range():
    service = AgentEvolutionService(viking_fs=Mock(), vikingdb=Mock())

    with pytest.raises(InvalidArgumentError, match="start_date must be earlier"):
        await service.list_trajectories_by_experience(
            experience_uri="viking://user/alice/memories/experiences/exchange.md",
            ctx=_ctx(),
            start_date="2026-08-11",
            end_date="2026-08-10",
        )


@pytest.mark.asyncio
async def test_list_trajectories_by_experience_rejects_limit_above_1000():
    service = AgentEvolutionService(viking_fs=Mock(), vikingdb=Mock())

    with pytest.raises(InvalidArgumentError):
        await service.list_trajectories_by_experience(
            experience_uri="viking://user/alice/memories/experiences/exchange.md",
            ctx=_ctx(),
            limit=1001,
        )


@pytest.mark.asyncio
async def test_list_trajectories_by_experience_accepts_1000_and_paginates_all_results():
    experience_uri = "viking://user/alice/memories/experiences/exchange.md"
    viking_fs = Mock()
    viking_fs.stat = AsyncMock(return_value={"isDir": False})
    vikingdb = Mock()
    vikingdb.filter = AsyncMock(
        side_effect=[
            [
                {"uri": f"viking://user/alice/memories/trajectories/{index}.md"}
                for index in range(1000)
            ],
            [{"uri": "viking://user/alice/memories/trajectories/1000.md"}],
        ]
    )
    vikingdb.count = AsyncMock(side_effect=[1001, 1001])
    service = AgentEvolutionService(viking_fs=viking_fs, vikingdb=vikingdb)

    first_page = await service.list_trajectories_by_experience(
        experience_uri=experience_uri,
        ctx=_ctx(),
        limit=1000,
    )
    second_page = await service.list_trajectories_by_experience(
        experience_uri=experience_uri,
        ctx=_ctx(),
        limit=1000,
        offset=1000,
    )

    assert len(first_page["items"]) == 1000
    assert first_page["has_more"] is True
    assert second_page["items"] == [{"uri": "viking://user/alice/memories/trajectories/1000.md"}]
    assert second_page["has_more"] is False
    assert [call.kwargs["offset"] for call in vikingdb.filter.await_args_list] == [0, 1000]


@pytest.mark.asyncio
@pytest.mark.parametrize("filename", ["exchange.md", "vikingdb_fe_repo_workflows.md"])
async def test_get_experience_outcome_distribution_counts_two_tags_on_same_list_field(filename):
    experience_uri = f"viking://user/alice/memories/experiences/{filename}"
    viking_fs = Mock()
    viking_fs.stat = AsyncMock(return_value={"isDir": False})
    vikingdb = Mock()
    vikingdb.count = AsyncMock(side_effect=[4, 2, 1, 0, 3])
    service = AgentEvolutionService(viking_fs=viking_fs, vikingdb=vikingdb)

    result = await service.get_experience_outcome_distribution(
        experience_uri=experience_uri,
        ctx=_ctx(),
    )

    assert result == {
        "experience_uri": experience_uri,
        "outcome_distribution": [
            {"outcome": "success", "count": 4},
            {"outcome": "failure", "count": 2},
            {"outcome": "partial", "count": 1},
            {"outcome": "unknown", "count": 0},
            {"outcome": "unfinished", "count": 3},
        ],
    }
    assert vikingdb.count.await_count == len(TRAJECTORY_OUTCOMES)
    for call, outcome in zip(vikingdb.count.await_args_list, TRAJECTORY_OUTCOMES, strict=True):
        assert call.kwargs["filter"] == And(
            [
                PathScope(
                    "uri",
                    "viking://user/alice/memories/trajectories",
                    depth=1,
                ),
                Eq("context_type", "memory"),
                Eq("level", 2),
                Eq("search_tags", experience_source_tag(experience_uri)),
                Eq("search_tags", trajectory_outcome_tag(outcome)),
            ]
        )


@pytest.mark.asyncio
async def test_get_experience_outcome_distribution_filters_created_at_by_utc_date():
    experience_uri = "viking://user/alice/memories/experiences/exchange.md"
    viking_fs = Mock()
    viking_fs.stat = AsyncMock(return_value={"isDir": False})
    vikingdb = Mock()
    vikingdb.count = AsyncMock(return_value=0)
    service = AgentEvolutionService(viking_fs=viking_fs, vikingdb=vikingdb)

    await service.get_experience_outcome_distribution(
        experience_uri=experience_uri,
        ctx=_ctx(),
        start_date="2026-08-10",
        end_date="2026-08-10",
    )

    for call, outcome in zip(vikingdb.count.await_args_list, TRAJECTORY_OUTCOMES, strict=True):
        assert call.kwargs["filter"] == And(
            [
                PathScope("uri", "viking://user/alice/memories/trajectories", depth=1),
                Eq("context_type", "memory"),
                Eq("level", 2),
                Eq("search_tags", experience_source_tag(experience_uri)),
                TimeRange(
                    "created_at",
                    start="2026-08-10T00:00:00+00:00",
                    end="2026-08-11T00:00:00+00:00",
                ),
                Eq("search_tags", trajectory_outcome_tag(outcome)),
            ]
        )


@pytest.mark.asyncio
async def test_get_experience_outcome_distribution_rejects_other_user_uri():
    service = AgentEvolutionService(viking_fs=Mock(), vikingdb=Mock())

    with pytest.raises(InvalidArgumentError):
        await service.get_experience_outcome_distribution(
            experience_uri="viking://user/bob/memories/experiences/exchange.md",
            ctx=_ctx(),
        )


@pytest.mark.asyncio
async def test_learning_shutdown_before_worker_starts_marks_task_cancelled(monkeypatch):
    from types import SimpleNamespace

    from openviking.service import agent_evolution_service as module

    tracker = SimpleNamespace(
        create=AsyncMock(return_value=SimpleNamespace(task_id="learn-1")),
        start=AsyncMock(),
        complete=AsyncMock(),
        fail=AsyncMock(),
        mark_cancelled=AsyncMock(),
    )
    monkeypatch.setattr(module, "get_task_tracker", lambda: tracker)
    compressor = SimpleNamespace(learn_pending_experiences=AsyncMock())
    service = AgentEvolutionService(viking_fs=Mock(), session_compressor=compressor)
    assert await service.learn_experiences(ctx=_ctx(), wait=False) == {"task_id": "learn-1"}
    # Do not yield: shutdown must also handle a worker that hasn't entered its try block.
    await service.close_background_tasks()
    compressor.learn_pending_experiences.assert_not_awaited()
    tracker.mark_cancelled.assert_awaited_once_with(
        "learn-1", account_id="account", user_id="alice"
    )
    assert not service._learning_tasks
