# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Path ownership protects reindex admission and legacy chunk cleanup."""

from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest

from openviking.server.identity import RequestContext, Role
from openviking.service import reindex_executor as reindex_module
from openviking.service.reindex_executor import ReindexExecutor
from openviking.service.task_store import PersistentTaskStore
from openviking.service.task_tracker import TaskTracker
from openviking.storage.errors import LockAcquisitionError
from openviking.storage.read_result import ReadResult
from openviking_cli.exceptions import NotFoundError, OpenVikingError
from openviking_cli.session.user_id import UserIdentifier
from tests.test_task_tracker import _FakeAgfs


async def test_reindex_single_file_keeps_concurrent_chunk_named_file(monkeypatch):
    uri = "viking://user/bob/memories/events/a.md"
    other_uri = "viking://user/bob/memories/events/b.md"
    file_path = "/local/test/" + uri.removeprefix("viking://")
    other_path = "/local/test/" + other_uri.removeprefix("viking://")
    stale, created = uri + "#chunk_0000", uri + "#chunk_0001"
    owner = {"account_id": "test", "user_id": "bob"}
    sources = {uri: "memory body", other_uri: "other body"}
    stored = {
        "base": {"id": "base", "uri": uri, "level": 2, "abstract": "summary"},
        "stale": {"id": "stale", "uri": stale, "level": 2},
        "created": {"id": "created", "uri": created, "level": 2},
    }
    owned = set()
    files = _FakeAgfs()
    files.ls = Mock(wraps=files.ls)
    tracker = TaskTracker(PersistentTaskStore(files))

    async def acquire_file(path):
        if path in owned:
            error = LockAcquisitionError("path is locked")
            error.conflicting_owner = "another-reindex"
            raise error
        owned.add(path)
        return {"lease_id": path}

    async def acquire_chunks(paths, *, owner_lease_ref):
        assert owner_lease_ref == {"lease_id": file_path}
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

    async def enqueue_embedding(msg):
        assert msg.context_data["uri"] == uri
        # A sibling writer finishes after the first existence check.
        sources[created] = "new real file"
        stored["created"]["abstract"] = "new vector"
        return True

    async def delete(ids, **kwargs):
        assert owned == {file_path, "chunks"}
        for record_id in ids:
            del stored[record_id]
        return len(ids)

    async def enqueue_reindex(queue, message):
        assert message["lock_handoff"]["lease_id"] in owned
        return "delivery-" + message["task_id"]

    agfs = SimpleNamespace(
        pathlock_acquire_exact=acquire_file,
        pathlock_acquire_tree=AsyncMock(side_effect=AssertionError("file target used tree lock")),
        pathlock_acquire_exact_batch=acquire_chunks,
        pathlock_as_borrowed=AsyncMock(return_value={"lease_ref": file_path}),
        pathlock_to_handoff=AsyncMock(side_effect=dict),
        pathlock_handoff=AsyncMock(),
        pathlock_adopt=AsyncMock(side_effect=dict),
        pathlock_release=release,
    )
    fs = SimpleNamespace(
        _async_agfs=agfs,
        _uri_to_path=lambda value, **kw: "/local/test/" + value.removeprefix("viking://"),
        stat=stat,
        stat_raw=stat,
        exists=AsyncMock(side_effect=lambda value, **kw: value in sources),
        read_file=AsyncMock(side_effect=lambda value, **kw: ReadResult(sources[value])),
    )
    db = SimpleNamespace(
        has_queue_manager=True,
        get_reindex_inventory_under_uri=AsyncMock(return_value=dict(stored)),
        enqueue_embedding_msg=enqueue_embedding,
        strict_delete=delete,
    )
    queues = SimpleNamespace(REINDEX="Reindex", enqueue=AsyncMock(side_effect=enqueue_reindex))
    service = SimpleNamespace(viking_fs=fs, vikingdb_manager=db)
    monkeypatch.setattr(reindex_module, "get_service", lambda: service)
    monkeypatch.setattr(reindex_module, "get_viking_fs", lambda: fs)
    monkeypatch.setattr(reindex_module, "get_task_tracker", lambda: tracker)
    monkeypatch.setattr("openviking.storage.queuefs.get_queue_manager", lambda: queues)
    monkeypatch.setattr(reindex_module, "FILE_TASK_CONCURRENCY", 1, raising=False)
    executor = ReindexExecutor()
    ctx = RequestContext(user=UserIdentifier("test", "bob"), role=Role.USER)

    result = await executor._run(uri=uri, object_type="memory", mode="vectors_only", ctx=ctx)

    assert result["status"] == "completed"
    assert result["rebuilt_records"] == result["deleted_records"] == 1
    assert set(stored) == {"base", "created"}
    assert stored["created"]["abstract"] == "new vector"
    assert sources[created] == "new real file"
    assert not owned

    # Admission uses path ownership without listing historical tasks.
    await tracker.create("content_write", other_uri, task_id="other-op", **owner)
    accepted = await executor.execute(
        uri=uri, mode="vectors_only", force=True, recursive=False, wait=False, ctx=ctx
    )
    assert accepted["status"] == "accepted"
    assert file_path in owned

    with pytest.raises(OpenVikingError) as conflict:
        await executor.execute(
            uri=uri, mode="vectors_only", force=True, recursive=False, wait=False, ctx=ctx
        )
    assert conflict.value.code == "CONFLICT"
    assert (await tracker.get(accepted["task_id"], **owner)).stage == "queued"

    replayed = await executor.execute(
        uri=uri,
        mode="vectors_only",
        force=True,
        recursive=False,
        wait=False,
        ctx=ctx,
        task_id=accepted["task_id"],
    )
    assert replayed == accepted
    assert queues.enqueue.await_count == 1

    with pytest.raises(ValueError, match="Task ID belongs to another operation"):
        await executor.execute(
            uri=uri,
            mode="vectors_only",
            force=True,
            recursive=False,
            wait=False,
            ctx=ctx,
            task_id="other-op",
        )
    assert (await tracker.get("other-op", **owner)).status == "pending"

    queues.enqueue.side_effect = OSError("queue unavailable")
    with pytest.raises(OSError, match="queue unavailable"):
        await executor.execute(
            uri=other_uri, mode="vectors_only", force=True, recursive=False, wait=False, ctx=ctx
        )
    failed_id = queues.enqueue.call_args.args[1]["task_id"]
    assert (await tracker.get(failed_id, **owner)).status == "failed"
    assert other_path not in owned

    queues.enqueue.side_effect = enqueue_reindex
    other_accepted = await executor.execute(
        uri=other_uri, mode="vectors_only", force=True, recursive=False, wait=False, ctx=ctx
    )
    assert other_accepted["status"] == "accepted"
    assert owned == {file_path, other_path}
    assert not files.ls.called
