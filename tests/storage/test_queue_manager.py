# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Focused tests for QueueManager concurrency selection."""

import asyncio
import json
import os
import subprocess
import sys
import threading
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from openviking.pyagfs import AsyncAGFSClient
from openviking.service.task.domain import WorkRecoveryMode
from openviking.service.task.work_index import bind_task_context, record_enqueued_work
from openviking.storage.queuefs.named_queue import DequeueHandlerBase, NamedQueue
from openviking.storage.queuefs.process_result import ProcessResult
from openviking.storage.queuefs.queue_manager import QueueManager
from openviking.storage.queuefs.queue_middleware import QueueMiddleware
from openviking.utils.async_client_cache import LoopScopedAsyncClientCache


def test_queuefs_package_imports_in_a_clean_process(tmp_path) -> None:
    env = os.environ.copy()
    env["OPENVIKING_CONFIG_FILE"] = str(tmp_path / "missing-ov.conf")

    subprocess.run(
        [sys.executable, "-c", "from openviking.storage.queuefs import QueueManager"],
        cwd=tmp_path,
        env=env,
        check=True,
        capture_output=True,
        text=True,
    )


def test_queue_concurrency_uses_separate_configured_values() -> None:
    manager = QueueManager(
        agfs=object(),
        max_concurrent_external_parse=9,
        max_concurrent_add_resource=7,
        max_concurrent_reindex=6,
        max_concurrent_session_commit=5,
    )

    assert manager._max_concurrent_for_queue(manager.EXTERNAL_PARSE) == 9
    assert manager._max_concurrent_for_queue(manager.ADD_RESOURCE) == 7
    assert manager._max_concurrent_for_queue(manager.REINDEX) == 6
    assert manager._max_concurrent_for_queue(manager.SESSION_COMMIT) == 5
    assert manager._max_concurrent_for_queue(manager.DIRECTORY_TASK) == 1


def test_queue_worker_closes_loop_scoped_clients_before_closing_its_loop() -> None:
    cache = LoopScopedAsyncClientCache()
    stop_event = threading.Event()
    loop_closed_at_close = []

    class Client:
        async def aclose(self):
            loop_closed_at_close.append(asyncio.get_running_loop().is_closed())

    class Queue:
        name = "Test"

        async def dequeue_raw(self):
            cache.get(Client)
            stop_event.set()
            return None

        def has_dequeue_handler(self):
            return True

    QueueManager(agfs=object())._queue_worker_loop(Queue(), stop_event)

    assert loop_closed_at_close == [False]
    assert not cache.has_clients()


@pytest.mark.asyncio
@pytest.mark.parametrize("concurrency", [1, 2])
async def test_skill_shutdown_releases_lock_after_embedding_worker_exits(
    transport, monkeypatch, concurrency
):
    from openviking.service.task.store_file import FileTaskWorkStore
    from openviking.service.task.tracker import TaskTracker
    from openviking.service.task.tracker_concurrency import run_to_completion
    from openviking.storage.queuefs.semantic_executor import SemanticTreeStats
    from openviking.storage.queuefs.semantic_msg import SemanticMsg
    from openviking.storage.queuefs.semantic_processor import SemanticProcessor
    from tests.test_task_tracker import _FakeAgfs

    msg = SemanticMsg(
        uri="viking://agent/skills/demo",
        context_type="skill",
        task_id="skill-task",
        _task_work_id="semantic",
    )
    started, queued, release = threading.Event(), threading.Event(), threading.Event()
    events = []
    tracker = TaskTracker(FileTaskWorkStore(_FakeAgfs()))
    monkeypatch.setattr("openviking.service.task.tracker._instance", tracker)
    task = await tracker.create(
        "add_skill", task_id="skill-task", account_id="acc", user_id="alice"
    )
    await tracker.start(task.task_id, account_id="acc", user_id="alice")
    active_work = "active"
    queued_work = "queued"

    class Lease:
        lock = {"lease_ref": "demo"}

        async def close(self):
            events.append("lock-released")

    class Dag:
        stale = False

        def __init__(self, **kwargs):
            pass

        async def run(self, uri):
            await tracker.register_work(
                task.task_id,
                active_work,
                "Embedding",
                account_id="acc",
                user_id="alice",
            )
            await tracker.register_work(
                task.task_id,
                queued_work,
                "Embedding",
                account_id="acc",
                user_id="alice",
            )
            record_enqueued_work("Embedding", active_work)
            record_enqueued_work("Embedding", queued_work)
            queued.set()

        def get_stats(self):
            return SemanticTreeStats()

    async def write(data):
        async def finish():
            started.set()
            while not release.is_set():
                await asyncio.sleep(0.01)
            events.append("write-finished")
            await tracker.mark_work_done(
                task.task_id,
                active_work,
                account_id="acc",
                user_id="alice",
            )

        await run_to_completion(finish)
        return ProcessResult.success()

    class Queue:
        def __init__(self, name, handler):
            self.name, self.handler, self.dispatched = name, handler, False

        def has_dequeue_handler(self):
            return True

        async def dequeue_raw(self):
            if self.dispatched:
                return None
            self.dispatched = True
            return {"id": self.name, "data": msg.to_json()}

        async def process_dequeued(self, data):
            if self.name == QueueManager.SEMANTIC:
                with bind_task_context("skill-task", "acc", "alice", enqueued_work=[]):
                    return await self.handler(data)
            return await self.handler(data)

        async def ack(self, *args):
            events.append(f"ack-{self.name}")

        async def settle_dequeued(self, data, result):
            await self.ack(data)

    monkeypatch.setattr("openviking.storage.queuefs.semantic_processor.SemanticTreeExecutor", Dag)
    monkeypatch.setattr(
        SemanticProcessor, "_resolve_skill_semantic_lock", AsyncMock(return_value=Lease())
    )
    monkeypatch.setattr(
        "openviking.storage.queuefs.semantic_processor.get_viking_fs",
        lambda: SimpleNamespace(exists=AsyncMock(return_value=True)),
    )
    monkeypatch.setattr(
        "openviking.storage.collection_schemas.TextEmbeddingHandler",
        lambda *_: SimpleNamespace(),
    )
    manager = QueueManager(
        object(),
        max_concurrent_semantic=concurrency,
        max_concurrent_embedding=concurrency,
        idle_poll_interval_seconds=0.001,
    )
    manager.set_vlm_resolver(SimpleNamespace(get_vlm=AsyncMock(return_value=SimpleNamespace())))
    manager.setup_standard_queues(object(), start=False)
    semantic = manager._queues[manager.SEMANTIC]._dequeue_handler
    manager._queues = {
        manager.EMBEDDING: Queue(manager.EMBEDDING, write),
        manager.SEMANTIC: Queue(manager.SEMANTIC, semantic.on_dequeue),
    }
    manager.start()
    threads = list(manager._queue_threads.values())
    stopping = None
    try:
        async with asyncio.timeout(2):
            while not (started.is_set() and queued.is_set()):
                await asyncio.sleep(0.01)
        stopping = asyncio.create_task(asyncio.to_thread(manager.stop))
        # Cross the concurrent worker's cancellation deadline while a physical
        # write is still active: the Skill lease must remain held.
        await asyncio.sleep(5.2 if concurrency == 2 else 0.1)
        assert "lock-released" not in events
        assert not manager._embedding_worker_stopped.is_set()
        release.set()
        await asyncio.wait_for(asyncio.shield(stopping), 2)
        assert all(not thread.is_alive() for thread in threads)
        assert events.index("write-finished") < events.index("lock-released")
        assert f"ack-{manager.SEMANTIC}" not in events
        assert await tracker.has_work(task.task_id, account_id="acc", user_id="alice")
    finally:
        release.set()
        if stopping is not None:
            await stopping
        else:
            await asyncio.to_thread(manager.stop)


async def test_status_waits_for_processing_messages_from_other_workers(monkeypatch) -> None:
    client = AsyncMock()

    async def read(path: str):
        if path.endswith("/status"):
            return b'{"pending":0,"processing":1}'
        raise AssertionError(f"unexpected read: {path}")

    client.read.side_effect = read
    monkeypatch.setattr(
        "openviking.storage.queuefs.named_queue.AsyncAGFSClient",
        lambda _: client,
    )

    status = await NamedQueue(object(), "/queue", "Test").get_status()

    assert status.pending == 0
    assert status.in_progress == 1
    assert not status.is_complete


@pytest.fixture
def transport(monkeypatch):
    client = AsyncMock(spec=AsyncAGFSClient)
    client.write.return_value = "message-1"
    client.read.return_value = b"0"
    monkeypatch.setattr(
        "openviking.storage.queuefs.named_queue.AsyncAGFSClient", lambda _client: client
    )
    return client


async def test_initialized_manager_preserves_middleware_for_each_new_queue(tmp_path, monkeypatch):
    from openviking.storage.queuefs import queue_manager as queue_module
    from openviking.utils.agfs_utils import RagfsBindingConfig, create_agfs_client
    from openviking_cli.utils.config.agfs_config import AGFSConfig

    class AddQueueName(QueueMiddleware):
        async def enqueue(self, ctx, call_next):
            ctx.payload = {"queue": ctx.queue, "body": ctx.payload}
            return await call_next(ctx)

    class Replacement(QueueMiddleware):
        async def enqueue(self, ctx, call_next):
            raise AssertionError("mutating the caller's list changed the queue middleware")

    client = create_agfs_client(
        RagfsBindingConfig(agfs=AGFSConfig(path=str(tmp_path), backend="local"))
    )
    monkeypatch.setattr(queue_module, "_instance", None)
    try:
        middlewares = [AddQueueName()]
        initialized = queue_module.init_queue_manager(client, middlewares=middlewares)
        manager = queue_module.get_queue_manager()
        assert manager is initialized

        original = manager.get_queue("original", allow_create=True)
        middlewares[:] = [Replacement()]
        future = manager.get_queue("future", allow_create=True)

        for name, queue in [("original", original), ("future", future)]:
            await queue.enqueue("payload")
            message = await queue.dequeue_raw()
            assert message is not None
            assert json.loads(message["data"]) == {"queue": name, "body": "payload"}
            await queue.ack(message["id"], message)
            assert (await queue.get_status()).is_complete
    finally:
        client.close()


@pytest.mark.parametrize("fail", [False, True])
async def test_concurrent_worker_uses_process_and_ack_middleware(transport, fail):
    events = []
    stop = threading.Event()

    class Recorder(QueueMiddleware):
        async def process(self, ctx, call_next):
            events.append("process")
            return await call_next(ctx)

        async def ack(self, ctx, call_next):
            events.append("ack")
            return await call_next(ctx)

    class Handler(DequeueHandlerBase):
        async def on_dequeue(self, data):
            stop.set()
            if fail:
                raise RuntimeError("worker failure")
            return ProcessResult.success(data)

    manager = QueueManager(object(), middlewares=[Recorder()])
    queue = manager.get_queue("Test", dequeue_handler=Handler(), allow_create=True)
    reads = [b'{"id":"message-1","data":"{}"}']

    async def read(path):
        return reads.pop(0) if reads else b"{}"

    transport.read.side_effect = read
    await manager._worker_async_concurrent(queue, stop, 2)
    assert queue._processed == (not fail)
    assert queue._error_count == fail
    assert events == (["process"] if fail else ["process", "ack"])
    if fail:
        transport.write.assert_not_awaited()
    else:
        transport.write.assert_awaited_once_with("/queue/Test/ack", b"message-1")


async def test_worker_stops_during_idle_wait_after_claim_miss():
    waiting = threading.Event()
    manager = QueueManager(object(), max_concurrent_external_task=1, idle_poll_interval_seconds=60)

    def dequeue():
        waiting.set()
        return None

    queue = SimpleNamespace(
        name=manager.EXTERNAL_TASK,
        has_dequeue_handler=lambda: True,
        size=AsyncMock(side_effect=AssertionError("Worker must claim without checking size")),
        dequeue_raw=AsyncMock(side_effect=dequeue),
    )
    manager._start_queue_worker(queue)
    try:
        assert await asyncio.to_thread(waiting.wait, 2)
    finally:
        await asyncio.wait_for(asyncio.to_thread(manager.stop_workers), 2)
    queue.dequeue_raw.assert_awaited_once()
    queue.size.assert_not_called()


async def test_bootstrap_restores_legacy_messages_into_store(transport):
    manager = QueueManager(object())
    manager.get_queue("Test", allow_create=True)
    message = {
        "id": "legacy-message",
        "data": json.dumps({"task_id": "task", "account_id": "account", "user_id": "user"}),
    }
    transport.read.return_value = json.dumps([message]).encode()
    restored_work = []

    class Tracker:
        work_recovery_mode = WorkRecoveryMode.QUEUE_SNAPSHOT

        async def reconcile_delivery(self, task_id, work_id, queue_name, *, account_id, user_id):
            restored_work.append((task_id, work_id, queue_name, account_id, user_id))

        async def restore_work_tasks(self, owners):
            assert owners == {"task": ("account", "user")}
            return ["restored"]

    assert await manager.prepare_task_tracking(Tracker()) == ["restored"]
    assert restored_work == [("task", "queuefs:legacy-message", "Test", "account", "user")]


async def test_bootstrap_restores_task_owner_from_cross_user_child_work(transport):
    manager = QueueManager(object())
    manager.get_queue("Test", allow_create=True)
    message = {
        "id": "cross-user-child",
        "data": json.dumps(
            {
                "task_id": "task",
                "_task_work_id": "work",
                "account_id": "account",
                "user_id": "content-owner",
                "_task_account_id": "account",
                "_task_user_id": "task-owner",
            }
        ),
    }
    transport.read.return_value = json.dumps([message]).encode()
    restored_work = []

    class Tracker:
        work_recovery_mode = WorkRecoveryMode.QUEUE_SNAPSHOT

        async def reconcile_delivery(self, task_id, work_id, queue_name, *, account_id, user_id):
            restored_work.append((task_id, work_id, queue_name, account_id, user_id))

        async def restore_work_tasks(self, owners):
            assert owners == {"task": ("account", "task-owner")}
            return ["restored"]

    assert await manager.prepare_task_tracking(Tracker()) == ["restored"]
    assert restored_work == [("task", "work", "Test", "account", "task-owner")]


async def test_durable_store_bootstrap_settles_work_without_queue_message(tmp_path, transport):
    from openviking.service.task.domain import TaskStatus, WorkState
    from openviking.service.task.store_sqlite import SQLiteTaskWorkStore
    from openviking.service.task.tracker import TaskTracker

    owner = {"account_id": "account", "user_id": "user"}
    manager = QueueManager(object())
    manager._orphan_work_grace_seconds = 0.0
    manager.get_queue(manager.EMBEDDING, allow_create=True)
    tracker = TaskTracker(SQLiteTaskWorkStore(params={"path": str(tmp_path / "tasks.db")}))
    try:
        await tracker.load()
        task = await tracker.create("add_resource", task_id="task-1", **owner)
        await tracker.start(task.task_id, **owner)
        await tracker.register_work("task-1", "orphan-work", manager.EMBEDDING, **owner)
        await tracker.register_work("task-1", "queued-work", manager.EMBEDDING, **owner)
        await tracker.register_work("task-1", "inline-work", "Inline", **owner)
        transport.read.return_value = json.dumps(
            [
                {
                    "id": "message-1",
                    "data": json.dumps(
                        {
                            "task_id": "task-1",
                            "_task_work_id": "queued-work",
                            "_task_account_id": "account",
                            "_task_user_id": "user",
                        }
                    ),
                }
            ]
        ).encode()

        assert await manager.prepare_task_tracking(tracker) == []

        assert await tracker.get_work_state("task-1", "orphan-work", **owner) is WorkState.FAILED
        works = await tracker._store.get_works(
            "task-1", ["orphan-work"], account_id="account", user_id="user"
        )
        assert "missing during startup recovery" in (works["orphan-work"].error or "")
        assert await tracker.get_work_state("task-1", "queued-work", **owner) is WorkState.PENDING
        assert await tracker.get_work_state("task-1", "inline-work", **owner) is WorkState.PENDING
        current = await tracker.get("task-1", **owner)
        assert current is not None and current.status is TaskStatus.RUNNING
    finally:
        await tracker.close()


async def test_durable_store_bootstrap_defers_young_orphan_work(tmp_path, transport):
    from openviking.service.task.domain import TaskStatus, WorkState
    from openviking.service.task.store_sqlite import SQLiteTaskWorkStore
    from openviking.service.task.tracker import TaskTracker

    owner = {"account_id": "account", "user_id": "user"}
    manager = QueueManager(object())
    manager._orphan_work_grace_seconds = 0.05
    manager.get_queue(manager.EMBEDDING, allow_create=True)
    tracker = TaskTracker(SQLiteTaskWorkStore(params={"path": str(tmp_path / "tasks.db")}))
    try:
        await tracker.load()
        task = await tracker.create("add_resource", task_id="task-1", **owner)
        await tracker.start(task.task_id, **owner)
        await tracker.register_work("task-1", "orphan-work", manager.EMBEDDING, **owner)
        transport.read.return_value = b"[]"

        assert await manager.prepare_task_tracking(tracker) == []
        assert await tracker.get_work_state("task-1", "orphan-work", **owner) is WorkState.PENDING

        reconcile_task = manager._orphan_reconcile_task
        assert reconcile_task is not None
        await asyncio.wait_for(reconcile_task, timeout=5)

        assert await tracker.get_work_state("task-1", "orphan-work", **owner) is WorkState.FAILED
        current = await tracker.get("task-1", **owner)
        assert current is not None and current.status is TaskStatus.FAILED
        assert "missing during startup recovery" in (current.error or "")
    finally:
        await tracker.close()


async def test_durable_store_bootstrap_fails_orphan_work_instead_of_reporting_success(
    tmp_path, transport
):
    from openviking.service.task.domain import TaskPatch, TaskStatus, WorkState
    from openviking.service.task.store_sqlite import SQLiteTaskWorkStore
    from openviking.service.task.tracker import TaskTracker

    owner = {"account_id": "account", "user_id": "user"}
    manager = QueueManager(object())
    manager._orphan_work_grace_seconds = 0.0
    manager.get_queue(manager.EMBEDDING, allow_create=True)
    tracker = TaskTracker(SQLiteTaskWorkStore(params={"path": str(tmp_path / "tasks.db")}))
    try:
        await tracker.load()
        task = await tracker.create("add_resource", task_id="task-1", **owner)
        await tracker.start(task.task_id, **owner)
        # The import persisted its result before the embedding child finished.
        await tracker.patch_task("task-1", TaskPatch(result={"vector_status": "queued"}), **owner)
        await tracker.register_work("task-1", "orphan-work", manager.EMBEDDING, **owner)
        transport.read.return_value = b"[]"

        assert await manager.prepare_task_tracking(tracker) == []

        assert await tracker.get_work_state("task-1", "orphan-work", **owner) is WorkState.FAILED
        current = await tracker.get("task-1", **owner)
        assert current is not None and current.status is TaskStatus.FAILED
        assert "missing during startup recovery" in (current.error or "")
        assert current.result is not None
        assert current.result["vector_status"] == "failed"
    finally:
        await tracker.close()


async def test_durable_store_bootstrap_snapshot_error_preserves_work(tmp_path, transport):
    from openviking.service.task.domain import WorkState
    from openviking.service.task.store_sqlite import SQLiteTaskWorkStore
    from openviking.service.task.tracker import TaskTracker

    owner = {"account_id": "account", "user_id": "user"}
    manager = QueueManager(object())
    manager._orphan_work_grace_seconds = 0.0
    manager.get_queue(manager.EMBEDDING, allow_create=True)
    tracker = TaskTracker(SQLiteTaskWorkStore(params={"path": str(tmp_path / "tasks.db")}))
    try:
        await tracker.load()
        task = await tracker.create("add_resource", task_id="task-1", **owner)
        await tracker.start(task.task_id, **owner)
        await tracker.register_work("task-1", "orphan-work", manager.EMBEDDING, **owner)
        transport.read.side_effect = ConnectionError("queuefs unavailable")

        assert await manager.prepare_task_tracking(tracker) == []

        assert await tracker.get_work_state("task-1", "orphan-work", **owner) is WorkState.PENDING
        assert manager._orphan_reconcile_task is None
    finally:
        await tracker.close()


async def test_durable_store_bootstrap_skips_snapshot_reads_when_reconciliation_skipped(
    tmp_path, transport
):
    from openviking.service.task.domain import WorkState
    from openviking.service.task.store_sqlite import SQLiteTaskWorkStore
    from openviking.service.task.tracker import TaskTracker

    owner = {"account_id": "account", "user_id": "user"}
    transport.read.side_effect = AssertionError("snapshot must not be read")

    worker_manager = QueueManager(object(), mount_point="/queue/worker-1")
    worker_manager.get_queue(worker_manager.EMBEDDING, allow_create=True)
    tracker = TaskTracker(SQLiteTaskWorkStore(params={"path": str(tmp_path / "tasks.db")}))
    try:
        await tracker.load()
        task = await tracker.create("add_resource", task_id="task-1", **owner)
        await tracker.start(task.task_id, **owner)
        await tracker.register_work("task-1", "orphan-work", worker_manager.EMBEDDING, **owner)

        assert await worker_manager.prepare_task_tracking(tracker) == []
        assert await tracker.get_work_state("task-1", "orphan-work", **owner) is WorkState.PENDING

        class StoreWithoutListOpenWorks:
            work_recovery_mode = WorkRecoveryMode.DURABLE_STORE

        root_manager = QueueManager(object())
        root_manager.get_queue(root_manager.EMBEDDING, allow_create=True)
        no_list_tracker = TaskTracker(StoreWithoutListOpenWorks())
        assert await root_manager.prepare_task_tracking(no_list_tracker) == []
        assert root_manager._orphan_reconcile_task is None
    finally:
        await tracker.close()


async def test_durable_store_bootstrap_defers_work_created_after_its_queue_snapshot(
    tmp_path, transport
):
    from openviking.service.task.domain import WorkState
    from openviking.service.task.store_sqlite import SQLiteTaskWorkStore
    from openviking.service.task.tracker import TaskTracker

    owner = {"account_id": "account", "user_id": "user"}
    manager = QueueManager(object())
    manager._orphan_work_grace_seconds = 0.05
    manager.get_queue("QueueA", allow_create=True)
    manager.get_queue("QueueB", allow_create=True)
    tracker = TaskTracker(SQLiteTaskWorkStore(params={"path": str(tmp_path / "tasks.db")}))
    late_message = {
        "id": "late-message",
        "data": json.dumps(
            {
                "task_id": "task-1",
                "_task_work_id": "late-work",
                "_task_account_id": "account",
                "_task_user_id": "user",
            }
        ),
    }
    try:
        await tracker.load()
        task = await tracker.create("add_resource", task_id="task-1", **owner)
        await tracker.start(task.task_id, **owner)
        queue_a_reads = 0

        async def read(path: str):
            nonlocal queue_a_reads
            if path.endswith("/QueueA/messages"):
                queue_a_reads += 1
                # The first snapshot runs before the other process commits its
                # message; the deferred scan sees the committed delivery.
                return b"[]" if queue_a_reads == 1 else json.dumps([late_message]).encode()
            if path.endswith("/QueueB/messages"):
                # Another process registers and enqueues a new Work while the
                # remaining queues are still being scanned (slow scan).
                await tracker.register_work("task-1", "late-work", "QueueA", **owner)
                await asyncio.sleep(0.1)
                return b"[]"
            raise AssertionError(f"unexpected read: {path}")

        transport.read.side_effect = read

        assert await manager.prepare_task_tracking(tracker) == []
        assert await tracker.get_work_state("task-1", "late-work", **owner) is WorkState.PENDING

        reconcile_task = manager._orphan_reconcile_task
        assert reconcile_task is not None
        await asyncio.wait_for(reconcile_task, timeout=5)

        # The committed message was found by the deferred scan, so the Work is
        # preserved instead of being failed by the stale snapshot.
        assert await tracker.get_work_state("task-1", "late-work", **owner) is WorkState.PENDING
        assert queue_a_reads == 2
    finally:
        await tracker.close()
