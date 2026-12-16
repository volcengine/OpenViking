# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Session-commit semantic work uses its own interactive queue lane."""

from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from openviking.server.identity import RequestContext, Role
from openviking.service.task_domain import QueueWorkSummary, WorkSummary
from openviking.service.task_tracker import TaskTracker
from openviking.service.task_work_index import bind_task_context
from openviking.session.memory.dataclass import ResolvedOperations
from openviking.session.memory.memory_updater import MemoryUpdater
from openviking.session.memory.streaming_memory_updater import (
    MemoryUpdateRequest,
    StreamingMemoryUpdater,
)
from openviking.storage.queuefs.embedding_msg import EmbeddingMsg
from openviking.storage.queuefs.embedding_queue import EmbeddingQueue
from openviking.storage.queuefs.queue_manager import QueueManager
from openviking.storage.queuefs.semantic_msg import SemanticMsg
from openviking.storage.queuefs.semantic_ops.directory_refresh import enqueue_directory_refresh
from openviking.storage.queuefs.semantic_ops.freshness_policy import (
    FreshnessAction,
    FreshnessDecision,
)
from openviking.storage.queuefs.semantic_processor import SemanticProcessor
from openviking.storage.queuefs.semantic_queue import SemanticQueue
from openviking.storage.vikingdb_manager import VikingDBManager
from openviking_cli.session.user_id import UserIdentifier


def _ctx() -> RequestContext:
    return RequestContext(user=UserIdentifier("acme", "alice"), role=Role.USER)


def _msg(*, interactive: bool) -> SemanticMsg:
    return SemanticMsg(
        uri="viking://user/alice/memories/events/2026-12-16",
        context_type="memory",
        account_id="acme",
        user_id="alice",
        interactive=interactive,
        generation_trigger="directory_refresh",
    )


def test_semantic_msg_round_trip_preserves_interactive_lane():
    restored = SemanticMsg.from_dict(_msg(interactive=True).to_dict())

    assert restored.interactive is True


@pytest.mark.asyncio
async def test_directory_refresh_routes_interactive_work_to_dedicated_lane(monkeypatch):
    class Queue:
        def __init__(self):
            self.messages = []

        async def enqueue(self, message):
            self.messages.append(message)
            return "message-id"

    queues = {
        QueueManager.SEMANTIC: Queue(),
        QueueManager.SEMANTIC_INTERACTIVE: Queue(),
    }
    manager = SimpleNamespace(
        SEMANTIC=QueueManager.SEMANTIC,
        SEMANTIC_INTERACTIVE=QueueManager.SEMANTIC_INTERACTIVE,
        get_queue=lambda name, **_kwargs: queues[name],
    )

    async def run_tracked_operation(*_args, operation, **_kwargs):
        await operation()

    monkeypatch.setattr(
        "openviking.storage.queuefs.get_queue_manager",
        lambda: manager,
    )
    monkeypatch.setattr(
        "openviking.storage.viking_fs.get_viking_fs",
        lambda: SimpleNamespace(),
    )
    monkeypatch.setattr(
        "openviking.storage.queuefs.semantic_ops.directory_refresh.run_tracked_operation",
        run_tracked_operation,
    )
    monkeypatch.setattr(
        "openviking.storage.queuefs.semantic_ops.directory_refresh.plan_abstract_overview_refresh",
        AsyncMock(return_value=FreshnessDecision(FreshnessAction.REFRESH_NOW, 1, 100)),
    )
    monkeypatch.setattr(
        "openviking.storage.queuefs.semantic_ops.directory_refresh.get_openviking_config",
        lambda: SimpleNamespace(
            semantic=SimpleNamespace(overview_sample_limit=32, freshness_refresh_ratio=0.10)
        ),
    )

    await enqueue_directory_refresh(
        "viking://user/acme/memories/events", 1, ctx=_ctx(), interactive=True
    )
    await enqueue_directory_refresh("viking://user/acme/memories/events", 1, ctx=_ctx())
    with bind_task_context("task-1", "acme", "alice", task_type="session_commit"):
        await enqueue_directory_refresh("viking://user/acme/memories/events", 1, ctx=_ctx())

    interactive = queues[QueueManager.SEMANTIC_INTERACTIVE].messages
    bulk = queues[QueueManager.SEMANTIC].messages
    assert len(interactive) == 2
    assert len(bulk) == 1
    assert all(message.interactive is True for message in interactive)
    assert bulk[0].interactive is False
    assert interactive[0].coalesce_key != bulk[0].coalesce_key


@pytest.mark.asyncio
async def test_parent_refresh_keeps_interactive_lane(monkeypatch):
    submit = AsyncMock()
    monkeypatch.setattr(
        "openviking.storage.queuefs.semantic_processor.enqueue_directory_refresh",
        submit,
    )

    await SemanticProcessor()._enqueue_parent_refresh(
        _msg(interactive=True),
        "viking://user/alice/memories/events/2026-12-16",
        l0_body_changed=True,
    )

    submit.assert_awaited_once()
    assert submit.await_args.kwargs["interactive"] is True


@pytest.mark.asyncio
async def test_semantic_retry_returns_to_interactive_lane(monkeypatch):
    queues = {
        QueueManager.SEMANTIC: SimpleNamespace(enqueue=AsyncMock()),
        QueueManager.SEMANTIC_INTERACTIVE: SimpleNamespace(enqueue=AsyncMock()),
    }
    manager = SimpleNamespace(
        SEMANTIC=QueueManager.SEMANTIC,
        SEMANTIC_INTERACTIVE=QueueManager.SEMANTIC_INTERACTIVE,
        get_queue=lambda name: queues[name],
    )
    monkeypatch.setattr("openviking.storage.queuefs.get_queue_manager", lambda: manager)
    message = _msg(interactive=True)

    await SemanticProcessor()._reenqueue_semantic_msg(message)

    queues[QueueManager.SEMANTIC_INTERACTIVE].enqueue.assert_awaited_once_with(message)
    queues[QueueManager.SEMANTIC].enqueue.assert_not_awaited()


@pytest.mark.asyncio
async def test_memory_updater_passes_interactive_lane_to_directory_refresh(monkeypatch):
    submit = AsyncMock()
    monkeypatch.setattr(
        "openviking.storage.queuefs.semantic_ops.directory_refresh.enqueue_directory_refresh",
        submit,
    )
    directory = "viking://user/alice/memories/events"
    ctx = _ctx()

    await MemoryUpdater(interactive=True)._submit_directory_changes({f"{directory}/a.md"}, ctx)

    submit.assert_awaited_once_with(directory, 1, ctx=ctx, interactive=True)


@pytest.mark.asyncio
async def test_memory_updater_infers_session_commit_lane_from_task_context(monkeypatch):
    submit = AsyncMock()
    monkeypatch.setattr(
        "openviking.storage.queuefs.semantic_ops.directory_refresh.enqueue_directory_refresh",
        submit,
    )
    directory = "viking://user/alice/memories/events"
    ctx = _ctx()

    with bind_task_context("task-commit", "acme", "alice", task_type="session_commit"):
        await MemoryUpdater()._submit_directory_changes({f"{directory}/a.md"}, ctx)

    submit.assert_awaited_once_with(directory, 1, ctx=ctx, interactive=True)

    submit.reset_mock()
    with bind_task_context("task-reindex", "acme", "alice", task_type="reindex"):
        await MemoryUpdater()._submit_directory_changes({f"{directory}/a.md"}, ctx)

    submit.assert_awaited_once_with(directory, 1, ctx=ctx)


def test_queue_manager_installs_dedicated_interactive_workers(monkeypatch):
    handler = SimpleNamespace(write_embedding=AsyncMock())
    monkeypatch.setattr(
        "openviking.storage.collection_schemas.TextEmbeddingHandler",
        lambda *_: handler,
    )

    class Processor:
        def __init__(self, **kwargs):
            self.kwargs = kwargs

        def set_vlm_resolver(self, _resolver):
            pass

    monkeypatch.setattr("openviking.storage.queuefs.SemanticProcessor", Processor)
    manager = QueueManager(object())

    manager.setup_standard_queues(object(), start=False)

    assert isinstance(manager._queues[QueueManager.SEMANTIC], SemanticQueue)
    assert isinstance(manager._queues[QueueManager.SEMANTIC_INTERACTIVE], SemanticQueue)
    assert isinstance(manager._queues[QueueManager.EMBEDDING], EmbeddingQueue)
    assert isinstance(manager._queues[QueueManager.EMBEDDING_INTERACTIVE], EmbeddingQueue)
    assert manager._queues[QueueManager.EMBEDDING_INTERACTIVE]._dequeue_handler is handler
    assert manager.semantic_processor is not manager.semantic_interactive_processor
    assert (
        manager._queues[QueueManager.SEMANTIC_INTERACTIVE]._dequeue_handler
        is manager.semantic_interactive_processor
    )


def test_task_queue_status_only_adds_interactive_lanes_when_present():
    legacy = TaskTracker.format_queue_status(
        WorkSummary(queues={"Semantic": QueueWorkSummary(processed=3)})
    )
    assert set(legacy) == {"Semantic", "Embedding"}

    with_interactive = TaskTracker.format_queue_status(
        WorkSummary(
            queues={
                "Semantic-Interactive": QueueWorkSummary(processed=2),
                "Embedding-Interactive": QueueWorkSummary(error_count=1),
            }
        )
    )
    assert with_interactive["Semantic-Interactive"]["processed"] == 2
    assert with_interactive["Embedding-Interactive"]["error_count"] == 1


@pytest.mark.asyncio
async def test_streaming_session_memory_update_marks_semantic_work_interactive(monkeypatch):
    from openviking.session.memory import streaming_memory_updater as streaming_module

    captured = {}

    class Updater:
        def __init__(self, **kwargs):
            captured.update(kwargs)

        async def apply_operations(self, *_args, **_kwargs):
            return object()

    async def acquire_lease(*_args, **_kwargs):
        return None

    monkeypatch.setattr(streaming_module, "MemoryUpdater", Updater)
    monkeypatch.setattr(streaming_module, "safe_get_viking_fs", lambda: SimpleNamespace())
    monkeypatch.setattr(streaming_module, "acquire_memory_operation_lease", acquire_lease)
    imports = ResolvedOperations(upsert_operations=[], delete_file_contents=[], errors=[])
    request = MemoryUpdateRequest(
        operations=imports,
        messages=[],
        ctx=_ctx(),
    )

    await StreamingMemoryUpdater()._apply_operations(
        operations=imports,
        request=request,
        messages=[],
    )

    assert captured["interactive"] is True


def test_embedding_msg_round_trip_preserves_interactive_lane():
    message = EmbeddingMsg(
        message="memory body",
        context_data={
            "uri": "viking://user/alice/memories/events/2026-12-16.md",
            "account_id": "acme",
        },
        interactive=True,
    )

    restored = EmbeddingMsg.from_dict(message.to_dict())

    assert restored.interactive is True


@pytest.mark.asyncio
async def test_vikingdb_routes_interactive_embedding_to_dedicated_lane():
    class Queue(EmbeddingQueue):
        def __init__(self):
            self.enqueue = AsyncMock()

    queues = {
        QueueManager.EMBEDDING: Queue(),
        QueueManager.EMBEDDING_INTERACTIVE: Queue(),
    }
    queue_manager = SimpleNamespace(
        EMBEDDING=QueueManager.EMBEDDING,
        EMBEDDING_INTERACTIVE=QueueManager.EMBEDDING_INTERACTIVE,
        get_queue=lambda name: queues[name],
    )
    manager = object.__new__(VikingDBManager)
    manager._queue_manager = queue_manager
    bulk = EmbeddingMsg(
        message="bulk",
        context_data={"uri": "viking://resources/a.md", "account_id": "acme"},
    )
    interactive = EmbeddingMsg(
        message="interactive",
        context_data={
            "uri": "viking://user/alice/memories/events/a.md",
            "account_id": "acme",
        },
        interactive=True,
    )

    assert await manager.enqueue_embedding_msg(bulk) is True
    assert await manager.enqueue_embedding_msg(interactive) is True

    queues[QueueManager.EMBEDDING].enqueue.assert_awaited_once_with(bulk)
    queues[QueueManager.EMBEDDING_INTERACTIVE].enqueue.assert_awaited_once_with(interactive)
