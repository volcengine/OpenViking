# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Focused tests for QueueManager concurrency selection."""

import asyncio
import json
import os
import subprocess
import sys
import threading
import uuid
from contextlib import ExitStack
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock, call

import pytest

from openviking.pyagfs import AsyncAGFSClient, get_binding_client
from openviking.service.task_domain import WorkRecoveryMode
from openviking.service.task_work_index import bind_task_context, record_enqueued_work
from openviking.storage.queuefs import queue_manager as queue_module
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


def test_queue_worker_closes_loop_scoped_clients_before_closing_its_loop(transport) -> None:
    cache = LoopScopedAsyncClientCache()
    stop_event = threading.Event()
    loop_closed_at_close: list[bool] = []

    class Client:
        async def aclose(self):
            loop_closed_at_close.append(asyncio.get_running_loop().is_closed())

    async def read(path):
        assert path == "/queue/Test/status"
        cache.get(Client)
        stop_event.set()
        return b'{"pending":0,"processing":0}'

    transport.read.side_effect = read
    manager = QueueManager(agfs=object())
    queue = manager.get_queue(
        "Test", dequeue_handler=Mock(spec=DequeueHandlerBase), allow_create=True
    )
    manager._queue_worker_loop(queue, stop_event)

    assert loop_closed_at_close == [False]
    assert not cache.has_clients()


@pytest.mark.asyncio
@pytest.mark.parametrize("concurrency", [1, 2])
async def test_skill_shutdown_releases_lock_after_embedding_worker_exits(
    transport, monkeypatch, concurrency
):
    from openviking.service.task_store import PersistentTaskStore
    from openviking.service.task_tracker import TaskTracker
    from openviking.service.task_tracker_concurrency import run_to_completion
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
    events: list[str] = []
    tracker = TaskTracker(PersistentTaskStore(_FakeAgfs()))
    monkeypatch.setattr("openviking.service.task_tracker._instance", tracker)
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

    async def process_embedding(data):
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

    messages = {
        name: json.dumps({"id": name, "data": msg.to_json()}).encode()
        for name in (QueueManager.EMBEDDING, QueueManager.SEMANTIC)
    }

    async def read(path):
        name, operation = path.rsplit("/", 2)[-2:]
        if operation == "status":
            return b'{"pending":%d,"processing":0}' % (name in messages)
        assert operation == "dequeue"
        return messages.pop(name, b"{}")

    async def ack(path, payload):
        assert path.endswith("/ack")
        events.append(f"ack-{payload.decode()}")

    transport.read.side_effect = read
    transport.write.side_effect = ack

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
        lambda *_: SimpleNamespace(write_embedding=AsyncMock()),
    )
    manager = QueueManager(
        object(), max_concurrent_semantic=concurrency, max_concurrent_embedding=concurrency
    )
    manager._poll_interval = 0.001
    manager.set_vlm_resolver(SimpleNamespace(get_vlm=AsyncMock(return_value=SimpleNamespace())))
    manager.setup_standard_queues(object(), start=False)
    embedding_queue = manager.get_queue(manager.EMBEDDING)
    semantic_queue = manager.get_queue(manager.SEMANTIC)
    semantic = semantic_queue._dequeue_handler
    assert semantic is not None

    async def process_semantic(data):
        with bind_task_context("skill-task", "acc", "alice", enqueued_work=[]):
            return await semantic.on_dequeue(data)

    monkeypatch.setattr(embedding_queue, "process_dequeued", process_embedding)
    monkeypatch.setattr(semantic_queue, "process_dequeued", process_semantic)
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
        assert (f"ack-{manager.EMBEDDING}" in events) == (concurrency == 1)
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


@pytest.mark.parametrize("queue_name", [QueueManager.DATA_CLEANUP, QueueManager.PACK])
async def test_serial_worker_recovers_expired_postgres_delivery(queue_name, monkeypatch):
    dsn = os.environ.get("OV_TEST_PG_DSN")
    if not dsn:
        pytest.skip("set OV_TEST_PG_DSN to a disposable database with the QueueFS schema")
    import psycopg

    namespace = f"queue-manager-{uuid.uuid4().hex}"
    config = {
        "backend": "postgres",
        "service_name": namespace,
        "postgres_dsn_env": "OV_TEST_PG_DSN",
    }
    client_type, _ = get_binding_client()
    received: list[str] = []

    class Handler(DequeueHandlerBase):
        async def on_dequeue(self, data):
            received.append(data["id"])
            return ProcessResult.success()

    with psycopg.connect(dsn, autocommit=True) as db, ExitStack() as cleanup:
        cleanup.callback(
            db.execute, "DELETE FROM public.ov_queuefs_workers WHERE namespace = %s", (namespace,)
        )
        cleanup.callback(
            db.execute, "DELETE FROM public.ov_queuefs_queues WHERE namespace = %s", (namespace,)
        )
        previous = client_type()
        cleanup.callback(previous.close)
        previous.mount("queuefs", "/queue", config)
        replacement = client_type()
        cleanup.callback(replacement.close)
        replacement.mount("queuefs", "/queue", config)

        previous_queue = NamedQueue(previous, "/queue", queue_name)
        await previous_queue.enqueue("{}")
        delivery = await previous_queue.dequeue_raw()
        assert delivery is not None
        message_id = delivery["id"]
        status = await previous_queue.get_status()
        assert (status.pending, status.in_progress) == (0, 1)

        manager = QueueManager(replacement)
        cleanup.callback(manager.stop)
        queue = manager.get_queue(queue_name, dequeue_handler=Handler(), allow_create=True)
        first_poll = threading.Event()
        first_poll_reads: list[tuple[str, bytes]] = []
        read = queue._async_agfs.read

        async def observe_read(path):
            value = await read(path)
            if not first_poll.is_set():
                first_poll_reads.append((path, value))
                if path.endswith("/dequeue"):
                    first_poll.set()
            return value

        monkeypatch.setattr(queue._async_agfs, "read", observe_read)
        manager.start()
        assert await asyncio.to_thread(first_poll.wait, 3), "the replacement worker never polled"
        assert received == []
        status = await queue.get_status()
        assert (status.pending, status.in_progress) == (0, 1)

        updated = db.execute(
            """
            UPDATE public.ov_queuefs_workers AS worker
            SET lease_expires_at = clock_timestamp() - interval '1 second'
            FROM public.ov_queuefs_messages AS message
            WHERE worker.namespace = message.namespace AND worker.owner = message.owner
              AND message.namespace = %s AND message.queue_name = %s AND message.message_id = %s
              AND worker.lease_expires_at > clock_timestamp()
            """,
            (namespace, queue_name, message_id),
        )
        assert updated.rowcount == 1

        async def wait_for_ack():
            while not (await queue.get_status()).is_complete:
                await asyncio.sleep(0.01)

        try:
            await asyncio.wait_for(wait_for_ack(), timeout=3)
        except asyncio.TimeoutError:
            pytest.fail(f"Expired delivery was not ACKed after first poll {first_poll_reads}")
        assert [(path, json.loads(value)) for path, value in first_poll_reads] == [
            (f"/queue/{queue_name}/status", {"pending": 0, "processing": 1}),
            (f"/queue/{queue_name}/dequeue", {}),
        ]

    assert received == [message_id]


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
        RagfsBindingConfig(agfs=AGFSConfig(path=str(tmp_path), backend="memory"))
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


@pytest.mark.parametrize(
    "mode", ["idle", "empty_claim", "handlerless", "status_error", "claim_error"]
)
def test_serial_worker_waits_between_empty_polls(transport, mode, caplog, monkeypatch):
    manager = QueueManager(object())
    stop = Mock(spec=threading.Event)
    stop.is_set.side_effect = [False, False, False, False, True]
    events: list[str] = []
    delivery = b'{"id":"message-1","data":"{}"}'
    read_attempts = 0

    class Handler(DequeueHandlerBase):
        async def on_dequeue(self, data):
            events.append(data["id"])
            return ProcessResult.success()

    handler = None if mode == "handlerless" else Handler()
    queue = manager.get_queue("Test", dequeue_handler=handler, allow_create=True)

    async def read(path):
        nonlocal read_attempts
        events.append(path)
        operation = path.rsplit("/", 1)[-1]
        if (mode, operation) in {("status_error", "status"), ("claim_error", "dequeue")}:
            read_attempts += 1
            if read_attempts <= 3:
                raise OSError("queue read failed")
        if operation == "status":
            return b'{"pending":0,"processing":%d}' % (mode != "idle")
        if mode in {"status_error", "claim_error"}:
            return delivery
        return b"{}"

    def wait(interval):
        assert interval == manager._poll_interval
        events.append("wait")

    transport.read.side_effect = read
    stop.wait.side_effect = wait
    logger = queue_module.logger
    monkeypatch.setattr(logger, "handlers", [*logger.handlers, caplog.handler])
    with caplog.at_level("INFO", logger=logger.name):
        manager._queue_worker_loop(queue, stop)

    failures = [record for record in caplog.records if record.name == logger.name]
    status, claim = "/queue/Test/status", "/queue/Test/dequeue"
    if mode in {"status_error", "claim_error"}:
        assert len(failures) == 1
        assert failures[0].levelname == "INFO"
        assert "OSError" in failures[0].getMessage()
        failed_poll = [status] if mode == "status_error" else [status, claim]
        assert events == [*([*failed_poll, "wait"] * 3), status, claim, "message-1"]
        transport.write.assert_awaited_once_with("/queue/Test/ack", b"message-1")
    else:
        assert failures == []
        expected_poll = {
            "idle": [status, "wait"],
            "empty_claim": [status, claim, "wait"],
            "handlerless": ["wait"],
        }
        assert events == expected_poll[mode] * 4
        transport.write.assert_not_awaited()


@pytest.mark.parametrize(
    "queue_name", ["Test", QueueManager.SESSION_COMMIT, QueueManager.EXTERNAL_TASK]
)
def test_serial_worker_polls_after_success_without_value(transport, queue_name):
    manager = QueueManager(object())
    stop = Mock(spec=threading.Event)
    stop.is_set.side_effect = [False, False, False, True]
    events: list[str | float] = []
    message_ids = ["message-1", "message-2"]
    deliveries = [json.dumps({"id": key, "data": "{}"}).encode() for key in message_ids]

    class Handler(DequeueHandlerBase):
        async def on_dequeue(self, data):
            events.append(data["id"])
            return ProcessResult.success()

    async def read(path):
        if path == f"/queue/{queue_name}/status":
            events.append("poll")
            return b'{"pending":%d,"processing":0}' % len(deliveries)
        assert path == f"/queue/{queue_name}/dequeue"
        return deliveries.pop(0)

    def wait(interval):
        events.append(interval)

    transport.read.side_effect = read
    stop.wait.side_effect = wait
    queue = manager.get_queue(queue_name, dequeue_handler=Handler(), allow_create=True)
    manager._queue_worker_loop(queue, stop)

    if queue_name == "Test":
        assert events == ["poll", "message-1", "poll", "message-2", "poll", manager._poll_interval]
    else:
        assert events == ["poll", "message-1", 1.0, "poll", "message-2", 1.0, "poll", 1.0]
    assert transport.write.await_args_list == [
        call(f"/queue/{queue_name}/ack", key.encode()) for key in message_ids
    ]


@pytest.mark.parametrize("concurrency", [1, 2])
@pytest.mark.parametrize(
    "outcome", ["success", "error", "cancel", "retry", "ack_error", "retry_error"]
)
def test_workers_use_process_and_ack_middleware(transport, concurrency, outcome):
    events: list[str] = []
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
            if outcome == "error":
                raise RuntimeError("worker failure")
            if outcome == "cancel":
                raise asyncio.CancelledError
            if outcome in {"retry", "retry_error"}:
                return ProcessResult.retry()
            return ProcessResult.success(data)

    manager = QueueManager(object(), middlewares=[Recorder()])
    manager._poll_interval = 0.001
    queue = manager.get_queue("Test", dequeue_handler=Handler(), allow_create=True)
    reads = [b'{"id":"message-1","data":"{}"}']

    async def read(path):
        if path.endswith("/status"):
            return b'{"pending":%d,"processing":0}' % len(reads)
        return reads.pop(0) if reads else b"{}"

    transport.read.side_effect = read
    if outcome in {"ack_error", "retry_error"}:
        transport.write.side_effect = OSError("settlement failed")
    manager._queue_worker_loop(queue, stop, concurrency)

    assert queue._processed == (outcome not in {"error", "cancel"})
    assert queue._error_count == (outcome == "error")
    if outcome in {"error", "cancel"}:
        assert events == ["process"]
        transport.write.assert_not_awaited()
    elif outcome in {"retry", "retry_error"}:
        assert events == ["process"]
        transport.write.assert_awaited_once_with("/queue/Test/retry", b"message-1")
    else:
        assert events == ["process", "ack"]
        transport.write.assert_awaited_once_with("/queue/Test/ack", b"message-1")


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
