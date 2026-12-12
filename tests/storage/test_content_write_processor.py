from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from openviking.server.identity import RequestContext, Role
from openviking.service import fs_service as fs_module
from openviking.service.fs_service import FSService
from openviking.service.task_store import PersistentTaskStore
from openviking.service.task_tracker import TaskTracker, set_task_tracker
from openviking.storage.errors import LockAcquisitionError
from openviking.storage.queuefs import compile_target_tag_processor as tag_module
from openviking.storage.queuefs.content_write_msg import ContentWriteMsg
from openviking.storage.queuefs.content_write_processor import ContentWriteProcessor
from openviking.storage.queuefs.process_result import ProcessOutcome
from openviking_cli.exceptions import InvalidArgumentError
from openviking_cli.session.user_id import UserIdentifier
from tests.test_task_tracker import _FakeAgfs


def _ctx() -> RequestContext:
    return RequestContext(user=UserIdentifier.the_default_user(), role=Role.USER)


@pytest.mark.asyncio
@pytest.mark.parametrize("operation", ["content_write", "ensure_directory_index"])
async def test_content_write_processor_recovers_checkpoint(monkeypatch, operation):
    tracker = TaskTracker(PersistentTaskStore(_FakeAgfs()))
    set_task_tracker(tracker)
    ctx = _ctx()
    task = await tracker.create(
        "content_write",
        account_id=ctx.account_id,
        user_id=ctx.user.user_id,
        resource_id="viking://resources/output",
    )
    await tracker.start(task.task_id, account_id=ctx.account_id, user_id=ctx.user.user_id)
    await tracker.register_work(
        task.task_id,
        "root-work-1",
        "ContentWrite",
        account_id=ctx.account_id,
        user_id=ctx.user.user_id,
    )
    msg = ContentWriteMsg(
        task_id=task.task_id,
        _task_work_id="root-work-1",
        operation=operation,
        resource_id="viking://resources/output",
        result={"overview_status": "queued", "vector_status": "queued"},
        refresh={"kind": "none", "indexed_levels": [0]},
        account_id=ctx.account_id,
        user_id=ctx.user.user_id,
        role="user",
    )
    fs = fs_module.FSService()
    records = AsyncMock(side_effect=[[], [{"level": 0}], [{"level": 0}]])
    monkeypatch.setattr(fs, "_directory_index_records", records)
    monkeypatch.setattr(
        "openviking.server.dependencies.get_service", lambda: SimpleNamespace(fs=fs)
    )
    monkeypatch.setattr(fs_module, "_DIRECTORY_INDEX_VISIBILITY_POLL_SECONDS", 0)
    processor = ContentWriteProcessor(
        SimpleNamespace(
            _async_agfs=SimpleNamespace(), stat_raw=AsyncMock(return_value={"isDir": True})
        )
    )
    processor._execute_refresh = AsyncMock(
        return_value={"overview_status": "queued", "vector_status": "skipped"}
    )
    data = {"data": msg.to_dict()}

    try:
        await processor._on_dequeue_bound(data)
        await processor._on_dequeue_bound(data)
        await tracker.mark_work_done(
            task.task_id, "root-work-1", account_id=ctx.account_id, user_id=ctx.user.user_id
        )

        restored = await tracker.get(
            task.task_id,
            account_id=ctx.account_id,
            user_id=ctx.user.user_id,
        )
        assert restored is not None
        assert restored.result is not None
        assert restored.result["overview_status"] == "skipped"
        assert restored.result["vector_status"] == (
            "complete" if operation == "ensure_directory_index" else "skipped"
        )
        assert processor._execute_refresh.await_count == 1
    finally:
        set_task_tracker(None)


@pytest.mark.parametrize(
    "pending,prior_retries,expected_delay",
    [
        (False, 0, 5.0),
        (LockAcquisitionError("busy"), 2, 10.0),
        # Legacy messages can have a large combined count before their first index failure.
        (OSError("index offline"), tag_module.MAX_RETRY_ATTEMPTS, 60.0),
    ],
)
async def test_compile_tag_retry_preserves_work_and_progress(
    monkeypatch, pending, prior_retries, expected_delay
):
    """A restarted processor completes the same Work after lag or a transient failure."""
    fs = SimpleNamespace(finalize_compile_directories=AsyncMock(side_effect=[pending, True]))
    manager = SimpleNamespace(enqueue=AsyncMock())
    monkeypatch.setattr(tag_module, "get_queue_manager", lambda: manager)
    retry_sleep = AsyncMock()
    monkeypatch.setattr(tag_module, "sleep", retry_sleep)
    payload = {
        "uri": "viking://resources/output",
        "account_id": "account",
        "user_id": "user",
        "task_id": "tag-task",
        "_task_work_id": "tag-work",
        "last_index_enqueue": 42,
    }
    if prior_retries:
        payload["retry_count"] = prior_retries
    result = await tag_module.CompileTargetTagProcessor(fs).on_dequeue(payload)
    assert result.outcome is ProcessOutcome.REQUEUED
    retry = manager.enqueue.await_args.args[1]
    expected = {**payload, "retry_count": prior_retries + 1}
    if not isinstance(pending, LockAcquisitionError):
        expected["finalize_retry_count"] = 1
    assert retry == expected
    retry_sleep.assert_awaited_once_with(expected_delay)
    result = await tag_module.CompileTargetTagProcessor(fs).on_dequeue(retry)
    assert result.outcome is ProcessOutcome.SUCCESS
    manager.enqueue.assert_awaited_once()


@pytest.mark.parametrize("pending_index", [False, OSError("index offline")])
async def test_compile_tag_lock_wait_does_not_spend_finalize_budget(monkeypatch, pending_index):
    finalize_results = [
        *(LockAcquisitionError("busy") for _ in range(tag_module.MAX_RETRY_ATTEMPTS)),
        pending_index,
        True,
    ]
    fs = SimpleNamespace(finalize_compile_directories=AsyncMock(side_effect=finalize_results))
    manager = SimpleNamespace(enqueue=AsyncMock())
    monkeypatch.setattr(tag_module, "get_queue_manager", lambda: manager)
    monkeypatch.setattr(tag_module, "sleep", AsyncMock())
    delivery = {
        "uri": "viking://resources/output",
        "account_id": "account",
        "user_id": "user",
        "task_id": "tag-task",
        "_task_work_id": "tag-work",
        "last_index_enqueue": 42,
    }

    for _ in finalize_results[:-1]:
        worker = tag_module.CompileTargetTagProcessor(fs)
        assert (await worker.on_dequeue(delivery)).outcome is ProcessOutcome.REQUEUED
        delivery = manager.enqueue.await_args.args[1]
        assert delivery["_task_work_id"] == "tag-work"
        assert delivery["last_index_enqueue"] == 42

    worker = tag_module.CompileTargetTagProcessor(fs)
    assert (await worker.on_dequeue(delivery)).outcome is ProcessOutcome.SUCCESS


@pytest.mark.parametrize(
    "finalize_result,outcome,needle",
    [
        (InvalidArgumentError("Directory summary is empty"), ProcessOutcome.FAILED, "empty"),
        (OSError("store offline"), ProcessOutcome.FAILED, "limit"),
        (False, ProcessOutcome.FAILED, "directory index not visible"),
        (LockAcquisitionError("busy"), ProcessOutcome.REQUEUED, None),
    ],
)
async def test_compile_tag_failure_policy(monkeypatch, finalize_result, outcome, needle):
    """Business errors fail, other transient failures are bounded, and locks keep waiting."""
    fs = SimpleNamespace(finalize_compile_directories=AsyncMock(side_effect=[finalize_result]))
    manager = SimpleNamespace(enqueue=AsyncMock())
    monkeypatch.setattr(tag_module, "get_queue_manager", lambda: manager)
    monkeypatch.setattr(tag_module, "sleep", AsyncMock())
    payload = {
        "uri": "viking://resources/output",
        "account_id": "account",
        "user_id": "user",
        "task_id": "tag-task",
        "_task_work_id": "tag-work",
        "retry_count": tag_module.MAX_RETRY_ATTEMPTS + 10,
        "finalize_retry_count": tag_module.MAX_RETRY_ATTEMPTS - 1,
    }
    result = await tag_module.CompileTargetTagProcessor(fs).on_dequeue(payload)
    assert result.outcome is outcome
    if needle:
        assert result.error is not None and needle in result.error
        manager.enqueue.assert_not_awaited()
    else:
        retry = manager.enqueue.await_args.args[1]
        assert retry == {**payload, "retry_count": tag_module.MAX_RETRY_ATTEMPTS + 11}


async def test_finalize_regenerates_empty_abstract():
    agfs = SimpleNamespace(pathlock_acquire_tree=AsyncMock(return_value={}), pathlock_release=AsyncMock())
    vfs = SimpleNamespace(
        stat_raw=AsyncMock(return_value={"isDir": True}), _ensure_access=AsyncMock(),
        _async_agfs=agfs, _uri_to_path=lambda *a, **k: "/p", write_file=AsyncMock(),
        read_file=AsyncMock(side_effect=["---\ndirectory: viking://resources/out/\n---\n", FileNotFoundError()]),
    )
    svc = SimpleNamespace(
        _ensure_initialized=lambda: vfs, _reject_storage_internal_target=lambda u: None,
        _directory_index_records=AsyncMock(side_effect=RuntimeError("stop")),
    )
    with pytest.raises(RuntimeError, match="stop"):
        await FSService.finalize_compile_directories(svc, "viking://resources/out", _ctx(), progress={})
    assert "compile generated folder" in vfs.write_file.await_args.args[1]


async def test_compile_tag_requeues_and_reacquires_stale_lease(monkeypatch):
    stale = ValueError("invalid lock request: owned lease capability does not match ref 'old'")
    scope = [{"path": "/local/_system/compile_locks/account/output", "kind": "tree"}]
    handoff = {"owner_id": "owner", "covered_paths": scope}
    agfs = AsyncMock()
    agfs.pathlock_adopt.side_effect = [{"lease_ref": "old"}, stale]
    agfs.pathlock_to_handoff.side_effect = stale
    agfs.pathlock_reacquire_batch.return_value = {"lease_ref": "fresh"}
    vfs = SimpleNamespace(_async_agfs=agfs, stat_raw=AsyncMock(return_value={"isDir": True}))
    fs = SimpleNamespace(
        _ensure_initialized=lambda: vfs,
        _compile_target_lock_scope=lambda uri, ctx: (scope, "owner"),
        finalize_compile_directories=AsyncMock(side_effect=[False, True]),
    )
    manager = SimpleNamespace(enqueue=AsyncMock())
    monkeypatch.setattr(tag_module, "get_queue_manager", lambda: manager)
    monkeypatch.setattr(tag_module, "sleep", AsyncMock(side_effect=[None, None]))
    payload = {
        "uri": "viking://resources/output",
        "account_id": "account",
        "user_id": "user",
        "task_id": "tag-task",
        "_task_work_id": "tag-work",
        "target_lock": handoff,
    }
    worker = tag_module.CompileTargetTagProcessor(fs)
    assert (await worker.on_dequeue(payload)).outcome is ProcessOutcome.REQUEUED
    agfs.pathlock_to_handoff.assert_awaited_once_with({"lease_ref": "old"})
    manager.enqueue.assert_awaited_once()
    retry = manager.enqueue.await_args.args[1]
    assert retry["target_lock"] == handoff
    assert (await worker.on_dequeue(retry)).outcome is ProcessOutcome.SUCCESS
    agfs.pathlock_reacquire_batch.assert_awaited_once_with(scope, "owner", timeout_secs=1.0)
    agfs.pathlock_release.assert_awaited_once_with({"lease_ref": "fresh"})
