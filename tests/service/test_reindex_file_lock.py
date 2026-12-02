# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Path ownership protects reindex admission and legacy chunk cleanup."""

import asyncio
from functools import partial
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest

from openviking.server.identity import RequestContext, Role
from openviking.service import reindex_executor as reindex_module
from openviking.service.reindex_executor import ReindexExecutor
from openviking.service.task_store import PersistentTaskStore
from openviking.service.task_tracker import TaskTracker
from openviking.storage.errors import LockAcquisitionError
from openviking_cli.exceptions import NotFoundError, OpenVikingError
from openviking_cli.session.user_id import UserIdentifier
from tests.test_task_tracker import _FakeAgfs

URI = "viking://resources/docs/example.md"
OWNER = {"account_id": "acme", "user_id": "alice"}


async def test_reindex_single_file_keeps_concurrent_chunk_named_file(monkeypatch):
    uri = "viking://user/bob/memories/events/a.md"
    stale, created = uri + "#chunk_0000", uri + "#chunk_0001"
    sources = {uri: "memory body"}
    stored = {
        "base": {"id": "base", "uri": uri, "level": 2, "abstract": "summary"},
        "stale": {"id": "stale", "uri": stale, "level": 2},
        "created": {"id": "created", "uri": created, "level": 2},
    }
    owned = set()

    async def acquire_file(path):
        assert path == "/local/test/" + uri.removeprefix("viking://")
        owned.add("file")
        return {"lease_id": "file"}

    async def acquire_chunks(paths, *, owner_lease_ref):
        assert owner_lease_ref == {"lease_id": "file"}
        assert set(paths) == {
            "/local/test/" + item.removeprefix("viking://") for item in (stale, created)
        }
        owned.add("chunks")
        return {"lease_id": "chunks"}

    async def release(lease):
        owned.remove(lease["lease_id"])

    async def stat(target, **kwargs):
        if target not in sources:
            raise NotFoundError(target)
        return {"isDir": False}

    async def enqueue(msg):
        assert msg.context_data["uri"] == uri
        # A sibling writer finishes after the first existence check.
        sources[created] = "new real file"
        stored["created"]["abstract"] = "new vector"
        return True

    async def delete(ids, **kwargs):
        assert owned == {"file", "chunks"}
        for record_id in ids:
            del stored[record_id]
        return len(ids)

    agfs = SimpleNamespace(
        pathlock_acquire_exact=acquire_file,
        pathlock_acquire_tree=AsyncMock(side_effect=AssertionError("file target used tree lock")),
        pathlock_acquire_exact_batch=acquire_chunks,
        pathlock_as_borrowed=AsyncMock(return_value={"lease_ref": "file"}),
        pathlock_release=release,
    )
    fs = SimpleNamespace(
        _async_agfs=agfs,
        _uri_to_path=lambda value, **kw: "/local/test/" + value.removeprefix("viking://"),
        stat=stat,
        exists=AsyncMock(side_effect=lambda value, **kw: value in sources),
        read_file=AsyncMock(side_effect=lambda value, **kw: sources[value]),
    )
    db = SimpleNamespace(
        has_queue_manager=True,
        get_reindex_inventory_under_uri=AsyncMock(return_value=dict(stored)),
        enqueue_embedding_msg=enqueue,
        strict_delete=delete,
    )
    service = SimpleNamespace(viking_fs=fs, vikingdb_manager=db)
    monkeypatch.setattr(reindex_module, "get_service", lambda: service)
    monkeypatch.setattr(reindex_module, "get_viking_fs", lambda: fs)
    executor = ReindexExecutor()
    monkeypatch.setattr(reindex_module, "FILE_TASK_CONCURRENCY", 1, raising=False)
    ctx = RequestContext(user=UserIdentifier("test", "bob"), role=Role.USER)

    result = await executor._run(uri=uri, object_type="memory", mode="vectors_only", ctx=ctx)

    assert result["status"] == "completed"
    assert result["rebuilt_records"] == result["deleted_records"] == 1
    assert set(stored) == {"base", "created"}
    assert stored["created"]["abstract"] == "new vector"
    assert sources[created] == "new real file"
    assert not owned


@pytest.fixture
def admission(monkeypatch):
    files = _FakeAgfs()
    files.ls = Mock(wraps=files.ls)
    tracker = TaskTracker(PersistentTaskStore(files))
    held = set()

    async def acquire(path):
        if path in held:
            error = LockAcquisitionError("path is locked")
            error.conflicting_owner = "another-reindex"
            raise error
        held.add(path)
        return {"path": path}

    async def release(lease):
        held.remove(lease["path"])

    async def enqueue(queue, message):
        assert message["lock_handoff"]["path"] in held
        return "delivery-" + message["task_id"]

    locks = SimpleNamespace(
        pathlock_acquire_exact=AsyncMock(side_effect=acquire),
        pathlock_acquire_tree=AsyncMock(side_effect=acquire),
        pathlock_to_handoff=AsyncMock(side_effect=dict),
        pathlock_handoff=AsyncMock(),
        pathlock_adopt=AsyncMock(side_effect=dict),
        pathlock_release=release,
    )
    fs = SimpleNamespace(
        _async_agfs=locks,
        _uri_to_path=lambda uri, **kw: "/local/acme/" + uri.removeprefix("viking://"),
        stat=AsyncMock(return_value={"isDir": False}),
    )
    queues = SimpleNamespace(REINDEX="Reindex", enqueue=AsyncMock(side_effect=enqueue))
    monkeypatch.setattr(reindex_module, "get_service", lambda: SimpleNamespace(viking_fs=fs))
    monkeypatch.setattr(reindex_module, "get_task_tracker", lambda: tracker)
    monkeypatch.setattr("openviking.storage.queuefs.get_queue_manager", lambda: queues)
    execute = partial(
        ReindexExecutor().execute,
        uri=URI,
        mode="semantic_and_vectors",
        force=True,
        recursive=False,
        wait=False,
        ctx=RequestContext(user=UserIdentifier("acme", "alice"), role=Role.ADMIN),
    )
    return SimpleNamespace(
        execute=execute, tracker=tracker, files=files, locks=locks, queues=queues, held=held
    )


async def test_reindex_admission_does_not_list_history(admission):
    await admission.tracker.create("content_write", "old", **OWNER)

    result = await admission.execute()

    assert result["status"] == "accepted"
    assert not admission.files.ls.called
    message = admission.queues.enqueue.call_args.args[1]
    assert message["lock_handoff"]["path"] in admission.held


@pytest.mark.parametrize("same_uri", [True, False])
async def test_reindex_admission_serializes_only_the_same_path(admission, same_uri):
    results = await asyncio.gather(
        admission.execute(),
        admission.execute(uri=URI if same_uri else URI + "-other"),
        return_exceptions=True,
    )
    accepted = [r for r in results if isinstance(r, dict)]
    if same_uri:
        failure = next(r for r in results if isinstance(r, OpenVikingError))
        assert failure.code == "CONFLICT"
    assert len(accepted) == (1 if same_uri else 2)
    assert admission.queues.enqueue.await_count == len(admission.files.files) == len(accepted)
    assert not admission.files.ls.called


@pytest.mark.parametrize("state", ["pending", "queued", "wrong_uri"])
async def test_reindex_replay_reuses_only_the_matching_task(admission, state):
    task = await admission.tracker.create(
        "admin_reindex", URI + "-other" if state == "wrong_uri" else URI, task_id="replay", **OWNER
    )
    if state == "queued":
        await admission.execute(task_id=task.task_id)
    if state == "wrong_uri":
        with pytest.raises(ValueError, match="Task ID belongs to another operation"):
            await admission.execute(task_id=task.task_id)
    else:
        assert (await admission.execute(task_id=task.task_id))["task_id"] == task.task_id
    assert admission.locks.pathlock_acquire_exact.await_count == (0 if state == "wrong_uri" else 1)
    assert admission.queues.enqueue.await_count == (0 if state == "wrong_uri" else 1)
    assert not admission.files.ls.called


@pytest.mark.parametrize("other_operation", [True, False])
async def test_reindex_rechecks_task_id_after_creation(admission, monkeypatch, other_operation):
    await admission.tracker.create(
        "content_write" if other_operation else "admin_reindex",
        URI + "-other" if other_operation else URI,
        task_id="racing-id",
        **OWNER,
    )
    if not other_operation:
        await admission.tracker.complete("racing-id", {"status": "completed"}, **OWNER)
    original_get = admission.tracker.get

    async def miss_once(*args, **kwargs):
        monkeypatch.setattr(admission.tracker, "get", original_get)
        return None

    monkeypatch.setattr(admission.tracker, "get", miss_once)
    if other_operation:
        with pytest.raises(ValueError, match="Task ID belongs to another operation"):
            await admission.execute(task_id="racing-id")
    else:
        assert (await admission.execute(task_id="racing-id"))["task_id"] == "racing-id"
    task = await original_get("racing-id", **OWNER)
    assert task.status == ("pending" if other_operation else "completed")
    assert not admission.queues.enqueue.called
    assert not admission.held


async def test_pending_replay_does_not_fail_the_lock_owner(admission):
    started, resume = asyncio.Event(), asyncio.Event()

    async def handoff(lease):
        started.set()
        await resume.wait()
        return dict(lease)

    admission.locks.pathlock_to_handoff = handoff
    owner = asyncio.create_task(admission.execute(task_id="shared"))
    try:
        await asyncio.wait_for(started.wait(), 1)
        with pytest.raises(OpenVikingError) as failure:
            await admission.execute(task_id="shared")
        assert failure.value.code == "CONFLICT"
        assert (await admission.tracker.get("shared", **OWNER)).status == "pending"
    finally:
        resume.set()
        await asyncio.wait_for(owner, 1)
    assert (await admission.tracker.get("shared", **OWNER)).stage == "queued"
    assert admission.queues.enqueue.await_count == 1


@pytest.mark.parametrize("stage", ["lock", "create", "enqueue"])
async def test_reindex_admission_failure_releases_lock(admission, monkeypatch, stage):
    error = OSError("backend failed")
    if stage == "lock":
        admission.locks.pathlock_acquire_exact.side_effect = error
    elif stage == "create":
        monkeypatch.setattr(admission.tracker, "create", AsyncMock(side_effect=error))
    else:
        admission.queues.enqueue.side_effect = error
    with pytest.raises(OSError, match="backend failed"):
        await admission.execute()
    assert not admission.held
    assert not admission.files.ls.called
    if stage == "enqueue":
        task_id = admission.queues.enqueue.call_args.args[1]["task_id"]
        assert (await admission.tracker.get(task_id, **OWNER)).status == "failed"
    else:
        assert not admission.files.files
