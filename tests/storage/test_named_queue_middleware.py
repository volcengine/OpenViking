# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Queue middleware ordering and transport compatibility."""

import asyncio
import json
from unittest.mock import AsyncMock
from uuid import UUID

import pytest

from openviking.pyagfs import AsyncAGFSClient
from openviking.service.task.store_file import FileTaskWorkStore
from openviking.service.task.tracker import TaskTracker
from openviking.service.task.work_index import bind_task_context
from openviking.storage.observers.queue_observer import QueueObserver
from openviking.storage.queuefs.named_queue import (
    DequeueHandlerBase,
    NamedQueue,
)
from openviking.storage.queuefs.process_result import ProcessOutcome, ProcessResult
from openviking.storage.queuefs.queue_manager import QueueManager
from openviking.storage.queuefs.queue_middleware import QueueMiddleware
from tests.test_task_tracker import _FakeAgfs


@pytest.fixture
def queue_client(tmp_path):
    import ragfs_python

    client = ragfs_python.RAGFSBindingClient()
    client.mount("queuefs", "/queue", {"backend": "sqlite", "db_path": str(tmp_path / "queue.db")})
    yield client
    client.close()


@pytest.fixture
async def account_manager(queue_client, monkeypatch):
    tracker = TaskTracker(FileTaskWorkStore(_FakeAgfs()))
    monkeypatch.setattr("openviking.service.task.tracker.get_task_tracker", lambda: tracker)
    try:
        yield QueueManager(queue_client), tracker
    finally:
        await tracker.close()


@pytest.fixture
def transport(monkeypatch):
    client = AsyncMock(spec=AsyncAGFSClient)
    client.write.return_value = "message-1"
    client.read.return_value = b"[]"
    monkeypatch.setattr(
        "openviking.storage.queuefs.named_queue.AsyncAGFSClient", lambda _client: client
    )
    return client


class Handler(DequeueHandlerBase):
    async def on_dequeue(self, data):
        return ProcessResult.success(data)


@pytest.mark.parametrize("key", ["serial_key", "group_key"])
async def test_keyed_enqueue_native_receipt_and_payload(key):
    import ragfs_python

    client = ragfs_python.RAGFSBindingClient()
    client.mount("queuefs", "/queue", {"backend": "memory"})
    queue = NamedQueue(client, "/queue", "Test")
    try:
        receipt = await queue.enqueue({"serial_key": "business payload"}, **{key: "用户:A"})
        assert str(UUID(receipt)) == receipt
        message = await queue.dequeue_raw()
        assert message["id"] == receipt
        assert json.loads(message["data"]) == {"serial_key": "business payload"}
        second = await queue.enqueue("opaque", **{key: "用户:A"})
        concurrent = await queue.dequeue_raw()
        if key == "serial_key":
            assert concurrent is None
            await queue.ack(receipt, message)
            concurrent = await queue.dequeue_raw()
        assert concurrent["id"] == second
    finally:
        client.close()


@pytest.mark.parametrize(
    "keys",
    [
        {"group_key": "a", "serial_key": "b"},
        {"serial_key": ""},
        {"serial_key": "界" * 1366},
        {"group_key": 42},
    ],
)
async def test_invalid_keys_rejected_before_middleware(transport, keys):
    class Recorder(QueueMiddleware):
        enqueue = AsyncMock()

    middleware = Recorder()
    queue = NamedQueue(object(), "/queue", "Test", middlewares=[middleware])
    with pytest.raises(ValueError):
        await queue.enqueue({}, **keys)
    middleware.enqueue.assert_not_awaited()
    transport.write.assert_not_awaited()


@pytest.mark.parametrize("operation", ["enqueue", "process", "ack", "clear"])
async def test_middleware_constructor_order_and_commit(transport, operation):
    events = []

    class Recorder(QueueMiddleware):
        def __init__(self, name):
            self.name = name

        async def invoke(self, ctx, call_next):
            events.append((self.name, "enter"))
            result = await call_next(ctx)
            if operation != "process":
                assert ctx.committed
            events.append((self.name, "exit"))
            return result

        enqueue = process = ack = clear = invoke

    middlewares = [Recorder("outer"), Recorder("inner")]
    queue = NamedQueue(
        object(), "/queue", "Test", dequeue_handler=Handler(), middlewares=middlewares
    )
    middlewares.clear()
    message = {"id": "message-1", "data": "{}"}
    if operation == "enqueue":
        assert await queue.enqueue({"value": 1}) == "message-1"
        transport.write.assert_awaited_once_with("/queue/Test/enqueue", b'{"value": 1}')
    elif operation == "process":
        assert (await queue.process_dequeued(message)).value == message
        transport.write.assert_not_awaited()
    elif operation == "ack":
        await queue.ack("message-1", message)
        transport.write.assert_awaited_once_with("/queue/Test/ack", b"message-1")
    else:
        assert await queue.clear()
        transport.write.assert_awaited_once_with("/queue/Test/clear", b"")
    assert events == [("outer", "enter"), ("inner", "enter"), ("inner", "exit"), ("outer", "exit")]


@pytest.mark.parametrize("failure", [RuntimeError("write failed"), asyncio.CancelledError()])
async def test_enqueue_failure_unwinds_middlewares(transport, failure):
    events = []

    class Recorder(QueueMiddleware):
        def __init__(self, name):
            self.name = name

        async def enqueue(self, ctx, call_next):
            events.append(self.name)
            try:
                return await call_next(ctx)
            finally:
                assert not ctx.committed
                events.append(f"{self.name}-cleanup")

    transport.write.side_effect = failure
    queue = NamedQueue(
        object(), "/queue", "Test", middlewares=[Recorder("outer"), Recorder("inner")]
    )
    with pytest.raises(type(failure)):
        await queue.enqueue("payload")
    assert events == ["outer", "inner", "inner-cleanup", "outer-cleanup"]


async def test_process_dequeued_publishes_processing_and_end_to_end_durations(
    transport, monkeypatch
):
    events = []
    wall_times = iter((105.0,))
    perf_times = iter((10.0, 12.5))
    monkeypatch.setattr(
        "openviking.storage.queuefs.named_queue.time.time", lambda: next(wall_times)
    )
    monkeypatch.setattr(
        "openviking.storage.queuefs.named_queue.time.perf_counter",
        lambda: next(perf_times),
    )
    monkeypatch.setattr(
        "openviking.observability.events.try_publish_event",
        lambda event_name, payload: events.append((event_name, payload)),
    )
    queue = NamedQueue(object(), "/queue", "Semantic", dequeue_handler=Handler())
    message = {
        "id": "m",
        "data": "{}",
        "timestamp": 100.0,
    }

    result = await queue.process_dequeued(message)

    assert result.outcome is ProcessOutcome.SUCCESS
    assert events == [
        (
            "queue.processed",
            {
                "queue": "Semantic",
                "outcome": "success",
                "process_duration_seconds": 2.5,
                "end_to_end_duration_seconds": 5.0,
            },
        )
    ]


async def test_process_dequeued_old_message_only_publishes_processing_duration(
    transport, monkeypatch
):
    events = []
    perf_times = iter((20.0, 20.25))
    monkeypatch.setattr(
        "openviking.storage.queuefs.named_queue.time.perf_counter",
        lambda: next(perf_times),
    )
    monkeypatch.setattr(
        "openviking.observability.events.try_publish_event",
        lambda event_name, payload: events.append((event_name, payload)),
    )
    queue = NamedQueue(object(), "/queue", "Embedding", dequeue_handler=Handler())

    await queue.process_dequeued({"id": "legacy", "data": "{}"})

    assert events == [
        (
            "queue.processed",
            {
                "queue": "Embedding",
                "outcome": "success",
                "process_duration_seconds": 0.25,
            },
        )
    ]


async def test_process_dequeued_exception_publishes_exception_outcome(transport, monkeypatch):
    events = []
    perf_times = iter((30.0, 31.0, 40.0, 40.5))

    class FailingHandler(DequeueHandlerBase):
        async def on_dequeue(self, data):
            if data["id"] == "m":
                raise RuntimeError("failed")
            return ProcessResult.failed(
                "rate limited",
                errors=({"message": "rate limited", "code": "RESOURCE_EXHAUSTED"},),
            )

    monkeypatch.setattr(
        "openviking.storage.queuefs.named_queue.time.perf_counter",
        lambda: next(perf_times),
    )
    monkeypatch.setattr(
        "openviking.observability.events.try_publish_event",
        lambda event_name, payload: events.append((event_name, payload)),
    )
    queue = NamedQueue(object(), "/queue", "AddResource", dequeue_handler=FailingHandler())

    with pytest.raises(RuntimeError, match="failed"):
        await queue.process_dequeued({"id": "m", "data": "{}"})
    assert (
        await queue.process_dequeued({"id": "f", "data": "{}"})
    ).outcome is ProcessOutcome.FAILED

    assert events == [
        (
            "queue.processed",
            {
                "queue": "AddResource",
                "outcome": "exception",
                "error_code": "UNKNOWN",
                "process_duration_seconds": 1.0,
            },
        ),
        (
            "queue.processed",
            {
                "queue": "AddResource",
                "outcome": "failed",
                "error_code": "RESOURCE_EXHAUSTED",
                "process_duration_seconds": 0.5,
            },
        ),
    ]


@pytest.mark.parametrize("failure", [RuntimeError("handler failed"), asyncio.CancelledError()])
async def test_handler_exception_still_skips_ack(account_manager, failure):
    manager, tracker = account_manager

    class FailingHandler(DequeueHandlerBase):
        async def on_dequeue(self, data):
            raise failure

    queue = manager.get_queue("Jobs", dequeue_handler=FailingHandler(), allow_create=True)
    await tracker.create("add_resource", task_id="task", account_id="A", user_id="u1")
    with bind_task_context("task", "A", "u1"):
        await queue.enqueue({"account_id": "A"})

    cancelled = isinstance(failure, asyncio.CancelledError)
    if cancelled:
        with pytest.raises(asyncio.CancelledError):
            await queue.dequeue()
    else:
        assert await queue.dequeue() is None

    status = (await manager.check_status(account_id="A"))["Jobs"]
    assert (status.pending, status.in_progress) == ((1, 0) if cancelled else (0, 1))
    assert (await queue.get_status()).in_progress == 1
    assert await QueueObserver(manager, "A").has_active_errors_async() is not cancelled
    assert not await QueueObserver(manager, "B").has_active_errors_async()


async def test_empty_success_result_still_acks(transport):
    class DiscardHandler(DequeueHandlerBase):
        async def on_dequeue(self, data):
            return ProcessResult.success()

    transport.read.return_value = b'{"id":"message-1","data":"{}"}'
    queue = NamedQueue(
        object(),
        "/queue",
        "Test",
        dequeue_handler=DiscardHandler(),
        middlewares=[QueueMiddleware()],
    )
    assert await queue.dequeue() is None
    transport.write.assert_awaited_once_with("/queue/Test/ack", b"message-1")


async def test_clear_snapshot_error_is_not_converted_to_success(transport):
    transport.read.side_effect = OSError("snapshot unavailable")
    queue = NamedQueue(object(), "/queue", "Test", middlewares=[QueueMiddleware()])
    with pytest.raises(OSError, match="snapshot unavailable"):
        await queue.clear()
    transport.write.assert_not_awaited()


@pytest.mark.parametrize("content", [b"", b"{}", b"null", FileNotFoundError()])
async def test_strict_snapshot_distinguishes_missing_data_from_empty_queue(transport, content):
    queue = NamedQueue(object(), "/queue", "SessionCommit")
    transport.read.side_effect = [content, content, b"[]"]
    assert await queue.snapshot() == []
    with pytest.raises((ValueError, FileNotFoundError)):
        await queue.snapshot(strict=True)
    assert await queue.snapshot(strict=True) == []


async def test_strict_snapshot_includes_processing_and_retried_work(queue_client):
    queue = NamedQueue(queue_client, "/queue", "SessionCommit")
    receipt = await queue.enqueue({"archive_uri": "archive_001"}, group_key="account:user")
    original = await queue.snapshot(strict=True)
    assert [item["id"] for item in original] == [receipt.message_id]
    message = await queue.dequeue_raw()
    assert await queue.snapshot(strict=True) == original
    await queue.retry(message["id"])
    assert await queue.snapshot(strict=True) == original
    message = await queue.dequeue_raw()
    await queue.ack(message["id"], message)
    assert await queue.snapshot(strict=True) == []


async def test_queue_without_middleware_remains_generic(transport):
    queue = NamedQueue(object(), "/queue", "Test")
    payload = {"task_id": "opaque-business-field"}
    await queue.enqueue(payload)
    assert json.loads(transport.write.await_args.args[1]) == payload
    assert (await queue.process_dequeued(payload)).value == payload
    transport.write.reset_mock()
    await queue.ack("")
    transport.write.assert_not_awaited()
    assert await queue.clear()
    transport.read.assert_not_awaited()


@pytest.mark.parametrize(
    "result",
    [
        ProcessResult.success(),
        ProcessResult.failed("bad input"),
        ProcessResult.requeued(),
        ProcessResult.cancelled(),
    ],
)
async def test_process_short_circuit_settles_once_without_acking(transport, result, monkeypatch):
    events = []
    monkeypatch.setattr(
        "openviking.observability.events.try_publish_event",
        lambda event_name, payload: events.append((event_name, payload)),
    )

    class ShortCircuit(QueueMiddleware):
        async def process(self, ctx, call_next):
            return result

    queue = NamedQueue(
        object(),
        "/queue",
        "Test",
        dequeue_handler=Handler(),
        middlewares=[ShortCircuit()],
    )
    message = {"id": "m", "data": "{}"}
    assert await queue.process_dequeued(message) == result
    assert queue._error_count == (result.outcome is ProcessOutcome.FAILED)
    assert queue._processed == (result.outcome is not ProcessOutcome.FAILED)
    assert queue._requeue_count == (result.outcome is ProcessOutcome.REQUEUED)
    assert events[0][0] == "queue.processed"
    assert events[0][1]["outcome"] == result.outcome.value
    transport.write.assert_not_awaited()


async def test_cancel_before_process_starts_leaves_no_local_inflight_state(transport):
    queue = NamedQueue(object(), "/queue", "Test", dequeue_handler=Handler())
    task = asyncio.create_task(queue.process_dequeued({"id": "m"}))
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task
    transport.write.assert_not_awaited()


async def test_invalid_process_result_does_not_ack(transport):
    class Invalid(QueueMiddleware):
        async def process(self, ctx, call_next):
            return None

    queue = NamedQueue(
        object(),
        "/queue",
        "Test",
        dequeue_handler=Handler(),
        middlewares=[Invalid()],
    )
    with pytest.raises(TypeError, match="ProcessResult"):
        await queue.process_dequeued({"id": "m"})
    assert queue._error_count == 1
    transport.write.assert_not_awaited()


async def test_queue_account_counts_survive_retry_and_ack_failures(account_manager, monkeypatch):
    manager, tracker = account_manager
    results = iter([ProcessResult.retry(), ProcessResult.success()])

    class RetryingHandler(DequeueHandlerBase):
        async def on_dequeue(self, data):
            return next(results)

    queue = manager.get_queue("Jobs", dequeue_handler=RetryingHandler(), allow_create=True)
    await tracker.create("add_resource", task_id="A", account_id="A", user_id="u1")
    with bind_task_context("A", "A", "u1"):
        await queue.enqueue({"account_id": "A"}, serial_key="A")
    assert (await manager.check_status(account_id="A"))["Jobs"].pending == 1
    delivery = await queue.dequeue_raw()
    retry = await queue.process_dequeued(delivery)

    write = queue._async_agfs.write

    async def fail_settlement(path, data):
        if path.endswith(("/ack", "/retry")):
            raise OSError("settlement failed")
        return await write(path, data)

    with monkeypatch.context() as patch:
        patch.setattr(queue._async_agfs, "write", fail_settlement)
        with pytest.raises(OSError, match="settlement failed"):
            await queue.settle_dequeued(delivery, retry)
    status = (await manager.check_status(account_id="A"))["Jobs"]
    assert (status.pending, status.in_progress, status.requeue_count) == (1, 0, 1)
    assert (await queue.get_status()).in_progress == 1

    await queue.settle_dequeued(delivery, retry)
    redelivery = await queue.dequeue_raw()
    assert redelivery["id"] == delivery["id"]
    await tracker.create("add_resource", task_id="B", account_id="B", user_id="u1")
    with bind_task_context("B", "B", "u1"):
        await queue.enqueue(
            {"payload": {"context_data": {"account_id": "B", "owner_user_id": "u1"}}}
        )
    success = await queue.process_dequeued(redelivery)
    with monkeypatch.context() as patch:
        patch.setattr(queue._async_agfs, "write", fail_settlement)
        await queue.settle_dequeued(redelivery, success)
    status = (await manager.check_status(account_id="A"))["Jobs"]
    assert status.is_complete
    assert (status.processed, status.error_count) == (2, 0)
    runtime = await queue.get_status()
    assert (runtime.in_progress, runtime.processed, runtime.error_count) == (1, 2, 0)
    assert (await manager.check_status(account_id="B"))["Jobs"].pending == 1
    assert await queue.clear()
    assert (await manager.check_status(account_id="B"))["Jobs"].is_complete


async def test_clear_short_circuit_reports_no_commit(transport):
    class SkipClear(QueueMiddleware):
        async def clear(self, ctx, call_next):
            return None

    queue = NamedQueue(object(), "/queue", "Test", middlewares=[SkipClear()])
    assert await queue.clear() is False
    transport.write.assert_not_awaited()


async def test_dequeue_without_handler_bypasses_process_middleware_and_acks(transport):
    calls = []

    class Recorder(QueueMiddleware):
        async def process(self, ctx, call_next):
            calls.append(ctx.message)
            return await call_next(ctx)

    message = {"id": "m", "data": "{}"}
    transport.read.return_value = json.dumps(message).encode()
    queue = NamedQueue(object(), "/queue", "Test", middlewares=[Recorder()])

    assert await queue.dequeue() == message
    assert calls == []
    assert queue._processed == 0
    transport.write.assert_awaited_once_with("/queue/Test/ack", b"m")
