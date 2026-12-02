# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Local races and optional real Redis/SQLite multi-process notification tests."""

import asyncio
import json
import os
import shutil
import socket
import subprocess
import sys
import time
from contextlib import ExitStack, asynccontextmanager
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock
from uuid import uuid4

import pytest

from openviking.service.task_domain import TaskStatus
from openviking.service.task_notifications import RedisTaskNotifications
from openviking.service.task_store import PersistentTaskStore
from openviking.service.task_store_sqlite import SQLiteTaskWorkStore
from openviking.service.task_tracker import TaskTracker
from openviking_cli.utils.config.cache_config import CacheConfig
from openviking_cli.utils.config.open_viking_config import OpenVikingConfig
from openviking_cli.utils.config.storage_config import StorageConfig, TaskNotificationsConfig
from tests.test_task_tracker import _FakeAgfs

OWNER = {"account_id": "acme", "user_id": "alice"}


def barrier(tracker, task_id, kind):
    if kind == "work":
        return tracker.wait_for_work(task_id, ["child"], **OWNER)
    return tracker.wait_for_task_work(task_id, exclude_work_id="parent", **OWNER)


@pytest.mark.asyncio
@pytest.mark.parametrize("kind", ["work", "task_work"])
@pytest.mark.parametrize("operation", ["done", "failed", "settle", "cancel", "mark_cancelled"])
async def test_work_change_wakes_barriers_without_waking_task(monkeypatch, kind, operation):
    tracker = TaskTracker(PersistentTaskStore(_FakeAgfs()))
    task = await tracker.create("add_resource", **OWNER)
    for name in ("parent", "child"):
        await tracker.register_work(task.task_id, name, "Semantic", **OWNER)
    await tracker.start_work(task.task_id, "parent", **OWNER)
    entered = asyncio.Event()

    async def wait_for_change(changed, delay):
        entered.set()
        await tracker.__class__._wait_for_change(tracker, changed, 30)

    monkeypatch.setattr(tracker, "_wait_for_change", wait_for_change)
    waiting = asyncio.create_task(barrier(tracker, task.task_id, kind))
    await asyncio.wait_for(entered.wait(), 1)
    with tracker._wait_notification(task.task_id, **OWNER) as terminal:
        if operation == "done":
            await tracker.mark_work_done(task.task_id, "child", **OWNER)
        elif operation == "failed":
            await tracker.mark_work_failed(task.task_id, "child", "failure", **OWNER)
        elif operation == "settle":
            await tracker.settle_work(task.task_id, "child", **OWNER)
        elif operation == "cancel":
            await tracker.cancel(task.task_id, **OWNER)
        else:
            await tracker.mark_cancelled(task.task_id, **OWNER)
        await asyncio.wait_for(waiting, 0.5)
        assert not terminal.done()
    assert not tracker._work_waiters


@pytest.mark.asyncio
@pytest.mark.parametrize("kind", ["work", "task_work"])
async def test_work_finish_between_subscribe_and_read_is_not_lost(monkeypatch, kind):
    tracker = TaskTracker(PersistentTaskStore(_FakeAgfs()))
    task = await tracker.create("add_resource", **OWNER)
    await tracker.register_work(task.task_id, "child", "Embedding", **OWNER)
    method = "get_works" if kind == "work" else "has_open_work"
    read = getattr(tracker._store, method)
    first = True

    async def racing_read(*args, **kwargs):
        nonlocal first
        result = await read(*args, **kwargs)
        if first:
            first = False
            assert tracker._work_waiters
            await tracker.mark_work_done(task.task_id, "child", **OWNER)
        return result

    async def wait_for_change(changed, delay):
        await tracker.__class__._wait_for_change(tracker, changed, 30)

    monkeypatch.setattr(tracker._store, method, racing_read)
    monkeypatch.setattr(tracker, "_wait_for_change", wait_for_change)
    await asyncio.wait_for(barrier(tracker, task.task_id, kind), 0.5)
    assert not tracker._work_waiters


@pytest.mark.asyncio
async def test_failed_persistence_and_duplicate_finish_do_not_publish(monkeypatch):
    notifications = AsyncMock(spec=RedisTaskNotifications)
    tracker = TaskTracker(PersistentTaskStore(_FakeAgfs()), notifications)
    task = await tracker.create("add_resource", **OWNER)
    await tracker.register_work(task.task_id, "child", "Embedding", **OWNER)
    finish = tracker._store.finish_work
    monkeypatch.setattr(tracker._store, "finish_work", AsyncMock(side_effect=OSError("commit")))
    with tracker._wait_notification(task.task_id, **OWNER, work=True) as changed:
        with pytest.raises(OSError, match="commit"):
            await tracker.mark_work_done(task.task_id, "child", **OWNER)
        assert not changed.done()
        notifications.publish.assert_not_awaited()
    monkeypatch.setattr(tracker._store, "finish_work", finish)
    await tracker.mark_work_done(task.task_id, "child", **OWNER)
    notifications.publish.reset_mock()
    await tracker.mark_work_done(task.task_id, "child", **OWNER)
    notifications.publish.assert_not_awaited()


@pytest.mark.asyncio
@pytest.mark.parametrize("operation", ["finish", "cancel"])
async def test_sqlite_commit_failure_emits_neither_work_nor_task_hint(
    tmp_path, monkeypatch, operation
):
    from sqlalchemy import event

    notifications = AsyncMock(spec=RedisTaskNotifications)
    tracker = TaskTracker(
        SQLiteTaskWorkStore(params={"path": str(tmp_path / "tasks.db")}), notifications
    )
    await tracker.load()
    try:
        task = await tracker.create("add_resource", **OWNER)
        await tracker.register_work(task.task_id, "child", "Embedding", **OWNER)
        await tracker.complete(task.task_id, {}, **OWNER)
        transaction = tracker._store._transaction

        @asynccontextmanager
        async def fail_before_commit():
            async with transaction() as session:

                def reject_commit(session):
                    raise OSError("commit failed")

                event.listen(session.sync_session, "before_commit", reject_commit)
                yield session

        monkeypatch.setattr(tracker._store, "_transaction", fail_before_commit)
        with tracker._wait_notification(task.task_id, **OWNER) as terminal:
            with tracker._wait_notification(task.task_id, **OWNER, work=True) as work:
                with pytest.raises(OSError, match="commit failed"):
                    if operation == "finish":
                        await tracker.mark_work_done(task.task_id, "child", **OWNER)
                    else:
                        await tracker.cancel(task.task_id, **OWNER)
                assert not terminal.done() and not work.done()
                notifications.publish.assert_not_awaited()
        assert await tracker.get_task_status(task.task_id, **OWNER) is TaskStatus.PENDING
    finally:
        await tracker.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("kind", ["work", "task_work"])
async def test_work_timeout_cancel_and_external_finish_cleanup(kind):
    store = PersistentTaskStore(_FakeAgfs())
    tracker, peer = TaskTracker(store), TaskTracker(store)
    task = await tracker.create("add_resource", **OWNER)
    await tracker.register_work(task.task_id, "child", "Embedding", **OWNER)
    with pytest.raises(asyncio.TimeoutError):
        await asyncio.wait_for(barrier(tracker, task.task_id, kind), 0.01)
    assert not tracker._work_waiters
    waiting = asyncio.create_task(barrier(tracker, task.task_id, kind))
    await asyncio.sleep(0)
    waiting.cancel()
    with pytest.raises(asyncio.CancelledError):
        await waiting
    assert not tracker._work_waiters
    waiting = asyncio.create_task(barrier(tracker, task.task_id, kind))
    await asyncio.sleep(0)
    await peer.mark_work_done(task.task_id, "child", **OWNER)
    await asyncio.wait_for(waiting, 1.5)
    assert not tracker._work_waiters


def test_notification_config_reuses_named_redis_only():
    config = TaskNotificationsConfig(provider="redis", cache_instance="signals")
    cache = CacheConfig(
        instances={
            "default": {"provider": "redis", "params": {}},
            "signals": {"provider": "redis", "params": {"db": 3}},
        }
    )
    assert config.redis_params(cache) == {"db": 3}
    with pytest.raises(ValueError, match="cache.instances.signals"):
        config.redis_params(None)
    with pytest.raises(ValueError):
        TaskNotificationsConfig(cache_instance="bad:name")
    with pytest.raises(ValueError):
        TaskNotificationsConfig(provider="redis", redis_url="redis://localhost")
    for field in ("publish_timeout_ms", "hint_ttl_ms"):
        with pytest.raises(ValueError):
            TaskNotificationsConfig(**{field: 0})


def test_global_config_validates_transport_and_retains_local_default():
    assert OpenVikingConfig.from_dict({}).storage.task_notifications.provider == "local"
    settings = {"storage": {"task_notifications": {"provider": "redis"}}}
    with pytest.raises(ValueError, match="cache.instances.default"):
        OpenVikingConfig.from_dict(settings)
    settings["cache"] = {"instances": {"default": {"provider": "dynamic", "params": {}}}}
    with pytest.raises(ValueError, match="Redis entry"):
        OpenVikingConfig.from_dict(settings)
    settings["cache"] = {"instances": {"default": {"provider": "redis", "params": {}}}}
    config = OpenVikingConfig.from_dict(settings)
    assert config.storage.task_notifications.provider == "redis"
    assert (
        OpenVikingConfig.from_dict(config.to_dict()).storage.task_notifications.provider == "redis"
    )
    config.storage.task_notifications.publish_timeout_ms = 1700
    config.storage.task_notifications.hint_ttl_ms = 4200
    config.storage.task_store.provider = "sqlite"
    tracker = config.storage.build_task_tracker(None, cache=config.cache)
    assert tracker._notifications._publish_timeout == 1.7
    assert tracker._notifications._hint_ttl == 4.2


def test_malformed_messages_and_loopback_are_ignored():
    notifier = RedisTaskNotifications({}, "service")
    callback = Mock()
    notifier._callback = callback
    for value in (
        None,
        "invalid",
        "[]",
        "{}",
        json.dumps({"task": [], "kind": "task"}),
        json.dumps({"origin": notifier._origin, "kind": "task", "task": "a" * 64}),
        "x" * 1025,
    ):
        notifier._receive(value)
    callback.assert_not_called()
    notifier._receive(
        json.dumps(
            {
                "origin": "peer",
                "kind": "work",
                "task": "a" * 64,
                "account": "b" * 64,
                "user": "c" * 64,
            }
        )
    )
    callback.assert_called_once_with("a" * 64, "b" * 64, "c" * 64, True)


@pytest.mark.asyncio
@pytest.mark.parametrize("work", [False, True])
async def test_notifications_use_task_owner_index_without_rehashing(monkeypatch, work):
    tracker = TaskTracker(PersistentTaskStore(_FakeAgfs()), RedisTaskNotifications({}, "test"))

    class TaskIndex(dict):
        def items(self):
            raise AssertionError("scanned unrelated Tasks")

    tracker._waiters, tracker._work_waiters = TaskIndex(), TaskIndex()
    tracker._remote_waiters = {False: TaskIndex(), True: TaskIndex()}
    token = RedisTaskNotifications.token
    ids = [token(value) for value in ("target", "acme", "alice")]
    with ExitStack() as stack:
        unrelated = [
            stack.enter_context(tracker._wait_notification(str(i), **OWNER, work=work))
            for i in range(100)
        ]
        matched = [
            stack.enter_context(tracker._wait_notification("target", *owner, work=work))
            for owner in (
                ("acme", "alice"),
                ("acme", "alice"),
                ("acme", None),
                (None, "alice"),
                (None, None),
            )
        ]
        wrong = stack.enter_context(
            tracker._wait_notification("target", "other", "alice", work=work)
        )
        # Neither notification path may hash registered identifiers again.
        monkeypatch.setattr(
            RedisTaskNotifications, "token", Mock(side_effect=AssertionError("rehash"))
        )
        tracker._receive_notification(*ids, work)
        await asyncio.sleep(0)
        assert all(future.done() for future in matched)
        assert not wrong.done() and not any(future.done() for future in unrelated)
        tracker._wake_waiters(
            tracker._work_waiters if work else tracker._waiters, "target", None, "alice"
        )
        await asyncio.sleep(0)
        assert wrong.done() and not any(future.done() for future in unrelated)
    assert not tracker._waiters and not tracker._work_waiters
    assert tracker._remote_waiters == {False: {}, True: {}}


@asynccontextmanager
async def publishing_transport(monkeypatch, publish, **settings):
    notifier = RedisTaskNotifications(
        {"connect_timeout_ms": 2700, "command_timeout_ms": 800}, "test", **settings
    )
    factory = Mock(
        side_effect=lambda *args, **kwargs: SimpleNamespace(
            client=SimpleNamespace(publish=publish), close=AsyncMock()
        )
    )
    monkeypatch.setattr("openviking.service.task_notifications.create_redis_client", factory)

    async def listen():
        notifier._ready.set()
        await asyncio.Event().wait()

    monkeypatch.setattr(notifier, "_listen", listen)
    await notifier.start(lambda *args: None)
    try:
        assert factory.call_count == 2
        assert factory.call_args_list[0].kwargs == {"max_connections": 1}
        assert factory.call_args_list[1].kwargs["socket_timeout"] is None
        yield notifier
    finally:
        await notifier.close()
        assert notifier._subscription_handle is None


@pytest.mark.asyncio
@pytest.mark.parametrize("hang_at", ["subscribe", "ack"])
async def test_subscription_handshake_timeout_reconnects_and_close_cancels(monkeypatch, hang_at):
    attempts = []

    @asynccontextmanager
    async def pubsub():
        async def subscribe(channel):
            if hang_at == "subscribe":
                await asyncio.Event().wait()

        async def get_message(**kwargs):
            await asyncio.Event().wait()

        subscription = SimpleNamespace(
            subscribe=AsyncMock(side_effect=subscribe),
            get_message=AsyncMock(side_effect=get_message),
            closed=False,
        )
        attempts.append(subscription)
        try:
            yield subscription
        finally:
            subscription.closed = True

    handles = []

    def factory(*args, **kwargs):
        handle = SimpleNamespace(
            client=SimpleNamespace(pubsub=pubsub, publish=AsyncMock()), close=AsyncMock()
        )
        handles.append(handle)
        return handle

    monkeypatch.setattr("openviking.service.task_notifications.create_redis_client", factory)
    notifier = RedisTaskNotifications(
        {"connect_timeout_ms": 10, "command_timeout_ms": 10}, "handshake"
    )
    try:
        await notifier.start(lambda *args: None)
        assert len(attempts) >= 2 and attempts[0].closed
        assert not notifier._ready.is_set()
        if hang_at == "ack":
            attempts[0].get_message.assert_called_once_with(
                ignore_subscribe_messages=False, timeout=None
            )
    finally:
        await asyncio.wait_for(notifier.close(), 1)
    assert all(subscription.closed for subscription in attempts)
    assert all(handle.close.await_count == 1 for handle in handles)
    assert notifier._runtime._leases == 0


@pytest.mark.asyncio
async def test_subscription_client_creation_failure_closes_publisher(monkeypatch):
    handle = SimpleNamespace(client=SimpleNamespace(), close=AsyncMock())
    factory = Mock(side_effect=[handle, RuntimeError("subscription creation failed")])
    monkeypatch.setattr("openviking.service.task_notifications.create_redis_client", factory)
    notifier = RedisTaskNotifications({}, "creation-failure")
    with pytest.raises(RuntimeError, match="subscription creation failed"):
        await notifier.start(lambda *args: None)
    handle.close.assert_awaited_once()
    assert notifier._handle is None and notifier._subscription_handle is None
    assert notifier._runtime._leases == 0


@pytest.mark.asyncio
async def test_publish_allows_slow_connection_and_retains_hints_after_timeout(monkeypatch):
    delivered = []
    attempts = 0

    async def publish(channel, message):
        nonlocal attempts
        attempts += 1
        if attempts == 1:
            # Exceed the old 200 ms limit without exceeding the configured one.
            await asyncio.sleep(0.25)
        elif attempts == 2:
            raise asyncio.TimeoutError("transient connection failure")
        delivered.append(json.loads(message)["task"])

    async with publishing_transport(monkeypatch, publish) as notifier:
        for name in ("first", "second", "third"):
            await notifier.publish(name, **OWNER)
        await asyncio.wait_for(notifier._runtime.run(notifier._pending.join), 2)
        assert delivered == [notifier.token(name) for name in ("first", "second", "third")]


@pytest.mark.asyncio
async def test_publish_attempt_timeout_and_hint_expiry_bound_retry(monkeypatch):
    cancelled = asyncio.Event()

    async def hang(channel, message):
        try:
            await asyncio.Event().wait()
        finally:
            cancelled.set()

    async with publishing_transport(
        monkeypatch, hang, publish_timeout_ms=10, hint_ttl_ms=50
    ) as notifier:
        await notifier.publish("expires", **OWNER)
        await asyncio.wait_for(notifier._runtime.run(notifier._pending.join), 1)
        assert cancelled.is_set()
        assert notifier._pending.empty()


@pytest.fixture
def redis_server(tmp_path):
    binary = os.environ.get("REDIS_SERVER_BINARY") or shutil.which("redis-server")
    if not binary:
        pytest.skip("Set REDIS_SERVER_BINARY for isolated real Redis tests")
    import redis

    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    # Subscription and publication each own a connection even if the shared
    # cache command concurrency is configured as one.
    params = {"endpoints": [f"redis://127.0.0.1:{port}"], "pool_size": 1}
    process = None
    log = (tmp_path / "redis.log").open("w")

    def start():
        nonlocal process
        process = subprocess.Popen(
            [
                binary,
                "--bind",
                "127.0.0.1",
                "--port",
                str(port),
                "--save",
                "",
                "--appendonly",
                "no",
                "--dir",
                str(tmp_path),
            ],
            stdout=log,
            stderr=subprocess.STDOUT,
        )
        client = redis.Redis(host="127.0.0.1", port=port, socket_timeout=0.1)
        try:
            deadline = time.monotonic() + 5
            while time.monotonic() < deadline:
                try:
                    client.ping()
                    return
                except redis.ConnectionError:
                    if process.poll() is not None:
                        raise RuntimeError("Isolated Redis exited; inspect redis.log")
                    time.sleep(0.01)
            raise TimeoutError("Isolated Redis did not start")
        finally:
            client.close()

    def stop():
        nonlocal process
        if process is not None:
            process.terminate()
            process.wait(timeout=5)
            process = None

    try:
        start()
        yield params, start, stop
    finally:
        stop()
        log.close()


async def make_pair(tmp_path, params):
    service_name = f"notification-test-{uuid4().hex}"
    trackers = [
        TaskTracker(
            SQLiteTaskWorkStore(
                params={"path": str(tmp_path / "tasks.db")}, service_name=service_name
            ),
            RedisTaskNotifications(params, service_name),
        )
        for _ in range(2)
    ]
    try:
        for tracker in trackers:
            await tracker.load()
        return trackers
    except BaseException:
        for tracker in trackers:
            await tracker.close()
        raise


@pytest.mark.asyncio
@pytest.mark.parametrize("kind", ["task", "work", "task_work"])
async def test_real_redis_wakes_peer_and_preserves_owner_boundaries(
    redis_server, tmp_path, monkeypatch, kind
):
    reader, writer = await make_pair(tmp_path, redis_server[0])
    try:
        task = await writer.create("add_resource", **OWNER)
        if kind != "task":
            await writer.register_work(task.task_id, "parent", "Semantic", **OWNER)
            await writer.register_work(task.task_id, "child", "Embedding", **OWNER)
        entered = asyncio.Event()

        async def wait_for_change(changed, delay):
            entered.set()
            await reader.__class__._wait_for_change(reader, changed, 30)

        monkeypatch.setattr(reader, "_wait_for_change", wait_for_change)
        waiting = asyncio.create_task(
            reader.wait(task.task_id, **OWNER)
            if kind == "task"
            else barrier(reader, task.task_id, kind)
        )
        await asyncio.wait_for(entered.wait(), 1)
        with ExitStack() as stack:
            wrong_account = stack.enter_context(
                reader._wait_notification(task.task_id, "other", "alice", work=kind != "task")
            )
            wrong_user = stack.enter_context(
                reader._wait_notification(task.task_id, "acme", "other", work=kind != "task")
            )
            if kind == "task":
                await writer.complete(task.task_id, {}, **OWNER)
            else:
                await writer.mark_work_done(task.task_id, "child", **OWNER)
            result = await asyncio.wait_for(waiting, 1)
            if kind == "task":
                assert result.status is TaskStatus.COMPLETED
            assert not wrong_account.done() and not wrong_user.done()
    finally:
        await reader.close()
        await writer.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("command_timeout_ms", [0, 100])
async def test_real_redis_subscription_survives_idle_command_timeout(
    redis_server, tmp_path, monkeypatch, command_timeout_ms
):
    from openviking.service import task_notifications

    factory = task_notifications.create_redis_client
    subscriptions = []
    reads = []
    handles = []

    def tracked_factory(*args, **kwargs):
        handle = factory(*args, **kwargs)
        handles.append(handle)
        pubsub = handle.client.pubsub

        def tracked_pubsub():
            subscription = pubsub()
            read = AsyncMock(wraps=subscription.get_message)
            monkeypatch.setattr(subscription, "get_message", read)
            reads.append(read)
            return subscription

        subscribe = Mock(side_effect=tracked_pubsub)
        monkeypatch.setattr(handle.client, "pubsub", subscribe)
        subscriptions.append(subscribe)
        return handle

    monkeypatch.setattr(task_notifications, "create_redis_client", tracked_factory)
    reader, writer = await make_pair(
        tmp_path, {**redis_server[0], "command_timeout_ms": command_timeout_ms}
    )
    try:
        task = await writer.create("add_resource", **OWNER)
        # Exceed the positive command deadline and several former 100 ms polls.
        # Zero remains a supported setting that disables command timeouts.
        await asyncio.sleep(0.35)
        assert len(subscriptions) == 4
        assert [subscribe.call_count for subscribe in subscriptions] == [0, 1, 0, 1]
        assert len(reads) == 2
        # One SUBSCRIBE acknowledgement and one still-pending message read.
        assert all(read.call_count == 2 for read in reads)
        assert all(
            call.kwargs == {"ignore_subscribe_messages": False, "timeout": None}
            for read in reads
            for call in read.call_args_list
        )
        assert [
            handle.client.connection_pool.connection_kwargs["socket_timeout"] for handle in handles
        ] == [command_timeout_ms / 1000 or None, None] * 2
        with reader._wait_notification(task.task_id, **OWNER) as changed:
            await writer.complete(task.task_id, {}, **OWNER)
            await asyncio.wait_for(changed, 1)
        assert [subscribe.call_count for subscribe in subscriptions] == [0, 1, 0, 1]
    finally:
        await reader.close()
        await writer.close()


@pytest.mark.asyncio
async def test_real_redis_disconnect_falls_back_then_reconnects(redis_server, tmp_path):
    params, start, stop = redis_server
    reader, writer = await make_pair(tmp_path, params)
    try:
        task = await writer.create("add_resource", **OWNER)
        stop()
        waiting = asyncio.create_task(reader.wait(task.task_id, **OWNER))
        await writer.complete(task.task_id, {}, **OWNER)
        assert (await asyncio.wait_for(waiting, 1.5)).status is TaskStatus.COMPLETED
        start()

        async def ready():
            assert reader._notifications._ready is not None
            await reader._notifications._ready.wait()

        await asyncio.wait_for(reader._notifications._runtime.run(ready), 3)
        task = await writer.create("add_resource", **OWNER)
        with reader._wait_notification(task.task_id, **OWNER) as changed:
            await writer.complete(task.task_id, {}, **OWNER)
            await asyncio.wait_for(changed, 3)
    finally:
        await reader.close()
        await writer.close()
        assert reader._notifications._listener is None
        assert writer._notifications._publisher is None


@pytest.mark.asyncio
async def test_real_redis_offline_start_and_overflow_do_not_block_commits(redis_server, tmp_path):
    params, _, stop = redis_server
    stop()
    reader, writer = await asyncio.wait_for(make_pair(tmp_path, params), 2)
    notifier = writer._notifications
    try:

        async def fill_queue():
            for _ in range(1100):
                await notifier.publish("irrelevant", **OWNER)
            assert notifier._pending.qsize() == notifier._pending.maxsize == 1024

        await notifier._runtime.run(fill_queue)
        task = await writer.create("add_resource", **OWNER)
        waiting = asyncio.create_task(reader.wait(task.task_id, **OWNER))
        await writer.complete(task.task_id, {}, **OWNER)
        assert (await asyncio.wait_for(waiting, 1.5)).status is TaskStatus.COMPLETED
    finally:
        await reader.close()
        await writer.close()


@pytest.mark.asyncio
async def test_real_redis_cancelled_start_releases_background_resources(redis_server):
    params, _, stop = redis_server
    stop()
    notifier = RedisTaskNotifications(params, "cancel-start")
    starting = asyncio.create_task(notifier.start(lambda *args: None))

    async def listener_started():
        while notifier._listener is None:
            await asyncio.sleep(0.001)

    try:
        await asyncio.wait_for(notifier._runtime.run(listener_started), 1)
        starting.cancel()
        with pytest.raises(asyncio.CancelledError):
            await starting
        assert notifier._handle is None
        assert notifier._subscription_handle is None
        assert notifier._listener is None
        assert notifier._publisher is None
        assert notifier._runtime._leases == 0
    finally:
        await notifier.close()


@pytest.mark.asyncio
async def test_real_redis_service_isolation_and_false_hint_requires_state(redis_server, tmp_path):
    reader, writer = await make_pair(tmp_path, redis_server[0])
    foreign = RedisTaskNotifications(redis_server[0], "foreign-service")
    await foreign.start(lambda *args: None)
    try:
        task = await writer.create("add_resource", **OWNER)
        with reader._wait_notification(task.task_id, **OWNER) as changed:
            await foreign.publish(task.task_id, **OWNER)
            await foreign.close()  # drains this foreign channel's queued hint
            assert not changed.done()
            await writer._notifications.publish(task.task_id, **OWNER)
            await asyncio.wait_for(changed, 1)
            assert await reader.get_task_status(task.task_id, **OWNER) is TaskStatus.PENDING
        waiting = asyncio.create_task(reader.wait(task.task_id, **OWNER))
        await writer.complete(task.task_id, {}, **OWNER)
        assert (await asyncio.wait_for(waiting, 1)).status is TaskStatus.COMPLETED
    finally:
        await foreign.close()
        await reader.close()
        await writer.close()


_CHILD_WRITER = """
import asyncio, json, sys
from openviking.service.task_notifications import RedisTaskNotifications
from openviking.service.task_store_sqlite import SQLiteTaskWorkStore
from openviking.service.task_tracker import TaskTracker
async def main():
    path, service, params, task_id, kind = json.loads(sys.argv[1])
    tracker = TaskTracker(SQLiteTaskWorkStore(params={"path": path}, service_name=service),
                          RedisTaskNotifications(params, service))
    try:
        await tracker.load()
        if kind == "task":
            await tracker.complete(task_id, {}, account_id="acme", user_id="alice")
        else:
            await tracker.mark_work_done(task_id, "child", account_id="acme", user_id="alice")
    finally:
        await tracker.close()
asyncio.run(main())
"""


@pytest.mark.asyncio
@pytest.mark.parametrize("kind", ["task", "work", "task_work"])
async def test_real_redis_separate_process_completion(redis_server, tmp_path, monkeypatch, kind):
    service = f"process-test-{uuid4().hex}"
    path = str(tmp_path / "tasks.db")
    reader = StorageConfig(
        task_store={"provider": "sqlite", "params": {"path": path}},
        task_notifications={"provider": "redis"},
    ).build_task_tracker(
        None,
        service_name=service,
        cache=CacheConfig(instances={"default": {"provider": "redis", "params": redis_server[0]}}),
    )
    await reader.load()
    waiting = None
    process = None
    try:
        task = await reader.create("add_resource", **OWNER)
        if kind != "task":
            await reader.register_work(task.task_id, "parent", "Semantic", **OWNER)
            await reader.register_work(task.task_id, "child", "Embedding", **OWNER)
        entered = asyncio.Event()

        async def wait_for_change(changed, delay):
            entered.set()
            await reader.__class__._wait_for_change(reader, changed, 60)

        monkeypatch.setattr(reader, "_wait_for_change", wait_for_change)
        waiting = asyncio.create_task(
            reader.wait(task.task_id, **OWNER)
            if kind == "task"
            else barrier(reader, task.task_id, kind)
        )
        await asyncio.wait_for(entered.wait(), 1)
        process = await asyncio.create_subprocess_exec(
            sys.executable,
            "-c",
            _CHILD_WRITER,
            json.dumps([path, service, redis_server[0], task.task_id, kind]),
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        )
        output, errors = await asyncio.wait_for(process.communicate(), 30)
        assert process.returncode == 0, errors.decode() + output.decode()
        result = await asyncio.wait_for(waiting, 1)
        if kind == "task":
            assert result.status is TaskStatus.COMPLETED
    finally:
        if process is not None and process.returncode is None:
            process.kill()
            await process.communicate()
        if waiting is not None and not waiting.done():
            waiting.cancel()
            await asyncio.gather(waiting, return_exceptions=True)
        await reader.close()
