"""Optional file_bucketed hooks must leave existing providers unchanged."""

import sys
from types import ModuleType, SimpleNamespace
from unittest.mock import AsyncMock
from uuid import UUID

import pytest

from openviking.server.identity import RequestContext, Role
from openviking.server.routers import tasks
from openviking.service.task_store import PersistentTaskStore
from openviking.service.task_tracker import TaskTracker
from openviking_cli.session.user_id import UserIdentifier
from openviking_cli.utils.config.storage_config import (
    StorageConfig,
    TaskStoreConfig,
    WatchStoreConfig,
)
from tests.test_task_tracker import _FakeAgfs

OWNER = {"account_id": "acme", "user_id": "alice"}


def test_new_provider_is_opt_in_and_watch_provider_is_unchanged(tmp_path, monkeypatch):
    config = TaskStoreConfig(provider=" FILE_BUCKETED ")
    assert config.provider == "file_bucketed"
    assert TaskStoreConfig().provider == "file"
    with pytest.raises(ValueError):
        WatchStoreConfig(provider="file_bucketed")
    module = ModuleType("openviking.service.task_store_file_bucketed")
    constructed = []

    class BucketedFileTaskStore:
        def __init__(self, agfs, params=None):
            constructed.append((agfs, params))

    module.BucketedFileTaskStore = BucketedFileTaskStore
    monkeypatch.setitem(sys.modules, module.__name__, module)
    agfs = _FakeAgfs()
    tracker = StorageConfig(
        workspace=str(tmp_path), task_store={"provider": "file_bucketed"}
    ).build_task_tracker(agfs)
    assert isinstance(tracker._store, BucketedFileTaskStore)
    assert constructed == [(agfs, {})]
    original = StorageConfig(workspace=str(tmp_path)).build_task_tracker(agfs)
    assert type(original._store) is PersistentTaskStore


@pytest.mark.asyncio
async def test_id_hook_is_used_only_for_automatically_created_tasks(monkeypatch):
    calls = []

    class NewStore(PersistentTaskStore):
        @staticmethod
        def new_task_id(created_at):
            calls.append(created_at)
            return "generated-task"

    monkeypatch.setattr("openviking.service.task_tracker.time.time", lambda: 1796083200.123)
    tracker = TaskTracker(NewStore(_FakeAgfs()))
    automatic = await tracker.create("session_commit", **OWNER)
    assert automatic.task_id == "generated-task"
    assert calls == [automatic.created_at]
    explicit = await tracker.create("session_commit", task_id="caller-id", **OWNER)
    assert explicit.task_id == "caller-id"
    assert len(calls) == 1
    original = await TaskTracker(PersistentTaskStore(_FakeAgfs())).create("session_commit", **OWNER)
    assert UUID(original.task_id).version == 4


@pytest.mark.asyncio
@pytest.mark.parametrize("provider, version", [("file", 4), ("file_bucketed", 8)])
async def test_preallocated_task_ids_follow_provider_and_remain_unchanged(provider, version):
    from openviking.service.task_store_file_bucketed import BucketedFileTaskStore
    from tests.service.test_task_store_file_bucketed import VersionedAGFS

    store = (
        BucketedFileTaskStore(VersionedAGFS())
        if provider == "file_bucketed"
        else PersistentTaskStore(_FakeAgfs())
    )
    tracker = TaskTracker(store)
    task_id = tracker.allocate_task_id(created_at=1796083200.123)
    assert len(task_id) == 36 and UUID(task_id).version == version
    if version == 8:
        assert int(task_id[-12:], 16) == 1796083200123
    task = await tracker.create("session_commit", task_id=task_id, **OWNER)
    assert task.task_id == task_id
    assert (await tracker.create("session_commit", task_id="caller-id", **OWNER)).task_id == "caller-id"
    legacy_id = "123e4567-e89b-42d3-a456-426614174000"
    assert (await tracker.create("session_commit", task_id=legacy_id, **OWNER)).task_id == legacy_id


@pytest.mark.asyncio
async def test_bucket_maintenance_hook_keeps_compile_history_cleanup():
    store = PersistentTaskStore(_FakeAgfs())
    report = SimpleNamespace(
        accounts_checked=1,
        accounts_busy=0,
        accounts_done=0,
        buckets_deleted=2,
        errors=0,
        archive_retries=0,
    )
    store.maintenance = AsyncMock(return_value=report)
    store.delete_expired = AsyncMock()
    tracker = TaskTracker(store)
    tracker.compile_history_cleanup = AsyncMock(return_value=3)
    assert await tracker.delete_expired() is report
    store.maintenance.assert_awaited_once()
    store.delete_expired.assert_not_awaited()
    tracker.compile_history_cleanup.assert_awaited_once()
    assert tracker.compile_history_cleanup.call_args.kwargs["limit"] == 256
    assert (
        tracker.compile_history_cleanup.call_args.kwargs["now"]
        == store.maintenance.call_args.kwargs["now"]
    )


@pytest.mark.asyncio
async def test_new_root_list_includes_current_owner_without_changing_original(monkeypatch):
    shared = _FakeAgfs()
    writer = TaskTracker(PersistentTaskStore(shared))
    created = await writer.create("session_commit", **OWNER)
    context = RequestContext(user=UserIdentifier("acme", "alice"), role=Role.ROOT)

    class NewStore(PersistentTaskStore):
        async def maintenance(self, *, now):
            raise AssertionError("listing must not run maintenance")

    kwargs = {
        "task_type": None,
        "status": None,
        "resource_id": None,
        "include_internal": False,
        "limit": 50,
        "pagination": None,
        "cursor": None,
        "q": None,
        "_ctx": context,
    }
    monkeypatch.setattr(tasks, "get_task_tracker", lambda: TaskTracker(NewStore(shared)))
    new_list = await tasks.list_tasks(**kwargs)
    assert [item["task_id"] for item in new_list.result] == [created.task_id]
    monkeypatch.setattr(tasks, "get_task_tracker", lambda: TaskTracker(PersistentTaskStore(shared)))
    original_list = await tasks.list_tasks(**kwargs)
    assert original_list.result == []
