# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Session-commit semantic work uses its own interactive queue lane."""

from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from openviking.server.identity import RequestContext, Role
from openviking.session.memory.dataclass import ResolvedOperations
from openviking.session.memory.memory_updater import MemoryUpdater
from openviking.session.memory.streaming_memory_updater import (
    MemoryUpdateRequest,
    StreamingMemoryUpdater,
)
from openviking.storage.queuefs.queue_manager import QueueManager
from openviking.storage.queuefs.semantic_msg import SemanticMsg
from openviking.storage.queuefs.semantic_ops.directory_refresh import enqueue_directory_refresh
from openviking.storage.queuefs.semantic_ops.freshness_policy import (
    FreshnessAction,
    FreshnessDecision,
)
from openviking.storage.queuefs.semantic_processor import SemanticProcessor
from openviking.storage.queuefs.semantic_queue import SemanticQueue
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

    interactive = queues[QueueManager.SEMANTIC_INTERACTIVE].messages
    bulk = queues[QueueManager.SEMANTIC].messages
    assert len(interactive) == len(bulk) == 1
    assert interactive[0].interactive is True
    assert bulk[0].interactive is False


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


def test_queue_manager_installs_dedicated_interactive_semantic_worker(monkeypatch):
    monkeypatch.setattr(
        "openviking.storage.collection_schemas.TextEmbeddingHandler",
        lambda *_: SimpleNamespace(write_embedding=AsyncMock()),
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
    assert manager.semantic_processor is not manager.semantic_interactive_processor
    assert (
        manager._queues[QueueManager.SEMANTIC_INTERACTIVE]._dequeue_handler
        is manager.semantic_interactive_processor
    )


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
