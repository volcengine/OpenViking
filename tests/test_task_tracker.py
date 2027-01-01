# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

"""Unit tests for TaskTracker."""

import asyncio
import json
import threading
import time
from copy import deepcopy
from unittest.mock import AsyncMock, create_autospec

import pytest
from fastapi import FastAPI
from httpx import ASGITransport, AsyncClient
from sqlalchemy import event
from starlette.requests import Request

from openviking.pyagfs.exceptions import AGFSAlreadyExistsError, AGFSNotFoundError
from openviking.server.identity import RequestContext, Role
from openviking.server.routers import tasks as task_routes
from openviking.service.task.domain import TaskPatch, TaskRecord
from openviking.service.task.store_base import SYSTEM_TASK_ACCOUNT_ID, SYSTEM_TASK_USER_ID
from openviking.service.task.store_file import (
    FileTaskWorkStore,
    _task_from_payload,
    _task_to_payload,
)
from openviking.service.task.store_sqlite import SQLiteTaskWorkStore
from openviking.service.task.tracker import (
    TaskStatus,
    TaskTracker,
    get_task_tracker,
    run_tracked_operation,
    set_task_tracker,
    task_admission,
)
from openviking.service.task.work_index import get_task_context
from openviking_cli.exceptions import DeadlineExceededError, FailedPreconditionError
from openviking_cli.session.user_id import UserIdentifier
from openviking_cli.utils.config.storage_config import StorageConfig

pytestmark = pytest.mark.asyncio


@pytest.fixture(autouse=True)
def clean_singleton():
    """Reset singleton before and after each test."""
    set_task_tracker(None)
    yield
    set_task_tracker(None)


@pytest.fixture
def tracker() -> TaskTracker:
    return TaskTracker(store=FileTaskWorkStore(_FakeAgfs()))


def _owner_kwargs(account_id: str = "acme", user_id: str = "alice"):
    return {
        "account_id": account_id,
        "user_id": user_id,
    }


def _make_ctx(account_id: str = "acme", user_id: str = "alice") -> RequestContext:
    return RequestContext(
        user=UserIdentifier(account_id, user_id),
        role=Role.ADMIN,
    )


def _set_fake_global_tracker() -> TaskTracker:
    tracker = TaskTracker(store=FileTaskWorkStore(_FakeAgfs()))
    set_task_tracker(tracker)
    return tracker


class _FakeAgfs:
    def __init__(self):
        self.files = {}
        self.dirs = {"/", "/local"}
        self.fail_rm = False
        self.mkdir_calls = []
        self.write_calls = []
        self.rm_calls = []

    def mkdir(self, path: str, mode: str = "755"):
        self.mkdir_calls.append({"path": path, "mode": mode})
        self.dirs.add(path.rstrip("/") or "/")
        return {"message": "created", "mode": mode}

    async def mkdir_async(self, path: str, mode: str = "755", *, ctx=None):
        del ctx
        return await asyncio.to_thread(self.mkdir, path, mode)

    def ensure_parent_dirs(self, path: str, mode: str = "755", ctx=None):
        del ctx
        parent = path.rsplit("/", 1)[0] or "/"
        if parent not in self.dirs:
            self.mkdir(parent, mode)
        return {"message": "parent directories ensured", "mode": mode}

    async def ensure_parent_dirs_async(self, path: str, mode: str = "755", *, ctx=None):
        return await asyncio.to_thread(self.ensure_parent_dirs, path, mode, ctx=ctx)

    def write(
        self,
        path: str,
        data,
        max_retries: int = 3,
        *,
        ctx=None,
    ):
        self.write_calls.append(
            {
                "path": path,
                "max_retries": max_retries,
                "ctx": ctx,
            }
        )
        if isinstance(data, str):
            data = data.encode("utf-8")
        self.files[path] = data
        parent = path.rsplit("/", 1)[0] or "/"
        self.dirs.add(parent)
        return "OK"

    async def write_async(self, path: str, data, max_retries: int = 3, *, ctx=None):
        return await asyncio.to_thread(self.write, path, data, max_retries, ctx=ctx)

    def read(self, path: str, offset: int = 0, size: int = -1, stream: bool = False):
        if path not in self.files:
            raise FileNotFoundError(path)
        data = self.files[path]
        if size >= 0:
            return data[offset : offset + size]
        return data[offset:]

    async def read_async(
        self, path: str, offset: int = 0, size: int = -1, stream: bool = False, *, ctx=None
    ):
        del ctx
        return await asyncio.to_thread(self.read, path, offset, size, stream)

    async def cat_async(
        self, path: str, offset: int = 0, size: int = -1, stream: bool = False, *, ctx=None
    ):
        return await self.read_async(path, offset=offset, size=size, stream=stream, ctx=ctx)

    def stat(self, path: str, *, ctx=None):
        del ctx
        if path in self.dirs:
            return {"name": path.rsplit("/", 1)[-1], "size": 0, "isDir": True}
        if path not in self.files:
            raise AGFSNotFoundError(path)
        return {"name": path.rsplit("/", 1)[-1], "size": len(self.files[path]), "isDir": False}

    async def stat_async(self, path: str, *, ctx=None):
        return await asyncio.to_thread(self.stat, path, ctx=ctx)

    def ls(self, path: str = "/"):
        prefix = path.rstrip("/") or "/"
        if prefix not in self.dirs:
            return []
        children = {}
        for directory in self.dirs:
            if directory in {prefix, "/"}:
                continue
            if directory.startswith(prefix + "/"):
                name = directory[len(prefix) + 1 :].split("/", 1)[0]
                if name:
                    children[name] = {
                        "name": name,
                        "path": f"{prefix}/{name}",
                        "is_dir": True,
                        "isDir": True,
                    }
        for file_path in self.files:
            if file_path.startswith(prefix + "/"):
                name = file_path[len(prefix) + 1 :].split("/", 1)[0]
                if name and "/" not in file_path[len(prefix) + 1 :]:
                    children[name] = {
                        "name": name,
                        "path": f"{prefix}/{name}",
                        "is_dir": False,
                        "isDir": False,
                    }
        return list(children.values())

    async def ls_async(self, path: str = "/", ctx=None, **options):
        del ctx, options
        return await asyncio.to_thread(self.ls, path)

    async def rm_async(
        self, path: str, recursive: bool = False, force: bool = False, *, ctx=None
    ):
        return await asyncio.to_thread(self.rm, path, recursive, force, ctx=ctx)

    def rm(
        self,
        path: str,
        recursive: bool = False,
        force: bool = False,
        *,
        ctx=None,
    ):
        self.rm_calls.append(
            {
                "path": path,
                "recursive": recursive,
                "force": force,
                "ctx": ctx,
            }
        )
        if self.fail_rm:
            raise OSError("simulated delete failure")
        if path not in self.files:
            raise AGFSNotFoundError(path)
        del self.files[path]
        return {"message": "removed", "recursive": recursive, "force": force}


class _FakeAgfsExistingDir(_FakeAgfs):
    def mkdir(self, path: str, mode: str = "755"):
        self.mkdir_calls.append({"path": path, "mode": mode})
        normalized = path.rstrip("/") or "/"
        if normalized in self.dirs:
            raise AGFSAlreadyExistsError(f"already exists: {path}")
        self.dirs.add(normalized)
        return {"message": "created", "mode": mode}


# ── Basic CRUD ──


async def test_deletion_guard_refuses_new_tasks_for_deleting_identities(tracker: TaskTracker):
    existing = await tracker.create("add_resource", task_id="replayed", **_owner_kwargs())
    deleting = {("acme", "alice")}

    async def guard(account_id, user_id):
        return (account_id, user_id) in deleting

    tracker.set_deletion_guard(guard)

    with pytest.raises(FailedPreconditionError):
        await tracker.create("add_resource", task_id="late", **_owner_kwargs())
    assert await tracker.get("late", **_owner_kwargs()) is None
    replayed = await tracker.create("add_resource", task_id="replayed", **_owner_kwargs())
    assert replayed.task_id == existing.task_id
    assert await tracker.create("add_resource", **_owner_kwargs(user_id="bob"))
    assert await tracker.create("account_delete", account_id=SYSTEM_TASK_ACCOUNT_ID, user_id="root")


async def test_identity_cleanup_task_creation_allows_deleting_owner(tracker: TaskTracker):
    async def guard(account_id, user_id):
        return (account_id, user_id) == ("acc", "alice")

    tracker.set_deletion_guard(guard)

    task = await tracker.create(
        "user_delete",
        task_id="cleanup",
        account_id="acc",
        user_id="alice",
    )
    assert task.task_id == "cleanup"
    with pytest.raises(FailedPreconditionError):
        await tracker.create("add_resource", account_id="acc", user_id="alice")


async def test_wait_caps_backoff_at_one_second(monkeypatch, tracker: TaskTracker):
    task = await tracker.create("add_resource", task_id="task", **_owner_kwargs())
    original_wait = tracker._wait_for_change
    delays = []

    async def record_delay(changed, delay):
        delays.append(delay)
        if len(delays) == 8:
            await tracker.complete(task.task_id, {}, **_owner_kwargs())

    monkeypatch.setattr(tracker, "_wait_for_change", record_delay)
    completed = await tracker.wait(task.task_id, timeout=10, **_owner_kwargs())
    assert completed.status is TaskStatus.COMPLETED
    assert 0 < delays[0] <= 0.05
    assert max(delays) <= 1.0

    # Local notifications wake all same-owner waiters across loops, ignore
    # non-terminal hints, and do not miss completion between subscribe and read.
    entered: asyncio.Queue[None] = asyncio.Queue()

    async def wait_with_signal(changed, delay):
        entered.put_nowait(None)
        await original_wait(changed, 1)

    monkeypatch.setattr(tracker, "_wait_for_change", wait_with_signal)
    shared = await tracker.create("add_resource", **_owner_kwargs())
    calls = [asyncio.create_task(tracker.wait(shared.task_id, **_owner_kwargs())) for _ in range(2)]
    try:
        for _ in calls:
            await asyncio.wait_for(entered.get(), 1)
        tracker._notify_waiters(shared.task_id, "acme", "alice")
        for _ in calls:
            await asyncio.wait_for(entered.get(), 0.3)
        assert not any(call.done() for call in calls)
        with tracker._wait_notification(shared.task_id, "other", "alice") as foreign:
            await asyncio.to_thread(
                lambda: asyncio.run(tracker.complete(shared.task_id, {}, **_owner_kwargs()))
            )
            results = await asyncio.wait_for(asyncio.gather(*calls), 0.3)
            assert not foreign.done()
        assert all(item.status is TaskStatus.COMPLETED for item in results)
    finally:
        for call in calls:
            call.cancel()
        await asyncio.gather(*calls, return_exceptions=True)

    raced = await tracker.create("add_resource", **_owner_kwargs())
    original_status = tracker.get_task_statuses
    first_read = True

    async def complete_on_first_read(*args, **kwargs):
        nonlocal first_read
        status = await original_status(*args, **kwargs)
        if first_read:
            first_read = False
            await tracker.complete(raced.task_id, {}, **_owner_kwargs())
        return status

    monkeypatch.setattr(tracker, "get_task_statuses", complete_on_first_read)
    raced_result = await asyncio.wait_for(tracker.wait(raced.task_id, **_owner_kwargs()), 0.3)
    assert raced_result.status is TaskStatus.COMPLETED
    monkeypatch.setattr(tracker, "get_task_statuses", original_status)

    while not entered.empty():
        entered.get_nowait()
    pending = await tracker.create("add_resource", **_owner_kwargs())
    cancelled = asyncio.create_task(tracker.wait(pending.task_id, **_owner_kwargs()))
    await asyncio.wait_for(entered.get(), 1)
    cancelled.cancel()
    with pytest.raises(asyncio.CancelledError):
        await cancelled

    monkeypatch.setattr(tracker, "_wait_for_change", original_wait)
    external = await tracker.create("add_resource", **_owner_kwargs())
    peer = TaskTracker(tracker._store)
    waiting = asyncio.create_task(tracker.wait(external.task_id, **_owner_kwargs()))
    await peer.complete(external.task_id, {}, **_owner_kwargs())
    assert (await asyncio.wait_for(waiting, 1.2)).status is TaskStatus.COMPLETED
    with pytest.raises(TimeoutError):
        await tracker.wait(pending.task_id, timeout=0.01, **_owner_kwargs())
    assert not tracker._waiters


async def test_wait_for_task_work_uses_short_initial_poll(monkeypatch, tracker: TaskTracker):
    task = await tracker.create("add_resource", task_id="task", **_owner_kwargs())
    await tracker.start(task.task_id, **_owner_kwargs())
    await tracker.register_work(task.task_id, "work", "Semantic", **_owner_kwargs())
    delays = []

    async def sleep(delay):
        delays.append(delay)
        await tracker.mark_work_done(task.task_id, "work", **_owner_kwargs())

    monkeypatch.setattr(asyncio, "sleep", sleep)

    await tracker.wait_for_task_work(task.task_id, timeout=1, **_owner_kwargs())
    assert 0 < sum(delays) <= 0.05


@pytest.mark.parametrize("failure", ["deletion", "identity-query", "watch-admission"])
async def test_creation_rejected_after_insert_withdraws_the_task(tracker, failure):
    deleting = set()
    store_create = tracker._store.create
    error = ConnectionError("Admission storage unavailable")

    async def guard(account_id, user_id):
        if (account_id, user_id) not in deleting:
            return False
        if failure == "identity-query":
            raise error
        return failure == "deletion"

    async def admitted():
        if deleting and failure == "watch-admission":
            raise error
        return True

    async def create_after_cleanup(task, **kwargs):
        # The check has passed; deletion fences the identity and finishes
        # listing Tasks before this insert lands.
        deleting.add((task.account_id, task.user_id))
        assert await tracker.list_tasks(**_owner_kwargs(), limit=None) == []
        return await store_create(task, **kwargs)

    tracker.set_deletion_guard(guard)
    tracker._store.create = create_after_cleanup

    with task_admission("late", admitted):
        with pytest.raises(
            FailedPreconditionError if failure == "deletion" else ConnectionError
        ) as raised:
            await tracker.create(
                "connector_import", resource_id="resource", task_id="late", **_owner_kwargs()
            )
    if failure != "deletion":
        assert raised.value is error
    assert await tracker.get("late", **_owner_kwargs()) is None
    tracker._store.create = store_create
    deleting.clear()
    retry = await tracker.create_if_no_running("connector_import", "resource", **_owner_kwargs())
    assert [task.task_id for task in await tracker.list_tasks(**_owner_kwargs())] == [retry.task_id]
    assert retry.status is TaskStatus.PENDING


@pytest.mark.parametrize("cancel_at", ["insert", "identity-query", "watch-admission"])
async def test_cancel_during_task_creation_withdraws_the_unaccepted_task(cancel_at):
    entered = asyncio.Event()
    release = threading.Event()
    loop = asyncio.get_running_loop()

    class BlockingAgfs(_FakeAgfs):
        def write(self, path, data, *args, **kwargs):
            if cancel_at == "insert" and json.loads(data)["status"] == "pending":
                loop.call_soon_threadsafe(entered.set)
                assert release.wait(3)
            return super().write(path, data, *args, **kwargs)

    agfs = BlockingAgfs()
    tracker = TaskTracker(FileTaskWorkStore(agfs))
    checks = 0

    async def check():
        nonlocal checks
        checks += 1
        if checks == 2:
            entered.set()
            await asyncio.Event().wait()

    async def guard(account_id, user_id):
        if cancel_at == "identity-query":
            await check()
        return False

    async def admitted():
        if cancel_at == "watch-admission":
            await check()
        return True

    tracker.set_deletion_guard(guard)
    with task_admission("late", admitted):
        running = asyncio.create_task(
            tracker.create("connector_import", task_id="late", **_owner_kwargs())
        )
    try:
        await asyncio.wait_for(entered.wait(), 1)
        running.cancel()
        await asyncio.sleep(0)
        running.cancel()
    finally:
        release.set()
        with pytest.raises(asyncio.CancelledError):
            await asyncio.wait_for(running, 1)

    assert await TaskTracker(FileTaskWorkStore(agfs)).list_tasks(**_owner_kwargs()) == []


async def test_admission_gates_only_its_own_task_id(tracker: TaskTracker):
    async def refused():
        return False

    with task_admission("run-1", refused):
        with pytest.raises(FailedPreconditionError):
            await tracker.create("add_resource", task_id="run-1", **_owner_kwargs())
        assert await tracker.create("add_resource", task_id="other", **_owner_kwargs())
    assert await tracker.get("run-1", **_owner_kwargs()) is None
    assert await tracker.create("add_resource", task_id="run-1", **_owner_kwargs())


async def test_patch_stage_and_record_owner_cancelled(tracker: TaskTracker):
    task = await tracker.create("add_resource", **_owner_kwargs())
    await tracker.start(task.task_id, stage="queued")
    await tracker.patch_task(task.task_id, TaskPatch(stage="parsing"), **_owner_kwargs())
    retrieved = await tracker.get(task.task_id)
    assert retrieved is not None
    assert retrieved.status == TaskStatus.RUNNING
    assert retrieved.stage == "parsing"

    await tracker.record_cancelled(task.task_id)
    cancelled = await tracker.get(task.task_id)
    assert cancelled is not None
    assert cancelled.status == TaskStatus.CANCELLED
    assert cancelled.stage == "parsing"


async def test_patch_task_updates_fields_and_dispatch_marker_atomically(tracker: TaskTracker):
    task = await tracker.create("content_write", **_owner_kwargs())
    await tracker.start(task.task_id)

    patch = await tracker.patch_task(
        task.task_id,
        TaskPatch(
            result={"semantic_status": "deferred", "vector_status": "queued"},
            stage="dispatched",
            meta={"request": {"attempt": 1}},
            auth={"source": "content_write"},
            add_enqueue_complete_work_ids=frozenset({"root-work-1"}),
        ),
        **_owner_kwargs(),
    )

    assert patch.is_applied
    stored = await tracker.get(task.task_id, **_owner_kwargs())
    assert stored is not None
    assert stored.status == TaskStatus.RUNNING
    assert stored.result == {"semantic_status": "deferred", "vector_status": "queued"}
    assert stored.stage == "dispatched"
    assert stored.meta == {"request": {"attempt": 1}}
    assert await tracker.get_task_auth(task.task_id, **_owner_kwargs()) == {
        "source": "content_write",
        "enqueue_complete_work_ids": ["root-work-1"],
    }
    assert await tracker.is_enqueue_complete(task.task_id, "root-work-1", **_owner_kwargs())

    cleared = await tracker.patch_task(
        task.task_id,
        TaskPatch(clear_fields=frozenset({"result", "stage"})),
        **_owner_kwargs(),
    )

    assert cleared.is_applied
    stored = await tracker.get(task.task_id, **_owner_kwargs())
    assert stored is not None
    assert stored.result is None
    assert stored.stage is None


async def test_task_status_bypass_reads_persisted_state_without_refreshing_cache():
    agfs = _FakeAgfs()
    writer = TaskTracker(FileTaskWorkStore(agfs))
    reader = TaskTracker(FileTaskWorkStore(agfs))
    owner = _owner_kwargs()
    task = await writer.create("compile", **owner)
    key = (task.task_id, owner["account_id"], owner["user_id"])
    await writer.start(task.task_id, **owner)
    assert await reader.get_task_statuses([key]) == {key: TaskStatus.RUNNING}

    await writer.complete(task.task_id, {}, **owner)
    assert await reader.get_task_statuses([key], bypass_cache=True) == {key: TaskStatus.COMPLETED}
    assert await reader.get_task_statuses([key]) == {key: TaskStatus.RUNNING}


async def test_complete_task(tracker: TaskTracker):
    owner = _owner_kwargs()
    task = await tracker.create("session_commit", resource_id="s1", **owner)
    pending = await tracker.get(task.task_id, **owner)
    assert pending is not None
    assert pending.status == TaskStatus.PENDING
    assert pending.task_type == "session_commit"
    assert pending.resource_id == "s1"
    assert await tracker.has_running("session_commit", "s1", **owner)
    assert await tracker.get_task_statuses(
        [
            (task.task_id, owner["account_id"], owner["user_id"]),
            (task.task_id, "other-acct", owner["user_id"]),
        ]
    ) == {(task.task_id, owner["account_id"], owner["user_id"]): TaskStatus.PENDING}

    await tracker.start(task.task_id, **owner)
    running = await tracker.get(task.task_id, **owner)
    assert running is not None
    assert running.status == TaskStatus.RUNNING
    assert await tracker.has_running("session_commit", "s1", **owner)
    assert await tracker.get_task_statuses(
        [
            (task.task_id, owner["account_id"], owner["user_id"]),
            (task.task_id, "other-acct", owner["user_id"]),
        ]
    ) == {(task.task_id, owner["account_id"], owner["user_id"]): TaskStatus.RUNNING}

    await tracker.complete(task.task_id, {"memories_extracted": 3}, **owner)
    completed = await tracker.get(task.task_id, **owner)
    assert completed is not None
    assert completed.status == TaskStatus.COMPLETED
    assert completed.stage == "completed"
    assert completed.result == {"memories_extracted": 3}
    assert not await tracker.has_running("session_commit", "s1", **owner)


async def test_complete_task_updates_resource_id(tracker: TaskTracker):
    task = await tracker.create("add_resource", resource_id=None, **_owner_kwargs())

    await tracker.complete(
        task.task_id,
        {"root_uri": "viking://resources/real-title"},
        resource_id="viking://resources/real-title",
    )

    retrieved = await tracker.get(task.task_id)
    assert retrieved is not None
    assert retrieved.resource_id == "viking://resources/real-title"
    assert await tracker.list_tasks(resource_id="viking://resources/real-title") == [retrieved]


async def test_task_result_redacts_user_key(tracker: TaskTracker):
    task = await tracker.create("admin_reindex", **_owner_kwargs())
    await tracker.complete(
        task.task_id,
        {
            "created_users": [{"account_id": "acme", "user_id": "bob", "user_key": "secret-key"}],
            "nested": {"user_key": "nested-secret"},
        },
    )

    retrieved = await tracker.get(task.task_id)

    assert retrieved is not None
    assert retrieved.result == {
        "created_users": [{"account_id": "acme", "user_id": "bob"}],
        "nested": {},
    }
    assert "user_key" not in json.dumps(retrieved.to_dict())


@pytest.mark.parametrize(
    ("message", "public_error"),
    [
        pytest.param(
            "Provider errors: sk-ant-example, ghp_example, xoxb-example, Bearer example",
            "Provider errors: [REDACTED], [REDACTED], [REDACTED], [REDACTED]",
            id="credentials",
        ),
        pytest.param("x" * 1000, "x" * 500 + "...[truncated]", id="oversized"),
        pytest.param("LLM timeout after 30s", "LLM timeout after 30s", id="safe"),
    ],
)
async def test_fail_task(tracker: TaskTracker, message, public_error):
    owner = _owner_kwargs()
    task = await tracker.create("session_commit", resource_id="s1", **owner)
    await tracker.start(task.task_id, **owner)
    await tracker.fail(task.task_id, message, **owner)
    failed = await tracker.get(task.task_id, **owner)
    assert failed is not None
    assert failed.status == TaskStatus.FAILED
    assert failed.stage == "failed"
    assert failed.to_dict()["error"] == public_error
    assert not await tracker.has_running("session_commit", "s1", **owner)


async def test_cancel_compile_target_tag_settles_queued_work(tracker: TaskTracker):
    """Identity deletion must not wait for a tag delivery that is still queued."""
    task = await tracker.create("compile_target_tag", **_owner_kwargs())
    await tracker.register_work(task.task_id, "work", "CompileTargetTag", **_owner_kwargs())

    cancelled = await tracker.cancel(task.task_id, **_owner_kwargs())

    assert cancelled.status is TaskStatus.CANCELLED


async def test_mark_externally_cancelled_task_without_enabling_active_cancel(
    tracker: TaskTracker,
):
    task = await tracker.create("external_only", **_owner_kwargs())
    await tracker.start(task.task_id)

    with pytest.raises(ValueError, match="does not support cancellation"):
        await tracker.cancel(task.task_id, **_owner_kwargs())

    await tracker.mark_cancelled(task.task_id, **_owner_kwargs())

    retrieved = await tracker.get(task.task_id)
    assert retrieved is not None
    assert retrieved.status == TaskStatus.CANCELLED
    assert retrieved.stage is None


async def test_list_tasks_filters_by_owner(tracker: TaskTracker):
    await tracker.create(
        "session_commit",
        resource_id="alice-task",
        account_id="acme",
        user_id="alice",
    )
    await tracker.create(
        "session_commit",
        resource_id="bob-task",
        account_id="acme",
        user_id="bob",
    )

    tasks = await tracker.list_tasks(account_id="acme", user_id="alice")

    assert len(tasks) == 1
    assert tasks[0].resource_id == "alice-task"


async def test_list_limit(tracker: TaskTracker):
    for i in range(10):
        await tracker.create(
            "session_commit",
            resource_id=f"s{i}",
            meta={"nested": {"values": [i]}},
            **_owner_kwargs(),
        )
    await tracker.create("add_resource", resource_id="s9", **_owner_kwargs())
    assert len(await tracker.list_tasks()) == 11

    tasks = await tracker.list_tasks(task_type="session_commit", limit=3)
    assert [task.resource_id for task in tasks] == ["s9", "s8", "s7"]
    tasks[0].meta["nested"]["values"].append("changed")
    await tracker.start(tasks[0].task_id)
    current = await tracker.list_tasks(
        task_type="session_commit", resource_id="s9", status="running"
    )
    assert [task.task_id for task in current] == [tasks[0].task_id]
    assert not await tracker.list_tasks(
        task_type="session_commit", resource_id="s9", status="pending"
    )
    assert current[0].meta["nested"]["values"] == [9]
    assert current[0].status == TaskStatus.RUNNING
    assert tasks[0].status == TaskStatus.PENDING


async def test_list_can_hide_internal_tasks_before_limit(tracker: TaskTracker):
    visible = await tracker.create("add_resource", meta={}, **_owner_kwargs())
    internal = await tracker.create("add_resource", meta={"internal": True}, **_owner_kwargs())

    assert [task.task_id for task in await tracker.list_tasks(limit=1)] == [internal.task_id]
    assert [task.task_id for task in await tracker.list_tasks(limit=1, include_internal=False)] == [
        visible.task_id
    ]


# ── Duplicate detection ──


async def test_create_if_no_running_isolated_by_owner(tracker: TaskTracker):
    alice_task = await tracker.create_if_no_running(
        "reindex",
        "viking://resources/demo",
        account_id="acme",
        user_id="alice",
    )
    bob_task = await tracker.create_if_no_running(
        "reindex",
        "viking://resources/demo",
        account_id="acme",
        user_id="bob",
    )

    assert alice_task is not None
    assert bob_task is not None
    assert alice_task.task_id != bob_task.task_id

    replay = await tracker.create_if_no_running(
        "reindex",
        "viking://resources/demo",
        account_id="acme",
        user_id="alice",
        task_id=alice_task.task_id,
    )
    assert replay.task_id == alice_task.task_id
    with pytest.raises(ValueError, match="Task ID belongs to another operation"):
        await tracker.create_if_no_running(
            "reindex",
            "viking://resources/other",
            account_id="acme",
            user_id="alice",
            task_id=alice_task.task_id,
        )


# ── Serialization ──


async def test_to_dict(tracker: TaskTracker):
    task = await tracker.create(
        "session_commit",
        resource_id="s1",
        auth={"provider": "git_http_basic", "password": "secret"},
        **_owner_kwargs(),
    )
    d = task.to_dict()
    assert d["task_id"] == task.task_id
    assert d["status"] == "pending"
    assert d["task_type"] == "session_commit"
    assert d["resource_id"] == "s1"
    assert d["stage"] is None
    assert isinstance(d["created_at"], float)
    assert isinstance(d["updated_at"], float)
    assert isinstance(d["created_at_iso"], str)
    assert "T" in d["created_at_iso"]
    assert isinstance(d["updated_at_iso"], str)
    assert "account_id" not in d
    assert "user_id" not in d
    assert "auth" not in d
    assert await tracker.get_task_auth(task.task_id, **_owner_kwargs()) == {
        "provider": "git_http_basic",
        "password": "secret",
    }
    await tracker.patch_task(
        task.task_id,
        TaskPatch(auth={"external_task_id": "session-1"}),
        **_owner_kwargs(),
    )
    assert await tracker.get_task_auth(task.task_id, **_owner_kwargs()) == {
        "provider": "git_http_basic",
        "password": "secret",
        "external_task_id": "session-1",
    }
    assert (await tracker.get(task.task_id, **_owner_kwargs())).auth == {}
    assert (await tracker.list_tasks(**_owner_kwargs()))[0].auth == {}


async def test_public_serialization_skips_private_payloads(tracker: TaskTracker):
    class PrivatePayload(dict):
        def items(self):
            raise AssertionError("Private payload was traversed")

        def __deepcopy__(self, memo):
            raise AssertionError("Private payload was copied")

    task = await tracker.create("session_commit", **_owner_kwargs())
    task.auth = PrivatePayload()
    task._extra_fields = PrivatePayload()
    task.meta = {"nested": [{"user_key": "secret", "api_key": "compile-key", "values": [1]}]}
    task.result = {"nested": [{"user_key": "secret", "api_key": "compile-key", "values": [2]}]}

    public = task.to_dict()
    assert set(public) == {
        "processing_seconds",
        "task_id",
        "task_type",
        "status",
        "created_at",
        "updated_at",
        "resource_id",
        "meta",
        "stage",
        "result",
        "error",
        "created_at_iso",
        "updated_at_iso",
    }
    assert public["meta"] == {"nested": [{"values": [1]}]}
    assert public["result"] == {"nested": [{"values": [2]}]}
    public["meta"]["nested"][0]["values"].append(3)
    public["result"]["nested"][0]["values"].append(4)
    assert task.meta["nested"][0]["values"] == [1]
    assert task.result["nested"][0]["values"] == [2]


# ── TTL / Eviction ──


@pytest.mark.parametrize("cleanup_history", [True, False])
async def test_periodic_history_cleanup(tracker, monkeypatch, cleanup_history):
    # End the loop after one sweep reaches the Task store.
    task_cleanup = AsyncMock(side_effect=asyncio.CancelledError)
    monkeypatch.setattr(tracker._store, "delete_expired", task_cleanup)
    monkeypatch.setattr(tracker, "CLEANUP_INTERVAL", 0)

    tracker.start_cleanup_loop(cleanup_history=cleanup_history)
    try:
        if cleanup_history:
            await asyncio.wait_for(tracker._cleanup_task, timeout=1)
            task_cleanup.assert_awaited_once()
        else:
            assert tracker._cleanup_task is None
            task_cleanup.assert_not_awaited()
    finally:
        await tracker.stop_background_loops()


@pytest.mark.parametrize("already_missing", [False, True])
async def test_evict_expired_completed(already_missing, monkeypatch):
    agfs = _FakeAgfs()
    writer = TaskTracker(store=FileTaskWorkStore(agfs))
    task = await writer.create("session_commit", **_owner_kwargs())
    await writer.start(task.task_id)
    await writer.complete(task.task_id, {})
    path = f"/local/acme/_system/tasks/alice/{task.task_id}.json"
    payload = json.loads(agfs.files[path])
    payload["updated_at"] = time.time() - writer.TTL_COMPLETED - 1
    agfs.files[path] = json.dumps(payload).encode()

    tracker = TaskTracker(store=FileTaskWorkStore(agfs))
    assert (await tracker.get(task.task_id, **_owner_kwargs())).status is TaskStatus.COMPLETED
    if already_missing:
        remove = agfs.rm

        def remove_after_other_worker(path, *args, **kwargs):
            del agfs.files[path]
            return remove(path, *args, **kwargs)

        monkeypatch.setattr(agfs, "rm", remove_after_other_worker)

    assert (await tracker.delete_expired()).deleted_count == 1
    assert await tracker.get(task.task_id, **_owner_kwargs()) is None
    assert path not in agfs.files


async def test_completed_compile_task_keeps_oneoff_snapshots_for_expiry():
    agfs = _FakeAgfs()
    tracker = TaskTracker(store=FileTaskWorkStore(agfs))
    task = await tracker.create(
        "compile",
        auth={
            "external_request_private": {"api_key": "secret"},
            "compile_execution": {
                "phase": "finished",
                "snapshots": {
                    "start_snapshot": "a" * 40,
                    "finish_snapshot": "b" * 40,
                    "skill_snapshot_id": None,
                },
            },
        },
        **_owner_kwargs(),
    )
    await tracker.complete(task.task_id, {"ok": True}, **_owner_kwargs())

    assert await tracker.get_task_auth(task.task_id, **_owner_kwargs()) == {
        "compile_execution": {
            "snapshots": {"start_snapshot": "a" * 40, "finish_snapshot": "b" * 40}
        }
    }

    path = f"/local/acme/_system/tasks/alice/{task.task_id}.json"
    payload = json.loads(agfs.files[path])
    payload["updated_at"] = time.time() - tracker.TTL_COMPLETED - 1
    agfs.files[path] = json.dumps(payload).encode()

    deleted = await TaskTracker(store=FileTaskWorkStore(agfs)).delete_expired()
    assert [(item.start_snapshot, item.finish_snapshot) for item in deleted.deleted] == [
        ("a" * 40, "b" * 40)
    ]


async def test_delete_expired_retries_after_persistent_delete_fails():
    agfs = _FakeAgfs()
    writer = TaskTracker(store=FileTaskWorkStore(agfs))
    task = await writer.create("session_commit", **_owner_kwargs())
    await writer.start(task.task_id)
    await writer.complete(task.task_id, {})
    path = f"/local/acme/_system/tasks/alice/{task.task_id}.json"
    payload = json.loads(agfs.files[path])
    payload["updated_at"] = time.time() - writer.TTL_COMPLETED - 1
    agfs.files[path] = json.dumps(payload).encode()
    tracker = TaskTracker(store=FileTaskWorkStore(agfs))
    agfs.fail_rm = True

    with pytest.raises(OSError, match="simulated delete failure"):
        await tracker.delete_expired()
    assert await tracker.get(task.task_id, **_owner_kwargs()) is not None

    agfs.fail_rm = False
    assert (await tracker.delete_expired()).deleted_count == 1

    assert await tracker.get(task.task_id, **_owner_kwargs()) is None
    assert all(call["ctx"]["disable_auto_pathlock"] == "true" for call in agfs.rm_calls)


async def test_evict_keeps_recent_completed_with_bounded_reads(monkeypatch):
    agfs = _FakeAgfs()
    writer = TaskTracker(FileTaskWorkStore(agfs))
    for index in range(4):
        task = await writer.create("session_commit", task_id=f"task-{index}", **_owner_kwargs())
        await writer.complete(task.task_id, {}, **_owner_kwargs())
    tracker = TaskTracker(FileTaskWorkStore(agfs))
    monkeypatch.setattr(tracker, "CLEANUP_BATCH", 2)
    for task_id in ("task-0", "task-1"):
        await tracker.get(task_id, **_owner_kwargs())
    read = create_autospec(agfs.read, side_effect=agfs.read)
    monkeypatch.setattr(agfs, "read", read)

    first = await tracker.delete_expired()
    assert first.scanned == 2 and first.deleted_count == 0
    assert read.call_count == 0
    second = await tracker.delete_expired()
    assert second.scanned == 2 and second.deleted_count == 0
    assert read.call_count == 2
    assert len(agfs.files) == 4


async def test_get_task_tracker_requires_service_initialization():
    with pytest.raises(RuntimeError, match="TaskTracker not initialized"):
        get_task_tracker()


async def test_wait_timeout_preserves_recorded_operation_result(tracker):
    set_task_tracker(tracker)
    state = {}

    async def operation():
        context = get_task_context()
        state["task_id"] = context.task_id
        await tracker.register_work(
            context.task_id,
            "child-work",
            "Semantic",
            account_id=context.account_id,
            user_id=context.user_id,
        )
        return {"status": "success", "root_uri": "resource-result"}

    with pytest.raises(DeadlineExceededError) as caught:
        await run_tracked_operation(
            "content_write",
            account_id="acme",
            user_id="alice",
            operation=operation,
            wait=True,
            timeout=0,
        )

    task = await tracker.get(state["task_id"], **_owner_kwargs())
    assert "task_id" not in caught.value.details
    assert task.status is TaskStatus.RUNNING
    assert task.result == {
        "status": "success",
        "root_uri": "resource-result",
        "task_id": state["task_id"],
    }


async def test_accept_failed_result_returns_structured_partial_result(tracker):
    set_task_tracker(tracker)
    workers = []

    async def operation():
        context = get_task_context()
        await tracker.register_work(
            context.task_id,
            "embedding-work",
            "Embedding",
            account_id=context.account_id,
            user_id=context.user_id,
        )

        async def fail_work():
            await asyncio.sleep(0)
            await tracker.mark_work_failed(
                context.task_id,
                "embedding-work",
                "embedding failed",
                account_id=context.account_id,
                user_id=context.user_id,
            )

        workers.append(asyncio.create_task(fail_work()))
        return {
            "status": "completed",
            "failed_records": 1,
            "warnings": ["Embedding queue failed during reindex: embedding failed"],
        }

    result, task_id = await run_tracked_operation(
        "admin_reindex",
        account_id="acme",
        user_id="alice",
        operation=operation,
        wait=True,
        accept_failed_result=lambda value: (
            isinstance(value, dict) and value.get("failed_records", 0) > 0
        ),
    )

    assert result["failed_records"] == 1
    task = await tracker.wait(task_id, **_owner_kwargs(), timeout=1)
    assert task.status is TaskStatus.FAILED
    assert task.result["failed_records"] == 1
    await asyncio.gather(*workers)


@pytest.mark.parametrize(
    ("raised", "expected_message"),
    [
        (TimeoutError("operation timed out"), "operation timed out"),
        (DeadlineExceededError("queue processing", 0.1), "Queue processing timed out after 0.1s"),
    ],
)
async def test_operation_timeout_marks_task_failed(tracker, raised, expected_message):
    set_task_tracker(tracker)
    state = {}

    async def operation():
        state["task_id"] = get_task_context().task_id
        raise raised

    with pytest.raises(type(raised)):
        await run_tracked_operation(
            "content_write",
            account_id="acme",
            user_id="alice",
            operation=operation,
            wait=True,
            timeout=0.1,
        )

    task = await tracker.get(state["task_id"], **_owner_kwargs())
    assert task.status is TaskStatus.FAILED
    assert task.error == expected_message


async def test_wait_false_still_finishes_top_level_operation(tracker):
    set_task_tracker(tracker)
    started = asyncio.Event()
    release = asyncio.Event()

    async def operation():
        started.set()
        await release.wait()
        return {"status": "success", "value": 1}

    running = asyncio.create_task(
        run_tracked_operation(
            "content_write",
            account_id="acme",
            user_id="alice",
            operation=operation,
            wait=False,
        )
    )
    await asyncio.wait_for(started.wait(), timeout=1)
    assert not running.done()

    release.set()
    (result, task_id) = await asyncio.wait_for(running, timeout=1)
    assert result == {"status": "success", "value": 1, "task_id": task_id}
    completed = await tracker.get(task_id, **_owner_kwargs())
    assert completed.status is TaskStatus.COMPLETED
    assert completed.result == {
        "status": "success",
        "value": 1,
        "task_id": task_id,
    }


@pytest.mark.parametrize("cancel_status", ["pending", "running"])
async def test_cancel_during_operation_startup_settles_persisted_task(cancel_status):
    """Cancellation must not orphan a task whose store write has already started."""
    started = asyncio.Event()
    release = threading.Event()
    loop = asyncio.get_running_loop()

    class BlockingAgfs(_FakeAgfs):
        def write(self, path, data, *args, **kwargs):
            if json.loads(data)["status"] == cancel_status:
                loop.call_soon_threadsafe(started.set)
                assert release.wait(3)
            return super().write(path, data, *args, **kwargs)

    agfs = BlockingAgfs()
    tracker = TaskTracker(FileTaskWorkStore(agfs))
    set_task_tracker(tracker)
    operation_called = False

    async def operation():
        nonlocal operation_called
        operation_called = True
        return {"ok": True}

    running = asyncio.create_task(
        run_tracked_operation("content_write", **_owner_kwargs(), operation=operation, wait=False)
    )
    try:
        await asyncio.wait_for(started.wait(), 1)
        running.cancel()
        await asyncio.sleep(0)
        running.cancel()
    finally:
        release.set()
        with pytest.raises(asyncio.CancelledError):
            await asyncio.wait_for(running, 1)

    assert not operation_called
    persisted = await TaskTracker(FileTaskWorkStore(agfs)).list_tasks(**_owner_kwargs())
    assert len(persisted) == 1
    assert persisted[0].status is TaskStatus.FAILED
    assert persisted[0].error == "CancelledError"
    assert (
        await tracker.wait(persisted[0].task_id, **_owner_kwargs(), timeout=0)
    ).status is TaskStatus.FAILED


async def test_operation_start_failure_settles_created_task():
    class FailingAgfs(_FakeAgfs):
        def write(self, path, data, *args, **kwargs):
            if json.loads(data)["status"] == "running":
                raise OSError("start write failed")
            return super().write(path, data, *args, **kwargs)

    tracker = TaskTracker(FileTaskWorkStore(FailingAgfs()))
    set_task_tracker(tracker)

    async def operation():
        pytest.fail("operation must not run after start fails")

    with pytest.raises(OSError, match="start write failed"):
        await run_tracked_operation(
            "content_write", **_owner_kwargs(), operation=operation, wait=False
        )

    tasks = await tracker.list_tasks(**_owner_kwargs())
    assert len(tasks) == 1
    assert tasks[0].status is TaskStatus.FAILED
    assert tasks[0].error == "start write failed"


@pytest.mark.parametrize("timeout", [0, 0.01])
async def test_wait_timeout_excludes_operation_time_for_completed_task(tracker, timeout):
    set_task_tracker(tracker)
    workers = []

    async def operation():
        await asyncio.sleep(0.02)
        context = get_task_context()
        await tracker.wait_for_task_work(
            context.task_id, exclude_work_id=context.work_id, timeout=0, **_owner_kwargs()
        )
        if timeout:
            await tracker.register_work(
                context.task_id,
                "embedding",
                "Embedding",
                account_id="acme",
                user_id="alice",
            )

            async def complete_work():
                await asyncio.sleep(0.001)
                await tracker.mark_work_done(
                    context.task_id,
                    "embedding",
                    account_id="acme",
                    user_id="alice",
                )

            workers.append(asyncio.create_task(complete_work()))
        return {"status": "success", "vector_status": "queued" if timeout else "skipped"}

    result, task_id = await run_tracked_operation(
        "content_write",
        account_id="acme",
        user_id="alice",
        operation=operation,
        wait=True,
        timeout=timeout,
        return_terminal_result=True,
    )

    assert result["status"] == "success"
    assert "task_id" not in result
    assert result["vector_status"] == ("complete" if timeout else "skipped")
    if timeout:
        assert result["queue_status"]["Embedding"]["processed"] == 1
    completed = await tracker.wait(task_id, **_owner_kwargs(), timeout=0)
    assert completed.status is TaskStatus.COMPLETED
    assert completed.result["status"] == "success"
    assert completed.result["task_id"] == task_id
    await asyncio.gather(*workers)


async def test_multiple_queue_waits_share_budget_and_leave_task_pollable(tracker):
    set_task_tracker(tracker)
    state = {}

    async def operation():
        task_id = get_task_context().task_id
        state["task_id"] = task_id
        await tracker.register_work(task_id, "first", "Semantic", **_owner_kwargs())
        # Exhaust the budget on a caught wait, then make the first Work complete.
        with pytest.raises(TimeoutError):
            await tracker.wait_for_work(task_id, ["first"], timeout=0.01)
        await tracker.mark_work_done(task_id, "first", **_owner_kwargs())
        await tracker.register_work(task_id, "second", "Embedding", **_owner_kwargs())
        with pytest.raises(TimeoutError):
            await tracker.wait_for_task_work(task_id, timeout=60)
        return {"status": "success"}

    with pytest.raises(DeadlineExceededError) as caught:
        await asyncio.wait_for(
            run_tracked_operation(
                "content_write",
                **_owner_kwargs(),
                operation=operation,
                wait=True,
                timeout=0.01,
            ),
            timeout=1,
        )
    assert "task_id" not in caught.value.details
    task = await tracker.get(state["task_id"], **_owner_kwargs())
    assert task.status is TaskStatus.RUNNING
    assert task.error is None
    await tracker.mark_work_done(task.task_id, "second", **_owner_kwargs())
    assert (
        await tracker.wait(task.task_id, **_owner_kwargs(), timeout=0)
    ).status is TaskStatus.COMPLETED


async def test_persistent_store_cross_tracker_visibility_after_cancelled_write(monkeypatch):
    agfs = _FakeAgfs()
    store = FileTaskWorkStore(agfs)
    tracker1 = TaskTracker(store=store)
    tracker2 = TaskTracker(store=store)

    task = await tracker1.create("session_commit", resource_id="sess-123", **_owner_kwargs())
    await tracker1.start(task.task_id, account_id="acme", user_id="alice")
    entered, release = threading.Event(), threading.Event()
    write = agfs.write

    def blocked_write(*args, **kwargs):
        entered.set()
        assert release.wait(timeout=3)
        return write(*args, **kwargs)

    monkeypatch.setattr(agfs, "write", blocked_write)
    completing = asyncio.create_task(
        tracker1.complete(task.task_id, {"ok": True}, **_owner_kwargs())
    )
    try:
        assert await asyncio.to_thread(entered.wait, 3)
        completing.cancel()
        await asyncio.sleep(0)
        assert not completing.done()
        assert (await tracker2.get(task.task_id, **_owner_kwargs())).status is TaskStatus.RUNNING
        release.set()
        with pytest.raises(asyncio.CancelledError):
            await completing
    finally:
        release.set()
        await asyncio.gather(completing, return_exceptions=True)

    loaded = await tracker2.get(task.task_id, account_id="acme", user_id="alice")

    assert loaded is not None
    assert loaded.status == TaskStatus.COMPLETED
    assert loaded.result == {"ok": True}
    restored = await TaskTracker(FileTaskWorkStore(agfs)).get(task.task_id, **_owner_kwargs())
    assert restored.status is TaskStatus.COMPLETED
    assert restored.result == loaded.result


@pytest.mark.parametrize(
    "extra",
    [
        {
            "operation_id": "operation-1",
            "parent_task_id": "parent-1",
            "attempt_number": 2,
            "error_info": {"category": "network", "retryable": True},
        },
        {"future_field": {"values": [1, 2]}, "_extra_fields": {"reserved": True}},
    ],
)
async def test_persistent_task_extensions_survive_updates(extra):
    agfs = _FakeAgfs()
    store = FileTaskWorkStore(agfs)
    writer = TaskTracker(store=store)
    task = await writer.create("session_commit", **_owner_kwargs())
    path = f"/local/acme/_system/tasks/alice/{task.task_id}.json"
    payload = json.loads(agfs.files[path])
    payload.update(extra)
    agfs.files[path] = json.dumps(payload).encode()
    original = agfs.files[path]

    reader = TaskTracker(store=FileTaskWorkStore(agfs))
    loaded = await reader.get(task.task_id, **_owner_kwargs())
    assert loaded is not None
    assert loaded.status == TaskStatus.PENDING
    assert not (set(extra) & set(loaded.to_dict()))
    assert len(await reader.list_tasks(**_owner_kwargs())) == 1
    assert await reader.get(task.task_id, account_id="acme", user_id="bob") is None
    assert agfs.files[path] == original

    await reader.start(task.task_id, **_owner_kwargs())
    await reader.complete(task.task_id, {"ok": True}, **_owner_kwargs())
    saved = json.loads(agfs.files[path])
    assert saved["status"] == "completed"
    assert saved["result"] == {"ok": True}
    assert {key: saved[key] for key in extra} == extra
    reloaded = await TaskTracker(store=FileTaskWorkStore(agfs)).get(task.task_id, **_owner_kwargs())
    assert reloaded is not None
    assert reloaded.status == TaskStatus.COMPLETED
    assert {key: _task_to_payload(reloaded)[key] for key in extra} == extra


async def test_task_extension_payload_is_defensively_copied():
    payload = {
        "task_id": "task-1",
        "task_type": "session_commit",
        "status": "pending",
        "future_field": {"values": [1]},
        "meta": {"values": [2]},
    }
    original = deepcopy(payload)
    record = _task_from_payload(payload)
    record._extra_fields["future_field"]["values"].append(3)
    record.meta["values"].append(4)
    assert payload == original
    saved = _task_to_payload(record)
    saved["future_field"]["values"].append(5)
    assert record._extra_fields["future_field"]["values"] == [1, 3]
    record._extra_fields["status"] = "failed"
    assert _task_to_payload(record)["status"] == "pending"


@pytest.mark.parametrize("status", ["unknown", None])
async def test_task_extensions_do_not_hide_invalid_status(status):
    with pytest.raises(ValueError):
        _task_from_payload(
            {"task_id": "task-1", "task_type": "session_commit", "status": status, "extra": 1}
        )


async def test_persistent_store_writes_task_record_json():
    config = StorageConfig.model_validate({"task_store": {"provider": "file"}})

    agfs = _FakeAgfs()
    tracker = config.build_task_tracker(agfs)

    task = await tracker.create(
        "add_resource",
        resource_id="viking://resources/demo",
        auth={"provider": "feishu", "access_token": "secret-token"},
        **_owner_kwargs(),
    )

    raw = agfs.files[f"/local/acme/_system/tasks/alice/{task.task_id}.json"]
    payload = json.loads(raw.decode("utf-8"))

    assert agfs.write_calls[-1]["ctx"]["disable_auto_pathlock"] == "true"
    assert payload["task_id"] == task.task_id
    assert payload["task_type"] == "add_resource"
    assert payload["account_id"] == "acme"
    assert payload["user_id"] == "alice"
    assert payload["stage"] is None
    assert payload["auth"] == {
        "provider": "feishu",
        "access_token": "secret-token",
    }
    assert "schema_version" not in payload

    await tracker.complete(task.task_id, {"ok": True}, **_owner_kwargs())
    terminal_payload = json.loads(
        agfs.files[f"/local/acme/_system/tasks/alice/{task.task_id}.json"].decode("utf-8")
    )
    assert terminal_payload["auth"] == {}
    assert all(call["ctx"]["disable_auto_pathlock"] == "true" for call in agfs.write_calls)


@pytest.mark.parametrize("external_outcome", [None, "poll", "recovery"])
async def test_persistent_store_survives_tracker_reset(monkeypatch, external_outcome):
    agfs = _FakeAgfs()
    tracker1 = TaskTracker(store=FileTaskWorkStore(agfs))
    task = await tracker1.create(
        "session_commit",
        resource_id="sess-123",
        auth={"provider": "feishu", "access_token": "secret-token"},
        **_owner_kwargs(),
    )
    await tracker1.start(task.task_id, account_id="acme", user_id="alice")

    tracker2 = TaskTracker(store=FileTaskWorkStore(agfs))
    loaded = await tracker2.get(task.task_id, account_id="acme", user_id="alice")

    assert loaded is not None
    assert loaded.status == TaskStatus.RUNNING
    assert loaded.auth == {}
    assert await tracker2.get_task_auth(task.task_id, **_owner_kwargs()) == {
        "provider": "feishu",
        "access_token": "secret-token",
    }
    if external_outcome is None:
        return

    from dataclasses import asdict, replace
    from types import SimpleNamespace

    import openviking.server.routers.tasks as tasks_router
    import openviking.service.external_task.service as external_tasks
    from openviking.service.compile.service import (
        CompileErrorInfo,
        CompileService,
        CompileSessionStatus,
    )

    snapshot = CompileService._snapshot(
        CompileSessionStatus(
            status="failed",
            stage="failed",
            result={"coverage": {"completed": 1, "failed": 1}},
            error=CompileErrorInfo(code="COMPILE_INCOMPLETE", message="Incomplete output"),
        )
    )
    assert snapshot.result is not None
    final_result = {**snapshot.result, "finalized": True}
    provider = SimpleNamespace(
        task_type="compile",
        serialization_key=lambda payload: None,
        poll_interval_seconds=0,
        poll_max_attempts=1,
        on_start=AsyncMock(return_value=None),
        get=AsyncMock(return_value=snapshot),
        on_finish=AsyncMock(return_value=replace(snapshot, result=final_result)),
    )
    service = external_tasks.ExternalTaskService()
    service.register(provider)
    monkeypatch.setattr(external_tasks, "get_task_tracker", lambda: tracker2)
    task = await tracker2.create(
        "compile",
        meta={"request": {}},
        auth={
            "external_task_id": "runtime-task",
            **(
                {"external_terminal_snapshot": asdict(snapshot)}
                if external_outcome == "recovery"
                else {}
            ),
        },
        **_owner_kwargs(),
    )
    assert await service.execute(task.task_id, **_owner_kwargs())
    tracker3 = TaskTracker(store=FileTaskWorkStore(agfs))
    loaded = await tracker3.get(task.task_id, **_owner_kwargs())
    assert loaded is not None
    assert loaded.status == TaskStatus.FAILED
    assert "error_code" not in loaded.meta
    assert loaded.result == {**final_result, "code": "COMPILE_INCOMPLETE"}
    assert await tracker3.get_task_auth(task.task_id, **_owner_kwargs()) == {}
    monkeypatch.setattr(tasks_router, "get_task_tracker", lambda: tracker3)
    response = await tasks_router.get_task(
        task.task_id, request=Request({"type": "http"}), include_events=False, _ctx=_make_ctx()
    )
    assert response.result["status"] == "failed"
    assert response.result["error"] == "COMPILE_INCOMPLETE: Incomplete output"
    assert response.result["result"] == loaded.result
    assert provider.get.await_count == (external_outcome == "poll")


async def test_persistent_store_ignores_existing_task_dirs():
    agfs = _FakeAgfsExistingDir()
    tracker = TaskTracker(store=FileTaskWorkStore(agfs))

    first = await tracker.create("session_commit", resource_id="sess-1", **_owner_kwargs())
    first_mkdir_calls = list(agfs.mkdir_calls)
    second = await tracker.create("session_commit", resource_id="sess-2", **_owner_kwargs())

    assert first.task_id != second.task_id
    assert agfs.files[f"/local/acme/_system/tasks/alice/{first.task_id}.json"]
    assert agfs.files[f"/local/acme/_system/tasks/alice/{second.task_id}.json"]
    assert [call["path"] for call in first_mkdir_calls] == [
        "/local/acme",
        "/local/acme/_system",
        "/local/acme/_system/tasks",
        "/local/acme/_system/tasks/alice",
    ]
    assert agfs.mkdir_calls == first_mkdir_calls
    assert all(call["ctx"]["disable_auto_pathlock"] == "true" for call in agfs.write_calls)


async def test_create_rejects_blank_owner_values(tracker: TaskTracker):
    with pytest.raises(ValueError, match="Task ownership requires"):
        await tracker.create(
            "session_commit",
            resource_id="sess-123",
            account_id="",
            user_id="alice",
        )
    with pytest.raises(ValueError, match="Task ownership requires"):
        await tracker.create_if_no_running(
            "reindex", "viking://resources/demo", account_id="acme", user_id=""
        )
    assert await tracker.list_tasks() == []


async def test_feishu_response_checkpoint_survives_reload():
    agfs = _FakeAgfs()
    tracker = TaskTracker(FileTaskWorkStore(agfs))
    task = await tracker.create("add_resource", **_owner_kwargs())
    await tracker.patch_task(
        task.task_id,
        TaskPatch(meta={"feishu_responses": {"nested/doc": "response-1"}}),
        **_owner_kwargs(),
    )
    restored = TaskTracker(FileTaskWorkStore(agfs))
    record = await restored.get(task.task_id, **_owner_kwargs())
    assert record.meta["feishu_responses"] == {"nested/doc": "response-1"}


async def test_execution_events_survive_restart_and_preserve_reported_facts():
    agfs = _FakeAgfs()
    tracker = TaskTracker(FileTaskWorkStore(agfs))
    owner = _owner_kwargs()
    task = await tracker.create("add_resource", **owner)
    await tracker.start(task.task_id, stage="parsing", **owner)
    await tracker.start(task.task_id, stage="parsing", **owner)
    await tracker.record_event(task.task_id, "waiting_for_descendants", operation="work-1", **owner)
    await tracker.fail(task.task_id, "provider rejected sk-testsecret123", **owner)
    before = (await tracker.get_with_events(task.task_id, **owner)).to_dict(include_events=True)
    restored = (
        await TaskTracker(FileTaskWorkStore(agfs)).get_with_events(task.task_id, **owner)
    ).to_dict(
        include_events=True,
    )
    assert restored == before
    events = restored["execution_events"]["items"]
    assert [event["kind"] for event in events] == [
        "created",
        "status_changed",
        "stage_changed",
        "waiting_for_descendants",
        "error_recorded",
        "status_changed",
    ]
    assert [event["seq"] for event in events] == list(range(1, 7))
    assert events[-1]["status"] == "failed"
    assert events[-1]["stage"] == "parsing"
    assert "[REDACTED]" in events[-2]["error"]
    assert "testsecret123" not in json.dumps(restored)
    assert "execution_events" not in (await tracker.get(task.task_id, **owner)).to_dict()


@pytest.mark.parametrize("outcome", ["complete", "fail"])
async def test_terminal_event_waits_for_owned_work(tracker, outcome, monkeypatch):
    from openviking.observability.events import get_event_bus
    from openviking.observability.reporting import runtime

    monkeypatch.setattr(runtime, "_reporter", object())
    owner = _owner_kwargs()
    task = await tracker.create("add_resource", **owner)
    await tracker.start(task.task_id, **owner)
    await tracker.register_work(task.task_id, "child-work", "Semantic", **owner)
    events = []
    bus = get_event_bus()
    bus.register("terminal-reporting", events.append)
    get_task = AsyncMock(wraps=tracker.get)
    monkeypatch.setattr(tracker, "get", get_task)
    try:
        for index in range(20):
            work_id = f"work-{index}"
            await tracker.register_work(task.task_id, work_id, "Semantic", **owner)
            await tracker.start_work(task.task_id, work_id, **owner)
            await tracker.mark_work_done(task.task_id, work_id, **owner)
        if outcome == "complete":
            await tracker.complete(task.task_id, {"done": True}, **owner)
        else:
            await tracker.fail(
                task.task_id, "error", result={"code": "RESOURCE_EXHAUSTED"}, **owner
            )
        # Reporting and metrics must not reload growing Work details while the root remains open.
        get_task.assert_not_awaited()
        assert not events
        snapshot = await tracker.get_with_events(task.task_id, **owner)
        assert snapshot.status == TaskStatus.RUNNING
        await tracker.mark_work_done(task.task_id, "child-work", **owner)
        get_task.assert_not_awaited()
        expected_status = "completed" if outcome == "complete" else "failed"
        metric_events = [e for e in events if e.event_name == "task.terminal"]
        report_events = [e for e in events if e.event_name == "task_terminal"]
        assert [(e.payload["task_id"], e.payload["status"]) for e in report_events] == [
            (task.task_id, expected_status)
        ]
        assert len(metric_events) == 1
        metric_payload = metric_events[0].payload
        assert metric_payload["task_type"] == "add_resource"
        assert metric_payload["status"] == expected_status
        assert metric_payload["end_to_end_duration_seconds"] >= 0.0
        if outcome == "fail":
            assert metric_payload["error_code"] == "RESOURCE_EXHAUSTED"
        else:
            assert "error_code" not in metric_payload
        snapshot = await tracker.get_with_events(task.task_id, **owner)
    finally:
        bus.unregister("terminal-reporting")
    last = snapshot.execution_events["items"][-1]
    assert last["kind"] == "status_changed"
    assert last["status"] == ("completed" if outcome == "complete" else "failed")


async def test_legacy_tasks_do_not_get_invented_history():
    agfs = _FakeAgfs()
    store = FileTaskWorkStore(agfs)
    task = await TaskTracker(store=store).create("session_commit", **_owner_kwargs())
    path = f"/local/acme/_system/tasks/alice/{task.task_id}.json"
    payload = json.loads(agfs.files[path])
    payload.pop("execution_events")
    agfs.files[path] = json.dumps(payload).encode()
    reader = TaskTracker(store=FileTaskWorkStore(agfs))
    assert (await reader.get(task.task_id, **_owner_kwargs())).execution_events is None
    await reader.start(task.task_id, **_owner_kwargs())
    history = (await reader.get_with_events(task.task_id, **_owner_kwargs())).execution_events
    assert history["started_mid_task"] is True
    assert [event["kind"] for event in history["items"]] == ["status_changed"]


@pytest.mark.parametrize("stage_prefix", ["stage", "阶段" * 64])
async def test_event_history_is_bounded_and_reports_truncation(tracker, stage_prefix):
    from openviking.service.task.events import MAX_TASK_EVENT_BYTES, MAX_TASK_EVENTS

    task = await tracker.create("add_resource", **_owner_kwargs())
    for index in range(80):
        await tracker.patch_task(
            task.task_id,
            TaskPatch(stage=f"{index}:{stage_prefix}"),
            **_owner_kwargs(),
        )
    await tracker.complete(task.task_id, {"done": True}, **_owner_kwargs())
    history = (await tracker.get_with_events(task.task_id, **_owner_kwargs())).execution_events
    assert len(history["items"]) <= MAX_TASK_EVENTS
    assert len(json.dumps(history).encode()) <= MAX_TASK_EVENT_BYTES
    assert history["dropped_count"] + len(history["items"]) == 82
    assert history["items"][0]["seq"] == history["dropped_count"] + 1
    assert history["items"][-1]["status"] == "completed"


async def test_process_events_respect_owner_and_terminal_boundaries(tracker):
    task = await tracker.create("add_resource", **_owner_kwargs())
    await tracker.record_event(
        task.task_id, "waiting_for_descendants", account_id="acme", user_id="bob"
    )
    assert (
        await tracker.get_with_events(task.task_id, **_owner_kwargs())
    ).execution_events == task.execution_events
    with pytest.raises(ValueError, match="Unknown task process event"):
        await tracker.record_event(task.task_id, "completed", **_owner_kwargs())
    with pytest.raises(ValueError, match="operation"):
        await tracker.record_event(
            task.task_id, "waiting_for_descendants", operation="Bearer secret", **_owner_kwargs()
        )
    await tracker.cancel(task.task_id, **_owner_kwargs())
    cancelled = await tracker.get_with_events(task.task_id, **_owner_kwargs())
    assert [event["status"] for event in cancelled.execution_events["items"]] == [
        "pending",
        "cancelling",
        "cancelled",
    ]
    await tracker.record_event(task.task_id, "waiting_for_descendants", **_owner_kwargs())
    assert (
        await tracker.get_with_events(task.task_id, **_owner_kwargs())
    ).execution_events == cancelled.execution_events


async def test_processing_time_persists_and_restored_active_tasks_are_unknown(monkeypatch):
    now = [0.0]
    monkeypatch.setattr("openviking.service.task.store_file.time.time", lambda: now[0])
    agfs = _FakeAgfs()
    tracker = TaskTracker(FileTaskWorkStore(agfs))
    task = await tracker.create("add_resource", **_owner_kwargs())
    await tracker.start(task.task_id, **_owner_kwargs())
    now[0] = 10
    await tracker.register_running_task(task.task_id, **_owner_kwargs())
    now[0] = 13
    assert (await tracker.get(task.task_id)).processing_seconds == 3
    # A stage patch neither resets nor stops the processing clock.
    await tracker.patch_task(task.task_id, TaskPatch(stage="semantic"), **_owner_kwargs())
    restarted = TaskTracker(store=FileTaskWorkStore(agfs))
    assert (await restarted.get(task.task_id, **_owner_kwargs())).processing_seconds is None
    # Waiting, I/O, and backoff after a worker claims the task remain part of
    # worker-occupied wall time.
    now[0] = 30
    assert (await tracker.get(task.task_id)).processing_seconds == 20
    now[0] = 32
    await tracker.complete(task.task_id, result={"ok": True}, **_owner_kwargs())
    await tracker.unregister_running_task(task.task_id)
    finished = await tracker.get(task.task_id)
    assert finished.status == TaskStatus.COMPLETED
    assert finished.to_dict()["processing_seconds"] == 22
    restored = await TaskTracker(store=FileTaskWorkStore(agfs)).get(task.task_id, **_owner_kwargs())
    assert restored.processing_seconds == 22


@pytest.mark.parametrize("role", [Role.USER, Role.ADMIN, Role.ROOT])
async def test_task_summary_counts_retained_attempts_in_one_window(monkeypatch, role):
    now = time.time()
    monkeypatch.setattr(task_routes.time, "time", lambda: now)
    agfs = _FakeAgfs()
    writer_store = FileTaskWorkStore(agfs)
    ctx = RequestContext(user=UserIdentifier("acme", "alice"), role=role)
    owner = (
        _owner_kwargs(SYSTEM_TASK_ACCOUNT_ID, SYSTEM_TASK_USER_ID)
        if role == Role.ROOT
        else _owner_kwargs()
    )
    for index, (status, age) in enumerate(
        [(TaskStatus.COMPLETED, 60)] * 250
        + [(TaskStatus.FAILED, 60), (TaskStatus.FAILED, 86400)]
        + [(TaskStatus.FAILED, 86401), (TaskStatus.COMPLETED, 86401)]
        + [(TaskStatus.FAILED, -1)]
        + [
            (status, 60)
            for status in TaskStatus
            if status not in (TaskStatus.COMPLETED, TaskStatus.FAILED)
        ]
    ):
        await writer_store.create(
            TaskRecord(
                task_id=f"attempt-{index}",
                task_type="session_commit",
                status=status,
                created_at=now - 172800,
                updated_at=now - age,
                resource_id="same-session",
                **owner,
            )
        )
    for task_id, extra in [
        ("internal", {"meta": {"internal": True}}),
        ("different-type", {"task_type": "add_resource"}),
        ("different-user", _owner_kwargs("acme", "bob")),
        ("different-account", _owner_kwargs("other", "alice")),
    ]:
        await writer_store.create(
            TaskRecord(
                **{
                    "task_id": task_id,
                    "task_type": "session_commit",
                    "status": TaskStatus.FAILED,
                    "updated_at": now - 60,
                    **owner,
                    **extra,
                }
            )
        )
    # Start a fresh store over the same AGFS to verify cold-cache durable loading.
    tracker = TaskTracker(store=FileTaskWorkStore(agfs))
    set_task_tracker(tracker)
    app = FastAPI()
    app.include_router(task_routes.router)
    app.dependency_overrides[task_routes.get_request_context] = lambda: ctx
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        for _ in range(2):
            response = await client.get("/api/v1/tasks/summary?task_type=session_commit")
            assert response.status_code == 200
            assert response.json()["result"] == {
                "window_seconds": 86400,
                "since": now - 86400,
                "until": now,
                "completed": 250,
                "failed": 2,
                "total": 252,
                "success_rate": pytest.approx(250 / 252 * 100),
            }
        # The existing list limit and status filter remain independent.
        listing = await client.get("/api/v1/tasks?limit=200&status=completed")
        assert len(listing.json()["result"]) == 200
        page_query = {
            "pagination": "cursor",
            "limit": 200,
            "status": "completed",
            "task_type": "session_commit",
        }
        page = (await client.get("/api/v1/tasks", params=page_query)).json()["result"]
        assert len(page["items"]) == 200
        assert page["has_more"] is True
        next_page = (
            await client.get("/api/v1/tasks", params={**page_query, "cursor": page["next_cursor"]})
        ).json()["result"]
        # Cursor listing includes the retained completed record outside the 24h summary window.
        assert len(next_page["items"]) == 51
        assert next_page["has_more"] is False
        assert next_page["next_cursor"] is None
        assert len({task["task_id"] for task in page["items"] + next_page["items"]}) == 251
        unfiltered = await client.get("/api/v1/tasks/summary")
        assert unfiltered.json()["result"]["failed"] == 3
        empty = await client.get("/api/v1/tasks/summary?task_type=add_skill")
        assert empty.json()["result"]["total"] == 0
        assert empty.json()["result"]["success_rate"] is None


async def test_task_summary_file_root_counts_cold_system_and_cached_tasks_once(monkeypatch):
    now = time.time()
    monkeypatch.setattr(task_routes.time, "time", lambda: now)
    agfs = _FakeAgfs()
    writer = FileTaskWorkStore(agfs)
    system = _owner_kwargs(SYSTEM_TASK_ACCOUNT_ID, SYSTEM_TASK_USER_ID)
    user = _owner_kwargs()
    for task_id, task_type, status, owner, meta in (
        ("system-warm", "session_commit", TaskStatus.COMPLETED, system, {}),
        ("system-cold", "session_commit", TaskStatus.COMPLETED, system, {}),
        ("user-warm", "session_commit", TaskStatus.FAILED, user, {}),
        ("user-cold", "session_commit", TaskStatus.FAILED, user, {}),
        ("user-full", "pack_backup_full", TaskStatus.COMPLETED, user, {}),
        ("user-internal", "session_commit", TaskStatus.COMPLETED, user, {"internal": True}),
    ):
        await writer.create(
            TaskRecord(
                task_id=task_id,
                task_type=task_type,
                status=status,
                created_at=now - 60,
                updated_at=now,
                meta=meta,
                **owner,
            )
        )
    store = FileTaskWorkStore(agfs)
    assert await store.get_task("system-warm", **system) is not None
    assert await store.get_task("user-warm", **user) is not None
    set_task_tracker(TaskTracker(store=store))
    app = FastAPI()
    app.include_router(task_routes.router)
    role = Role.ROOT
    app.dependency_overrides[task_routes.get_request_context] = lambda: RequestContext(
        user=UserIdentifier("acme", "alice"), role=role
    )

    def forbid_hydration(*args, **kwargs):
        pytest.fail("summary hydrated a file-backed task")

    monkeypatch.setattr("openviking.service.task.store_file._task_from_payload", forbid_hydration)
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        root = (await client.get("/api/v1/tasks/summary")).json()["result"]
        assert (root["completed"], root["failed"]) == (2, 1)
        role = Role.ADMIN
        admin = (await client.get("/api/v1/tasks/summary")).json()["result"]
        assert (admin["completed"], admin["failed"]) == (0, 2)


@pytest.mark.parametrize("role", [Role.USER, Role.ADMIN, Role.ROOT])
async def test_task_summary_sqlite_aggregates_without_loading_task_history(tmp_path, monkeypatch, role):
    now = time.time()
    monkeypatch.setattr(task_routes.time, "time", lambda: now)
    store = SQLiteTaskWorkStore(params={"path": str(tmp_path / "tasks.db")})
    await store.load()
    try:
        tracker = TaskTracker(store=store)
        set_task_tracker(tracker)
        ctx = RequestContext(user=UserIdentifier("acme", "alice"), role=role)
        owner = (
            _owner_kwargs(SYSTEM_TASK_ACCOUNT_ID, SYSTEM_TASK_USER_ID)
            if role == Role.ROOT
            else _owner_kwargs()
        )
        for index in range(210):
            await store.create(
                TaskRecord(
                    task_id=f"sql-ok-{index:03}",
                    task_type="session_commit",
                    status=TaskStatus.COMPLETED,
                    created_at=now - 3600 - index,
                    updated_at=now - 60,
                    **owner,
                )
            )
        await store.create(
            TaskRecord(
                task_id="sql-fail-recent",
                task_type="session_commit",
                status=TaskStatus.FAILED,
                created_at=now - 172800,
                updated_at=now - 60,
                **owner,
            )
        )
        await store.create(
            TaskRecord(
                task_id="sql-fail-old",
                task_type="session_commit",
                status=TaskStatus.FAILED,
                created_at=now - 172800,
                updated_at=now - 90000,
                **owner,
            )
        )
        await store.create(
            TaskRecord(
                task_id="sql-other-user",
                task_type="session_commit",
                status=TaskStatus.FAILED,
                created_at=now - 200,
                updated_at=now - 60,
                **_owner_kwargs("acme", "bob"),
            )
        )
        for task_id, task_type, status, meta in (
            ("sql-internal", "session_commit", TaskStatus.FAILED, {"internal": True}),
            ("sql-active", "session_commit", TaskStatus.RUNNING, {}),
            ("sql-cancelled", "session_commit", TaskStatus.CANCELLED, {}),
            ("sql-full-dump", "pack_backup_full", TaskStatus.COMPLETED, {}),
        ):
            await store.create(
                TaskRecord(
                    task_id=task_id,
                    task_type=task_type,
                    status=status,
                    updated_at=now,
                    meta=meta,
                    **owner,
                )
            )
        statements = []
        with monkeypatch.context() as patch:
            patch.setattr(
                store, "_task_from_row", lambda *args: pytest.fail("summary hydrated a task row")
            )
            engine = store._engine
            assert engine is not None

            def capture_statement(conn, cursor, statement, parameters, context, executemany):
                statements.append(" ".join(statement.lower().split()))

            event.listen(engine.sync_engine, "before_cursor_execute", capture_statement)
            try:
                app = FastAPI()
                app.include_router(task_routes.router)
                app.dependency_overrides[task_routes.get_request_context] = lambda: ctx
                async with AsyncClient(
                    transport=ASGITransport(app=app), base_url="http://test"
                ) as client:
                    response = await client.get("/api/v1/tasks/summary?task_type=session_commit")
            finally:
                event.remove(engine.sync_engine, "before_cursor_execute", capture_statement)

        assert len(statements) == 1
        statement = statements[0]
        for clause in ("count(", ".status in (", ".updated_at >=", ".updated_at <=", "group by"):
            assert clause in statement
        assert ".processing_seconds" not in statement
        assert ".created_at" not in statement
        assert response.status_code == 200
        expected_failed = 2 if role == Role.ROOT else 1
        expected_total = 210 + expected_failed
        assert response.json()["result"] == {
            "window_seconds": 86400,
            "since": now - 86400,
            "until": now,
            "completed": 210,
            "failed": expected_failed,
            "total": expected_total,
            "success_rate": pytest.approx(210 / expected_total * 100),
        }
        async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
            unfiltered = (await client.get("/api/v1/tasks/summary")).json()["result"]
            assert unfiltered["completed"] == (211 if role == Role.ROOT else 210)
            assert unfiltered["failed"] == expected_failed
    finally:
        await store.close()
