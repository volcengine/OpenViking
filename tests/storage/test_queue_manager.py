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


class _InMemoryQueueTransport:
    """Thread-safe in-memory AsyncAGFSClient double for QueueManager integration tests."""

    def __init__(self, *, poll_milestone: int | None = None):
        self._lock = threading.Lock()
        self._next_id = 0
        self._pending: list[tuple[str, str, str | None]] = []
        self._processing: dict[str, tuple[str, str | None]] = {}
        self._active_serial_keys: set[str] = set()
        self._poll_milestone = poll_milestone
        self.dequeue_polls = 0
        self.first_poll = threading.Event()
        self.milestone_reached = threading.Event()
        self.acked_ids: list[str] = []
        self.retried_ids: list[str] = []
        self.ack_times: dict[str, float] = {}
        self.retry_times: dict[str, float] = {}
        self._ack_events: dict[int, threading.Event] = {}

    def wait_for_acks(self, count: int) -> threading.Event:
        with self._lock:
            event = self._ack_events.setdefault(count, threading.Event())
            if len(self.acked_ids) >= count:
                event.set()
            return event

    async def mkdir(self, path: str) -> None:
        return None

    async def write(self, path: str, data: bytes) -> str:
        import struct
        import time
        from uuid import UUID

        with self._lock:
            if path.endswith("/enqueue"):
                self._next_id += 1
                msg_id = f"msg-{self._next_id}"
                self._pending.append((msg_id, data.decode("utf-8"), None))
                return msg_id
            if path.endswith("/enqueue_ext"):
                magic, _ver, _flags, header_len, raw_uuid = struct.unpack("!4sHHI16s", data[:28])
                assert magic == b"QFSE"
                msg_id = str(UUID(bytes=raw_uuid))
                serial_key = None
                cursor = 28
                while cursor < header_len:
                    kind, _tlv_ver, length = struct.unpack("!HHI", data[cursor : cursor + 8])
                    cursor += 8
                    value = data[cursor : cursor + length].decode("utf-8")
                    cursor += length
                    if kind == 3:
                        serial_key = value
                payload_text = data[header_len:].decode("utf-8")
                self._pending.append((msg_id, payload_text, serial_key))
                return msg_id
            if path.endswith("/ack"):
                msg_id = data.decode("utf-8")
                entry = self._processing.pop(msg_id, None)
                if entry is not None and entry[1] is not None:
                    self._active_serial_keys.discard(entry[1])
                self.acked_ids.append(msg_id)
                self.ack_times[msg_id] = time.monotonic()
                for target, event in self._ack_events.items():
                    if len(self.acked_ids) >= target:
                        event.set()
                return ""
            if path.endswith("/retry"):
                msg_id = data.decode("utf-8")
                entry = self._processing.pop(msg_id, None)
                if entry is not None:
                    payload_text, serial_key = entry
                    if serial_key is not None:
                        self._active_serial_keys.discard(serial_key)
                    self._pending.insert(0, (msg_id, payload_text, serial_key))
                self.retried_ids.append(msg_id)
                self.retry_times[msg_id] = time.monotonic()
                return ""
            raise AssertionError(f"Unexpected write path: {path}")

    async def read(self, path: str) -> bytes:
        if path.endswith("/size"):
            raise AssertionError("Worker must claim without checking size")
        if not path.endswith("/dequeue"):
            raise AssertionError(f"Unexpected read path: {path}")
        with self._lock:
            self.dequeue_polls += 1
            self.first_poll.set()
            if self._poll_milestone is not None and self.dequeue_polls >= self._poll_milestone:
                self.milestone_reached.set()
            for idx, (msg_id, payload_text, serial_key) in enumerate(self._pending):
                if serial_key is not None and serial_key in self._active_serial_keys:
                    continue
                self._pending.pop(idx)
                self._processing[msg_id] = (payload_text, serial_key)
                if serial_key is not None:
                    self._active_serial_keys.add(serial_key)
                return json.dumps({"id": msg_id, "data": payload_text}).encode("utf-8")
            return b"{}"


@pytest.mark.parametrize("max_concurrent", [1, 2])
async def test_queue_worker_backs_off_when_idle_and_wakes_on_real_enqueue(
    monkeypatch, max_concurrent: int
):
    import time

    fake_transport = _InMemoryQueueTransport()
    monkeypatch.setattr(
        "openviking.storage.queuefs.named_queue.AsyncAGFSClient",
        lambda _client: fake_transport,
    )
    handled: list[dict] = []

    class Handler(DequeueHandlerBase):
        async def on_dequeue(self, data):
            handled.append(json.loads(data["data"]))
            return ProcessResult.success(data)

    manager = QueueManager(
        agfs=object(),
        max_concurrent_external_task=max_concurrent,
        idle_poll_interval_seconds=0.02,
        max_idle_poll_interval_seconds=1.2,
    )
    queue = manager.get_queue(
        manager.EXTERNAL_TASK,
        dequeue_handler=Handler(),
        allow_create=True,
    )
    acked = fake_transport.wait_for_acks(1)
    manager.start()
    try:
        assert await asyncio.to_thread(fake_transport.first_poll.wait, 1.0)
        # Constant 0.02s polling would do ~17 polls over 0.35s;
        # exponential backoff (0.02 -> 0.04 -> 0.08 -> 0.16 -> 0.32) does far fewer.
        await asyncio.sleep(0.35)
        assert fake_transport.dequeue_polls <= 8

        # Real enqueue() triggers _WakeupQueueMiddleware -> notify_queue and settles via ack().
        t0 = time.monotonic()
        receipt = await queue.enqueue({"seq": 1})
        assert await asyncio.to_thread(acked.wait, 0.5)
        assert time.monotonic() - t0 < 0.3
        assert fake_transport.acked_ids == [str(receipt)]
        assert handled == [{"seq": 1}]
        assert queue._processed == 1
        assert queue._error_count == 0
    finally:
        await asyncio.wait_for(asyncio.to_thread(manager.stop_workers), 2.0)


async def test_queue_worker_keeps_fixed_poll_interval_when_backoff_cap_omitted(monkeypatch):
    fake_transport = _InMemoryQueueTransport()
    monkeypatch.setattr(
        "openviking.storage.queuefs.named_queue.AsyncAGFSClient",
        lambda _client: fake_transport,
    )

    class Handler(DequeueHandlerBase):
        async def on_dequeue(self, data):
            return ProcessResult.success(data)

    manager = QueueManager(
        agfs=object(),
        max_concurrent_external_task=1,
        idle_poll_interval_seconds=0.02,
    )
    assert manager._max_idle_poll_interval_seconds == 0.02
    manager.get_queue(manager.EXTERNAL_TASK, dequeue_handler=Handler(), allow_create=True)
    manager.start()
    try:
        assert await asyncio.to_thread(fake_transport.first_poll.wait, 1.0)
        await asyncio.sleep(0.25)
        assert fake_transport.dequeue_polls >= 6
    finally:
        await asyncio.wait_for(asyncio.to_thread(manager.stop_workers), 2.0)


async def test_concurrent_worker_wakes_immediately_on_serial_key_release(monkeypatch):
    import time

    # Poll 1 claims msg1; polls 2..5 miss and sleep 0.04, 0.08, 0.16, 0.32;
    # poll 6 misses and enters a ~0.64s backed-off idle sleep.
    fake_transport = _InMemoryQueueTransport(poll_milestone=6)
    monkeypatch.setattr(
        "openviking.storage.queuefs.named_queue.AsyncAGFSClient",
        lambda _client: fake_transport,
    )
    first_started = threading.Event()
    release_first = threading.Event()
    second_claimed_at: list[float] = []

    class Handler(DequeueHandlerBase):
        async def on_dequeue(self, data):
            payload = json.loads(data["data"])
            if payload["seq"] == 1:
                first_started.set()
                await asyncio.to_thread(release_first.wait, 5.0)
            else:
                second_claimed_at.append(time.monotonic())
            return ProcessResult.success(data)

    manager = QueueManager(
        agfs=object(),
        max_concurrent_external_task=2,
        idle_poll_interval_seconds=0.04,
        max_idle_poll_interval_seconds=2.0,
    )
    queue = manager.get_queue(
        manager.EXTERNAL_TASK,
        dequeue_handler=Handler(),
        allow_create=True,
    )
    msg1 = await queue.enqueue({"seq": 1}, serial_key="same-key")
    msg2 = await queue.enqueue({"seq": 2}, serial_key="same-key")
    both_acked = fake_transport.wait_for_acks(2)
    manager.start()
    try:
        assert await asyncio.to_thread(first_started.wait, 1.0)
        assert await asyncio.to_thread(fake_transport.milestone_reached.wait, 2.0)
        await asyncio.sleep(0.03)

        release_first.set()
        assert await asyncio.to_thread(both_acked.wait, 1.0)
        assert len(second_claimed_at) == 1
        assert second_claimed_at[0] - fake_transport.ack_times[str(msg1)] < 0.25
        assert fake_transport.acked_ids == [str(msg1), str(msg2)]
        assert queue._processed == 2
        assert queue._error_count == 0
    finally:
        release_first.set()
        await asyncio.wait_for(asyncio.to_thread(manager.stop_workers), 2.0)


async def test_concurrent_worker_wakes_immediately_after_native_retry(monkeypatch):
    import time

    fake_transport = _InMemoryQueueTransport()
    monkeypatch.setattr(
        "openviking.storage.queuefs.named_queue.AsyncAGFSClient",
        lambda _client: fake_transport,
    )
    attempts = 0
    second_attempt_at: list[float] = []

    class Handler(DequeueHandlerBase):
        async def on_dequeue(self, data):
            nonlocal attempts
            attempts += 1
            if attempts == 1:
                return ProcessResult.retry()
            second_attempt_at.append(time.monotonic())
            return ProcessResult.success(data)

    # During settle_dequeued's 1.0s native retry sleep, empty polls back off
    # (0.05 + 0.10 + 0.20 + 0.40 = 0.75s) into a ~0.80s wait ending at ~1.4-1.7s.
    manager = QueueManager(
        agfs=object(),
        max_concurrent_external_task=2,
        idle_poll_interval_seconds=0.05,
        max_idle_poll_interval_seconds=2.0,
    )
    queue = manager.get_queue(
        manager.EXTERNAL_TASK,
        dequeue_handler=Handler(),
        allow_create=True,
    )
    msg1 = await queue.enqueue({"seq": 1})
    acked = fake_transport.wait_for_acks(1)
    manager.start()
    try:
        assert await asyncio.to_thread(acked.wait, 2.5)
        assert fake_transport.retried_ids == [str(msg1)]
        assert fake_transport.acked_ids == [str(msg1)]
        assert len(second_attempt_at) == 1
        assert second_attempt_at[0] - fake_transport.retry_times[str(msg1)] < 0.25
        assert queue._requeue_count == 1
        assert queue._processed == 2
        assert queue._error_count == 0
    finally:
        await asyncio.wait_for(asyncio.to_thread(manager.stop_workers), 2.0)


@pytest.mark.parametrize(
    ("base", "cap"),
    [
        (0, None),
        (-0.1, None),
        (float("inf"), None),
        (float("nan"), None),
        (0.5, 0.2),
        (0.5, 0),
        (0.5, -1),
        (0.5, float("inf")),
        (0.5, float("nan")),
    ],
)
def test_queue_manager_rejects_invalid_idle_poll_bounds(base, cap):
    with pytest.raises(ValueError):
        QueueManager(
            agfs=object(),
            idle_poll_interval_seconds=base,
            max_idle_poll_interval_seconds=cap,
        )


@pytest.mark.asyncio
async def test_wakeup_middleware_notifies_only_after_commit():
    from openviking.storage.queuefs.queue_manager import _WakeupQueueMiddleware
    from openviking.storage.queuefs.queue_middleware import EnqueueContext

    notified: list[str] = []
    middleware = _WakeupQueueMiddleware(notified.append)

    committed_ctx = EnqueueContext(queue="Embedding", payload={"k": "v"})

    async def commit_next(ctx):
        ctx.committed = True
        return "msg-123"

    msg_id = await middleware.enqueue(committed_ctx, commit_next)
    assert msg_id == "msg-123"
    assert notified == ["Embedding"]

    uncommitted_ctx = EnqueueContext(queue="Embedding", payload={"k": "v"})

    async def short_circuit_next(_ctx):
        return "msg-ignored"

    await middleware.enqueue(uncommitted_ctx, short_circuit_next)
    assert notified == ["Embedding"]
