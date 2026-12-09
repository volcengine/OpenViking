# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Delayed claims and old execution writes across local and HTTP stores."""

import asyncio
import json
import sqlite3
from unittest.mock import AsyncMock

import pytest

from openviking.service.task_domain import TaskPatch, TaskRecord, TaskStatus, WorkRecord, WorkState
from openviking.service.task_execution import (
    StaleTaskExecution,
    WorkExecution,
    bind_work_execution,
    get_work_execution,
)
from openviking.service.task_queue_middleware import TaskWorkQueueMiddleware
from openviking.service.task_store import PersistentTaskStore
from openviking.service.task_store_sqlite import SQLiteTaskWorkStore
from openviking.service.task_tracker import TaskTracker, run_tracked_operation
from openviking.storage.internal_http import InternalServiceError
from openviking.storage.queuefs.process_result import ProcessOutcome, ProcessResult
from openviking.storage.queuefs.queue_middleware import ProcessContext
from tests.test_task_tracker import _FakeAgfs
from tests.utils.task_service import StoreHTTPPeer

OWNER = {"account_id": "account", "user_id": "user"}


@pytest.fixture(params=["file", "sqlite", "http", "mysql"])
async def store(request, tmp_path):
    admin = None
    if request.param == "mysql":
        from tests.service.test_task_work_contract import (
            _provision_task_schema,
            _relational_backend,
        )

        sqlalchemy, store_class, params, schemas = _relational_backend("mysql")
        durable = store_class(params=params)
        admin = sqlalchemy.create_async_engine(durable._url, **durable._engine_options)
        await _provision_task_schema(admin, params, schemas)
    elif request.param == "file":
        durable = PersistentTaskStore(_FakeAgfs())
    else:
        durable = SQLiteTaskWorkStore(params={"path": str(tmp_path / "tasks.db")})
    if request.param != "file":
        await durable.load()
    peer = StoreHTTPPeer(tasks=durable) if request.param == "http" else None
    client = peer.client() if peer else None
    store = client.tasks if client else durable
    await store.create(TaskRecord(task_id="task", task_type="content_write", **OWNER))
    await store.add_work(
        WorkRecord(task_id="task", work_id="work", queue_name="Semantic", **OWNER), **OWNER
    )
    try:
        yield store
    finally:
        if client:
            await client.close()
        if request.param != "file":
            await durable.close()
        if admin is not None:
            async with admin.begin() as connection:
                await connection.run_sync(durable._models.Base.metadata.drop_all)
            await admin.dispose()


async def claim(store, token):
    result = await store.start_work("task", "work", delivery_token=token, **OWNER)
    assert result.is_applied
    return WorkExecution("task", "work", "account", "user", result.delivery_generation, token)


@pytest.mark.asyncio
async def test_enqueue_confirmation_after_claim_is_control_only_and_fences_stale_writer(store):
    old = await claim(store, "receipt-1")
    current = await claim(store, "receipt-2")
    marker = frozenset({"work"})
    result = await store.patch_task(
        "task", TaskPatch(add_enqueue_complete_work_ids=marker), **OWNER
    )
    assert result.is_applied
    for field in ("result", "stage", "meta", "auth", "clear_fields"):
        value = (
            frozenset({"auth"})
            if field == "clear_fields"
            else "unsafe"
            if field == "stage"
            else {"unsafe": True}
        )
        with pytest.raises(StaleTaskExecution):
            await store.patch_task(
                "task", TaskPatch(add_enqueue_complete_work_ids=marker, **{field: value}), **OWNER
            )
    with bind_work_execution(old), pytest.raises(StaleTaskExecution):
        await store.patch_task("task", TaskPatch(add_enqueue_complete_work_ids=marker), **OWNER)
    current.verify(await store.get_work("task", "work", **OWNER))
    task = await store.get_task("task", **OWNER)
    assert task.auth == {"enqueue_complete_work_ids": ["work"]}
    assert task.result is None and task.stage is None


@pytest.mark.asyncio
async def test_publication_recovery_cannot_fail_a_claimed_task(store):
    from openviking.service.session_commit_recovery import SessionCommitRecovery

    current = await claim(store, "receipt-current")
    tracker = TaskTracker(store)
    task = await store.get_task("task", **OWNER)
    await SessionCommitRecovery(None)._fail_unclaimed(tracker, task, "missing publication")
    current.verify(await store.get_work("task", "work", **OWNER))
    after = await store.get_task("task", **OWNER)
    assert after.error is None and after.status is task.status


@pytest.mark.asyncio
async def test_cancel_before_recovery_claim_retains_cleanup_and_fences_old_owner(
    store, monkeypatch
):
    old = await claim(store, "receipt-1")
    with bind_work_execution(old):
        await store.requeue_work("task", "work", delta=0, **OWNER)
    await store.request_cancellation(
        "task", cancellable_types={"content_write"}, allow_terminal=False, **OWNER
    )
    assert (await store.get_task("task", **OWNER)).status is TaskStatus.CANCELLING
    assert (await store.get_work("task", "work", **OWNER)).state is WorkState.PENDING
    rejected = await store.start_work(
        "task", "missing", queue_name="Semantic", delivery_token="receipt-new", **OWNER
    )
    assert not rejected.accepted
    assert await store.get_work("task", "missing", **OWNER) is None

    tracker = TaskTracker(store)
    monkeypatch.setattr("openviking.service.task_tracker.get_task_tracker", lambda: tracker)
    middleware = TaskWorkQueueMiddleware()
    handler = AsyncMock(side_effect=AssertionError("cancelled Work entered business handler"))

    async def cleanup():
        execution = get_work_execution()
        assert execution.expected_generation == 2
        assert (await store.get_task("task", **OWNER)).status is TaskStatus.CANCELLING
        with bind_work_execution(old), pytest.raises(StaleTaskExecution):
            await store.record_outcome(
                "task", result=None, error=None, resource_id=None, cancelled=True, **OWNER
            )
        await store.patch_task("task", TaskPatch(auth={"cleaned": True}), **OWNER)
        return ProcessResult.cancelled()

    ctx = process_context("receipt-2")
    ctx.cancel = cleanup
    result = await middleware.process(ctx, handler)
    assert result.outcome is ProcessOutcome.CANCELLED
    handler.assert_not_awaited()
    task = await store.get_task("task", **OWNER)
    assert task.status is TaskStatus.CANCELLED
    assert (await store.get_work("task", "work", **OWNER)).state is WorkState.CANCELLED


@pytest.mark.asyncio
async def test_compile_output_lock_checks_durable_owner_after_waiting(store, monkeypatch):
    from unittest.mock import Mock

    from openviking.service.compile_targets import CompileLifecycle

    old = await claim(store, "receipt-1")
    tracker = TaskTracker(store)
    monkeypatch.setattr("openviking.service.task_tracker.get_task_tracker", lambda: tracker)
    fs = Mock()
    fs._async_agfs.pathlock_release = AsyncMock()

    async def acquire(*args, **kwargs):
        await claim(store, "receipt-2")
        return "output-lease"

    fs._async_agfs.pathlock_acquire_tree = AsyncMock(side_effect=acquire)
    lifecycle = CompileLifecycle(Mock(), fs)
    effect = Mock()
    with bind_work_execution(old), pytest.raises(StaleTaskExecution):
        async with lifecycle._locked_output("viking://resources/output", Mock()):
            effect()
    effect.assert_not_called()
    fs._async_agfs.pathlock_release.assert_awaited_once_with("output-lease")


@pytest.mark.asyncio
async def test_claim_response_can_be_confirmed_without_allocating_again(store):
    first = await claim(store, "receipt-1")
    repeated = await claim(store, "receipt-1")
    assert repeated == first
    work = await store.get_work("task", "work", **OWNER)
    assert work.delivery_generation == 1
    assert work.delivery_token == "receipt-1"


@pytest.mark.asyncio
async def test_delivery_registration_preserves_claim_and_rejects_stale_writer(store):
    old = await claim(store, "receipt-1")
    current = await claim(store, "receipt-2")
    work = WorkRecord(task_id="task", work_id="work", queue_name="Semantic", **OWNER)
    await store.reconcile_delivery(work, **OWNER)
    await store.add_work(work, **OWNER)
    persisted = await store.get_work("task", "work", **OWNER)
    current.verify(persisted)
    assert persisted.state is WorkState.RUNNING
    with bind_work_execution(old), pytest.raises(StaleTaskExecution):
        await store.reconcile_delivery(work, **OWNER)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "write",
    ["start", "patch", "checkpoint", "event", "finish", "requeue", "error", "outcome", "discard"],
)
async def test_superseded_invocation_cannot_write_task_or_work(store, write):
    first = await claim(store, "receipt-1")
    second = await claim(store, "receipt-2")
    assert second.expected_generation == 2
    before = await store.get_task("task", **OWNER)
    with bind_work_execution(first), pytest.raises(StaleTaskExecution):
        if write == "start":
            await store.start_task("task", stage="stale", **OWNER)
        elif write in ("patch", "checkpoint"):
            patch = (
                TaskPatch(stage="stale")
                if write == "patch"
                else TaskPatch(auth={"checkpoint": "stale"})
            )
            await store.patch_task("task", patch, **OWNER)
        elif write == "event":
            await store.record_event("task", "stale", operation=None, **OWNER)
        elif write == "finish":
            await store.finish_work(
                "task",
                "work",
                WorkState.DONE,
                error=None,
                errors=None,
                context_count_delta=1,
                **OWNER,
            )
        elif write == "requeue":
            await store.requeue_work("task", "work", delta=1, **OWNER)
        elif write == "error":
            await store.record_work_error("task", "work", "stale", **OWNER)
        elif write == "discard":
            await store.discard_work("task", "work", **OWNER)
        else:
            await store.record_outcome(
                "task",
                result={"stale": True},
                error=None,
                resource_id=None,
                cancelled=False,
                **OWNER,
            )
    after = await store.get_task("task", **OWNER)
    before.processing_seconds = after.processing_seconds
    assert after == before
    with bind_work_execution(second):
        await store.patch_task("task", TaskPatch(auth={"checkpoint": "current"}), **OWNER)
    assert (await store.get_task("task", **OWNER)).auth["checkpoint"] == "current"


@pytest.mark.asyncio
async def test_late_old_claim_cannot_commit_with_previously_obtained_identity(store):
    first = await claim(store, "receipt-1")
    current = await claim(store, "receipt-2")
    late = await claim(store, "receipt-1")
    assert late.expected_generation == 3
    with bind_work_execution(current), pytest.raises(StaleTaskExecution):
        await store.patch_task("task", TaskPatch(stage="previous"), **OWNER)
    with bind_work_execution(first), pytest.raises(StaleTaskExecution):
        await store.patch_task("task", TaskPatch(stage="old"), **OWNER)
    # 当前 Redis owner 退回原消息后，重新领取可继续前进。
    resumed = await claim(store, "receipt-3")
    with bind_work_execution(resumed):
        await store.patch_task("task", TaskPatch(stage="resumed"), **OWNER)
    assert (await store.get_task("task", **OWNER)).stage == "resumed"


@pytest.mark.asyncio
async def test_missing_execution_cannot_bypass_fencing_but_user_cancel_still_works(store):
    await claim(store, "receipt-1")
    with pytest.raises(StaleTaskExecution):
        await store.patch_task("task", TaskPatch(auth={"checkpoint": "unowned"}), **OWNER)
    with pytest.raises(StaleTaskExecution):
        await store.start_work("task", "work", **OWNER)
    result = await store.request_cancellation(
        "task", cancellable_types={"content_write"}, allow_terminal=False, **OWNER
    )
    assert result.is_applied


@pytest.mark.asyncio
async def test_active_work_requires_real_clear_and_old_execution_cannot_clear(store):
    old = await claim(store, "old")
    await claim(store, "new")
    assert not (await store.settle_work("task", "work", **OWNER)).is_applied
    assert (await store.get_work("task", "work", **OWNER)).is_open()
    with bind_work_execution(old), pytest.raises(StaleTaskExecution):
        await store.settle_work("task", "work", cleared=True, **OWNER)
    await store.settle_work("task", "work", cleared=True, **OWNER)
    assert (await store.get_work("task", "work", **OWNER)).state is WorkState.FAILED


@pytest.mark.asyncio
async def test_inline_producer_keeps_identity_while_child_claims(store, monkeypatch):
    tracker = TaskTracker(store)
    monkeypatch.setattr("openviking.service.task_tracker.get_task_tracker", lambda: tracker)
    seen = []

    async def operation():
        execution = get_work_execution()
        assert execution is not None
        seen.append(execution)
        # 模拟另一个消费者领取子 Work，不继承当前生产者的 ContextVar。
        with bind_work_execution(None):
            child = await claim(store, "child")
        await tracker.patch_task("task", TaskPatch(auth={"checkpoint": "inline"}), **OWNER)
        with bind_work_execution(child):
            await tracker.mark_work_done("task", "work", **OWNER)
        return {"ok": True}

    result, task_id = await run_tracked_operation(
        "content_write",
        operation=operation,
        wait=False,
        existing_task=await store.get_task("task", **OWNER),
        **OWNER,
    )
    assert result["ok"] and task_id == "task"
    assert len(seen) == 1
    assert (await store.get_work("task", seen[0].work_id, **OWNER)).state is WorkState.DONE
    assert get_work_execution() is None


def process_context(token, check=None):
    return ProcessContext(
        queue="Semantic",
        message={
            "id": "message",
            "delivery_token": token,
            "data": json.dumps(
                {
                    "task_id": "task",
                    "_task_work_id": "work",
                    "_task_account_id": "account",
                    "_task_user_id": "user",
                }
            ),
        },
        cancel=AsyncMock(return_value=ProcessResult.cancelled()),
        check_delivery=check,
    )


@pytest.mark.asyncio
async def test_paused_claim_is_checked_before_handler_and_new_owner_progresses(store, monkeypatch):
    tracker = TaskTracker(store)
    monkeypatch.setattr("openviking.service.task_tracker.get_task_tracker", lambda: tracker)
    middleware = TaskWorkQueueMiddleware()
    handler = AsyncMock(return_value=ProcessResult.success())
    stale_check = AsyncMock(side_effect=StaleTaskExecution("Redis owner replaced"))
    with pytest.raises(StaleTaskExecution):
        await middleware.process(process_context("old", stale_check), handler)
    handler.assert_not_awaited()
    await middleware.process(process_context("new", AsyncMock()), handler)
    handler.assert_awaited_once()
    assert (await store.get_work("task", "work", **OWNER)).delivery_generation == 2
    assert get_work_execution() is None


@pytest.mark.asyncio
@pytest.mark.parametrize("confirmation", [True, False])
async def test_unknown_claim_confirms_original_or_returns_original_retry(
    store, monkeypatch, confirmation
):
    tracker = TaskTracker(store)
    monkeypatch.setattr("openviking.service.task_tracker.get_task_tracker", lambda: tracker)
    start = tracker.start_work

    async def lose_response(*args, **kwargs):
        await start(*args, **kwargs)
        raise InternalServiceError("transport_error", None, True)

    start_mock = AsyncMock(side_effect=lose_response)
    monkeypatch.setattr(tracker, "start_work", start_mock)
    if not confirmation:
        monkeypatch.setattr(
            store,
            "get_work",
            AsyncMock(
                side_effect=InternalServiceError(
                    "transport_error",
                    None,
                    False,
                )
            ),
        )
    handler = AsyncMock(return_value=ProcessResult.success())
    result = await TaskWorkQueueMiddleware().process(
        process_context("receipt", AsyncMock()), handler
    )
    assert start_mock.await_count == 1
    assert handler.await_count == int(confirmation)
    assert result.outcome is (ProcessOutcome.SUCCESS if confirmation else ProcessOutcome.RETRY)
    assert get_work_execution() is None


@pytest.mark.asyncio
async def test_cancel_during_claim_commit_preserves_identity_for_cleanup(store, monkeypatch):
    tracker = TaskTracker(store)
    monkeypatch.setattr("openviking.service.task_tracker.get_task_tracker", lambda: tracker)
    start = tracker.start_work
    entered, release = asyncio.Event(), asyncio.Event()

    async def delayed_commit(*args, **kwargs):
        entered.set()
        await release.wait()
        return await start(*args, **kwargs)

    monkeypatch.setattr(tracker, "start_work", delayed_commit)
    handler = AsyncMock(return_value=ProcessResult.success())
    running = asyncio.create_task(
        TaskWorkQueueMiddleware().process(process_context("receipt"), handler)
    )
    await asyncio.wait_for(entered.wait(), 5)
    running.cancel()
    release.set()
    with pytest.raises(asyncio.CancelledError):
        await running
    handler.assert_not_awaited()
    work = await store.get_work("task", "work", **OWNER)
    assert work.state is WorkState.PENDING
    assert work.delivery_generation == 1 and work.delivery_token == "receipt"
    assert get_work_execution() is None


@pytest.mark.asyncio
async def test_sqlite_v1_upgrade_preserves_existing_work_and_auth(tmp_path):
    path = tmp_path / "migrate.db"
    store = SQLiteTaskWorkStore(params={"path": str(path)})
    await store.load()
    await store.create(
        TaskRecord(task_id="task", task_type="content_write", auth={"checkpoint": "saved"}, **OWNER)
    )
    await store.add_work(
        WorkRecord(task_id="task", work_id="work", queue_name="Semantic", **OWNER), **OWNER
    )
    table = store._models.Work.__tablename__
    await store.close()
    with sqlite3.connect(path) as db:
        db.execute(f'ALTER TABLE "{table}" DROP COLUMN delivery_generation')
        db.execute(f'ALTER TABLE "{table}" DROP COLUMN delivery_token')
        db.execute("PRAGMA user_version=1")
    reopened = SQLiteTaskWorkStore(params={"path": str(path)})
    await reopened.load()
    try:
        assert (await reopened.get_task("task", **OWNER)).auth == {"checkpoint": "saved"}
        work = await reopened.get_work("task", "work", **OWNER)
        assert work.delivery_generation == 0 and work.delivery_token is None
        await claim(reopened, "first")
        with sqlite3.connect(path) as db:
            assert db.execute("PRAGMA user_version").fetchone()[0] == 2
    finally:
        await reopened.close()


@pytest.mark.asyncio
async def test_sql_identity_checks_reuse_locked_rows_on_hot_paths(tmp_path):
    from sqlalchemy import event

    store = SQLiteTaskWorkStore(params={"path": str(tmp_path / "cost.db")})
    await store.load()
    await store.create(TaskRecord(task_id="task", task_type="content_write", **OWNER))
    await store.add_work(
        WorkRecord(task_id="task", work_id="work", queue_name="Semantic", **OWNER), **OWNER
    )
    execution = await claim(store, "receipt")
    statements = []

    def record(_connection, _cursor, statement, _parameters, _context, _many):
        statements.append(statement)

    event.listen(store._engine.sync_engine, "before_cursor_execute", record)
    try:
        with bind_work_execution(execution):
            for operation in (
                lambda: store.patch_task("task", TaskPatch(auth={"checkpoint": "saved"}), **OWNER),
                lambda: store.requeue_work("task", "work", delta=1, **OWNER),
            ):
                statements.clear()
                await operation()
                selects = [sql for sql in statements if sql.startswith("SELECT")]
                # 锁校验只读一次 Task、Work；不因 fencing 再读同一行。
                assert sum("FROM ov_tasks \n" in sql for sql in selects) == 1
                assert sum("FROM ov_tasks_works \n" in sql for sql in selects) == 1
    finally:
        event.remove(store._engine.sync_engine, "before_cursor_execute", record)
        await store.close()
