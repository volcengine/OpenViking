# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Persisted pack task state follows the overwrite recovery outcome."""

import asyncio
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from openviking.service.pack_service import PackService
from openviking.service.pack_tasks import PackTasks
from openviking.service.task_store import PersistentTaskStore
from openviking.service.task_tracker import TaskTracker
from openviking.service.task_work_index import bind_task_context, prepare_task_payload
from openviking.storage.ovpack import operations
from openviking.storage.queuefs.process_result import ProcessOutcome
from tests.misc.test_ovpack_import_policy import _write_ovpack_with_manifest
from tests.storage import test_transfer_merge_binding as transfer_binding
from tests.test_task_tracker import _FakeAgfs

binding_fs = transfer_binding.binding_fs
root_ctx = transfer_binding.root_ctx
ROOT = "viking://resources/demo"


@pytest.mark.asyncio
@pytest.mark.parametrize("failure", ["prepare", "write", "cancel", "rollback", "commit_state"])
async def test_persisted_overwrite_failure_state(binding_fs, tmp_path, monkeypatch, failure):
    fs = binding_fs
    ctx = root_ctx()
    await fs.write_file_bytes(ROOT + "/a.md", b"original", ctx=ctx)
    path = tmp_path / "demo.ovpack"
    _write_ovpack_with_manifest(path, "demo", {"a.md": "replacement"})
    tracker = TaskTracker(PersistentTaskStore(_FakeAgfs()))
    owner = {"account_id": ctx.account_id, "user_id": ctx.user.user_id}
    await tracker.create("pack_import", task_id="task", **owner)
    await tracker.start("task", **owner)
    monkeypatch.setattr("openviking.service.pack_tasks.get_task_tracker", lambda: tracker)
    cleanup = AsyncMock()
    tasks = PackTasks(PackService(viking_fs=fs))
    tasks.upload_store = SimpleNamespace(
        resolve_for_consume=AsyncMock(
            return_value=SimpleNamespace(local_path=str(path), cleanup=cleanup)
        )
    )
    write = fs.write_file_bytes
    copy = fs._async_agfs.cp
    patch = tracker.patch_task
    stages = []

    async def failing_write(uri, data, **kwargs):
        if uri == ROOT + "/a.md" and failure in {"write", "cancel", "rollback"}:
            await write(uri, data, **kwargs)
            if failure == "cancel":
                raise asyncio.CancelledError()
            raise OSError("write failed after mutation")
        await write(uri, data, **kwargs)

    async def failing_copy(src, dst, **kwargs):
        if failure == "prepare" or (
            failure == "rollback" and dst == fs._uri_to_path(ROOT + "/a.md", ctx=ctx)
        ):
            raise OSError("copy failed")
        return await copy(src, dst, **kwargs)

    async def failing_state(task_id, task_patch, **kwargs):
        if failure == "commit_state" and task_patch.stage == "files_written":
            raise OSError("state write failed")
        updated = await patch(task_id, task_patch, **kwargs)
        if updated.is_applied:
            stages.append(task_patch.stage)
        return updated

    monkeypatch.setattr(fs, "write_file_bytes", failing_write)
    monkeypatch.setattr(fs._async_agfs, "cp", failing_copy)
    monkeypatch.setattr(tracker, "patch_task", failing_state)
    enqueue = AsyncMock()
    monkeypatch.setattr(operations, "_enqueue_direct_vectorization", enqueue)
    with bind_task_context("task", **owner):
        payload, _ = prepare_task_payload(
            {
                "operation": "import",
                "role": str(ctx.role),
                "group_ids": [],
                "actor_peer_id": None,
                "from_oauth": False,
                "args": {
                    "temp_file_id": "uploaded",
                    "parent": "viking://resources",
                    "on_conflict": "overwrite",
                    "vector_mode": "recompute",
                },
            }
        )
    if failure == "cancel":
        with pytest.raises(asyncio.CancelledError):
            await tasks.on_dequeue(payload)
    else:
        delivery = await tasks.on_dequeue(payload)
        assert delivery.outcome is ProcessOutcome.FAILED
    task = await tracker.get("task", **owner)
    assert not task.result.get("files_written")
    assert task.stage == ("rolled_back" if failure == "cancel" else "failed")
    if failure == "prepare":
        assert stages[-1] == "preparing"
        assert not task.result.get("target_may_be_partial")
    elif failure == "rollback":
        assert stages[-1] == "recovery_required"
        assert task.result["target_may_be_partial"] is True
        assert await fs.exists(task.result["details"]["recovery_uri"], ctx=ctx)
    else:
        assert stages[-1] == "rolled_back"
        assert task.result["rolled_back"] is True
        assert not task.result.get("target_may_be_partial")
    if failure != "rollback":
        assert await fs.read_file_bytes(ROOT + "/a.md", ctx=ctx) == b"original"
    cleanup.assert_awaited_once()
    enqueue.assert_not_awaited()
