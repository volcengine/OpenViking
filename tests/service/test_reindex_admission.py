# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Reindex admission uses path ownership rather than reading task history."""

import asyncio
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from openviking.server.identity import RequestContext, Role
from openviking.service import reindex_executor as reindex_module
from openviking.service.reindex_executor import ReindexExecutor
from openviking.service.task_store import PersistentTaskStore
from openviking.service.task_tracker import TaskTracker
from openviking.storage.errors import LockAcquisitionError
from openviking_cli.exceptions import OpenVikingError
from openviking_cli.session.user_id import UserIdentifier
from tests.test_task_tracker import _FakeAgfs

pytestmark = pytest.mark.asyncio
URI = "viking://resources/docs/example.md"
OWNER = {"account_id": "acme", "user_id": "alice"}


@pytest.fixture
def admission(monkeypatch):
    class TaskFiles(_FakeAgfs):
        history_reads = 0

        def ls(self, path="/"):
            if path.endswith("/_system/tasks/alice"):
                self.history_reads += 1
            return super().ls(path)

    files = TaskFiles()
    tracker = TaskTracker(PersistentTaskStore(files))
    held = set()
    messages = []
    acquisitions = []

    async def acquire(path):
        acquisitions.append(path)
        if path in held:
            exc = LockAcquisitionError("path is locked")
            exc.conflicting_owner = "another-reindex"
            raise exc
        held.add(path)
        return {"path": path}

    async def release(lease):
        held.remove(lease["path"])

    async def enqueue(queue, message):
        assert message["lock_handoff"]["path"] in held
        messages.append(message)
        return "delivery-" + message["task_id"]

    agfs = SimpleNamespace(
        pathlock_acquire_exact=acquire,
        pathlock_acquire_tree=acquire,
        pathlock_to_handoff=AsyncMock(side_effect=lambda lease: dict(lease)),
        pathlock_handoff=AsyncMock(),
        pathlock_adopt=AsyncMock(side_effect=lambda lease: dict(lease)),
        pathlock_release=release,
    )
    fs = SimpleNamespace(
        _async_agfs=agfs,
        _uri_to_path=lambda uri, **kw: "/local/acme/" + uri.removeprefix("viking://"),
        stat=AsyncMock(return_value={"isDir": False}),
    )
    queues = SimpleNamespace(REINDEX="Reindex", enqueue=enqueue)
    monkeypatch.setattr(reindex_module, "get_service", lambda: SimpleNamespace(viking_fs=fs))
    monkeypatch.setattr(reindex_module, "get_task_tracker", lambda: tracker)
    monkeypatch.setattr("openviking.storage.queuefs.get_queue_manager", lambda: queues)
    return SimpleNamespace(
        executor=ReindexExecutor(),
        tracker=tracker,
        files=files,
        fs=fs,
        queues=queues,
        held=held,
        messages=messages,
        acquisitions=acquisitions,
        ctx=RequestContext(user=UserIdentifier("acme", "alice"), role=Role.ADMIN),
    )


async def execute(harness, uri=URI, **kwargs):
    return await harness.executor.execute(
        uri=uri,
        mode="semantic_and_vectors",
        force=True,
        recursive=False,
        wait=False,
        ctx=harness.ctx,
        **kwargs,
    )


async def test_reindex_admission_does_not_list_historical_tasks(admission):
    await admission.tracker.create("content_write", resource_id="old", **OWNER)

    result = await execute(admission)

    assert result["status"] == "accepted"
    assert admission.files.history_reads == 0
    message = admission.messages[0]
    assert message["force"] is True
    assert message["recursive"] is False
    assert message["mode"] == "semantic_and_vectors"
    assert message["account_id"] == OWNER["account_id"]
    assert message["lock_handoff"]["path"] in admission.held


async def test_same_file_conflict_does_not_create_or_enqueue_another_task(admission):
    results = await asyncio.gather(execute(admission), execute(admission), return_exceptions=True)

    accepted = [r for r in results if isinstance(r, dict)]
    errors = [r for r in results if isinstance(r, OpenVikingError)]
    assert len(accepted) == len(errors) == 1
    assert errors[0].code == "CONFLICT"
    assert len(admission.messages) == len(admission.files.files) == 1
    assert admission.files.history_reads == 0


async def test_different_files_can_be_admitted_concurrently(admission):
    results = await asyncio.gather(execute(admission), execute(admission, URI + "-other"))

    assert all(r["status"] == "accepted" for r in results)
    assert len(admission.messages) == len(admission.held) == 2
    assert admission.files.history_reads == 0


async def test_queued_replay_reuses_task_without_reacquiring_its_lock(admission):
    first = await execute(admission)
    before = len(admission.acquisitions)

    replay = await execute(admission, task_id=first["task_id"])

    assert replay == first
    assert len(admission.acquisitions) == before
    assert len(admission.messages) == 1


async def test_pending_replay_resumes_without_reading_history(admission):
    task = await admission.tracker.create("admin_reindex", URI, task_id="pending", **OWNER)

    result = await execute(admission, task_id=task.task_id)

    assert result["task_id"] == task.task_id
    assert len(admission.messages) == 1
    assert admission.files.history_reads == 0


async def test_replay_rejects_task_id_for_another_resource(admission):
    await admission.tracker.create("admin_reindex", URI + "-other", task_id="other", **OWNER)

    with pytest.raises(ValueError, match="Task ID belongs to another operation"):
        await execute(admission, task_id="other")

    assert not admission.acquisitions
    assert not admission.messages


async def test_creation_failure_releases_the_previously_acquired_path_lock(admission, monkeypatch):
    monkeypatch.setattr(admission.tracker, "create", AsyncMock(side_effect=OSError("task storage")))

    with pytest.raises(OSError, match="task storage"):
        await execute(admission)

    assert len(admission.acquisitions) == 1
    assert not admission.held
    assert not admission.messages


async def test_enqueue_failure_reclaims_lock_and_marks_unaccepted_task_failed(admission):
    admission.queues.enqueue = AsyncMock(side_effect=OSError("queue unavailable"))

    with pytest.raises(OSError, match="queue unavailable"):
        await execute(admission)

    assert not admission.held
    assert not admission.messages
    records = await admission.tracker.list_tasks(**OWNER)
    assert len(records) == 1
    assert records[0].status == "failed"


async def test_storage_error_during_lock_acquisition_is_not_reported_as_conflict(admission):
    admission.fs._async_agfs.pathlock_acquire_exact = AsyncMock(side_effect=OSError("lock backend"))

    with pytest.raises(OSError, match="lock backend"):
        await execute(admission)

    assert not admission.files.files
    assert not admission.messages


async def test_concurrent_task_id_collision_preserves_other_operation(admission, monkeypatch):
    original_get = admission.tracker.get
    original_create = admission.tracker.create

    async def initial_lookup(task_id, **kwargs):
        if task_id == "racing-id":
            monkeypatch.setattr(admission.tracker, "get", original_get)
            await original_create("content_write", URI + "-other", task_id=task_id, **OWNER)
            return None
        return await original_get(task_id, **kwargs)

    monkeypatch.setattr(admission.tracker, "get", initial_lookup)

    with pytest.raises(ValueError, match="Task ID belongs to another operation"):
        await execute(admission, task_id="racing-id")

    other = await original_get("racing-id", **OWNER)
    assert other.task_type == "content_write"
    assert other.status == "pending"
    assert not admission.messages
    assert not admission.held


async def test_matching_completed_task_appearing_during_admission_is_not_reenqueued(
    admission, monkeypatch
):
    original_get = admission.tracker.get

    async def initial_lookup(task_id, **kwargs):
        if task_id == "racing-id":
            monkeypatch.setattr(admission.tracker, "get", original_get)
            await admission.tracker.create("admin_reindex", URI, task_id=task_id, **OWNER)
            await admission.tracker.complete(task_id, {"status": "completed"}, **OWNER)
            monkeypatch.setattr(admission.tracker, "get", original_get)
            return None
        return await original_get(task_id, **kwargs)

    monkeypatch.setattr(admission.tracker, "get", initial_lookup)
    result = await execute(admission, task_id="racing-id")

    assert result["task_id"] == "racing-id"
    assert not admission.messages
    assert not admission.held


async def test_pending_replay_cannot_fail_the_admission_that_owns_the_lock(admission):
    handoff_started = asyncio.Event()
    allow_handoff = asyncio.Event()

    async def handoff(lease):
        handoff_started.set()
        await allow_handoff.wait()
        return dict(lease)

    admission.fs._async_agfs.pathlock_to_handoff = handoff
    first = asyncio.create_task(execute(admission, task_id="shared"))
    try:
        await asyncio.wait_for(handoff_started.wait(), 1)
        with pytest.raises(OpenVikingError) as failure:
            await execute(admission, task_id="shared")
        assert failure.value.code == "CONFLICT"
        pending = await admission.tracker.get("shared", **OWNER)
        assert pending.status == "pending"
        assert pending.error is None
    finally:
        allow_handoff.set()
        await asyncio.wait_for(first, 1)

    queued = await admission.tracker.get("shared", **OWNER)
    assert queued.status == "pending"
    assert queued.stage == "queued"
    assert len(admission.messages) == 1


async def test_http_reindex_reports_conflict_from_path_lock(admission, monkeypatch):
    import httpx

    from openviking.server.app import create_app
    from openviking.server.auth import get_request_context
    from openviking.server.config import ServerConfig
    from openviking_cli.utils.config.open_viking_config import OpenVikingConfig

    async def reindex(**kwargs):
        return await admission.executor.execute(**kwargs)

    service = SimpleNamespace(reindex=reindex)
    config = OpenVikingConfig(service_name="test-reindex", gateway={"enabled": False})
    monkeypatch.setattr("openviking.server.routers.content.get_service", lambda: service)
    monkeypatch.setattr(
        "openviking.server.app.get_openviking_config",
        lambda: config,
    )
    app = create_app(config=ServerConfig(), service=service)
    app.dependency_overrides[get_request_context] = lambda: admission.ctx
    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
        body = {
            "uri": URI,
            "mode": "semantic_and_vectors",
            "force": True,
            "recursive": False,
            "wait": False,
        }
        accepted = await client.post("/api/v1/content/reindex", json=body)
        rejected = await client.post("/api/v1/content/reindex", json=body)

    assert accepted.status_code == 200
    assert accepted.json()["result"]["status"] == "accepted"
    assert rejected.status_code == 409
    assert rejected.json()["error"]["code"] == "CONFLICT"
    assert len(admission.messages) == 1
    assert admission.files.history_reads == 0
