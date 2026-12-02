"""Exercise the complete provider against real native filesystems."""

import asyncio
import os
from uuid import UUID

import pytest

from openviking.pyagfs import AGFSNotFoundError, AsyncAGFSClient
from openviking.service.task_domain import TaskStatus
from openviking.service.task_store_file_bucketed import BucketedFileTaskStore
from openviking.service.task_tracker import TaskTracker
from openviking.utils.agfs_utils import RagfsBindingConfig, create_agfs_client
from openviking_cli.utils.config.agfs_config import AGFSConfig


@pytest.mark.asyncio
@pytest.mark.parametrize("backend", ["local", "memory"])
@pytest.mark.parametrize("encrypted", [False, True])
async def test_native_provider_round_trip_and_bucket_gc(tmp_path, backend, encrypted):
    client = create_agfs_client(
        RagfsBindingConfig(
            agfs=AGFSConfig(path=str(tmp_path), backend=backend),
            root_key=b"k" * 32 if encrypted else None,
            provider_type=1 if encrypted else None,
        )
    )
    agfs = AsyncAGFSClient(client)
    store = BucketedFileTaskStore(agfs)
    tracker = TaskTracker(store)
    owner = {"account_id": "acme", "user_id": "alice"}
    try:
        await store.load()
        await store.recover_archive_sources()
        task = await tracker.create("session_commit", **owner)
        assert len(task.task_id) == 36 and UUID(task.task_id).version == 8
        await tracker.complete(task.task_id, {"value": "native"}, **owner)
        terminal = await tracker.get(task.task_id, **owner)
        assert terminal.status is TaskStatus.COMPLETED
        assert terminal.result["value"] == "native"
        with pytest.raises(AGFSNotFoundError):
            await agfs.read_versioned(store._task_path("acme", "alice", task.task_id))
        report = await store.maintenance(now=terminal.updated_at + 3 * 86400)
        assert report.buckets_deleted == 1
        assert await tracker.get(task.task_id, **owner) is None
        assert await tracker.list_tasks(**owner) == []
        assert (await store.maintenance(now=terminal.updated_at + 3 * 86400)).accounts_checked == 0
    finally:
        client.close()


@pytest.mark.asyncio
@pytest.mark.skipif(os.name != "posix", reason="requires native directory flock")
@pytest.mark.parametrize("encrypted", [False, True])
async def test_task_lifecycle_does_not_wait_for_mount_root_lock(tmp_path, encrypted):
    import fcntl

    client = create_agfs_client(
        RagfsBindingConfig(
            agfs=AGFSConfig(path=str(tmp_path), backend="local"),
            root_key=b"k" * 32 if encrypted else None,
            provider_type=1 if encrypted else None,
        )
    )
    store = BucketedFileTaskStore(AsyncAGFSClient(client))
    tracker = TaskTracker(store)
    owner = {"account_id": "acme", "user_id": "alice"}
    try:
        task = await tracker.create("session_commit", **owner)
        physical_task = next(tmp_path.rglob(f"{task.task_id}.json"))
        mount_root = physical_task.parents[5]

        async def complete_and_read():
            assert (await tracker.get(task.task_id, **owner)).status is TaskStatus.PENDING
            await tracker.complete(task.task_id, {"value": "independent"}, **owner)
            record = await tracker.get(task.task_id, **owner)
            assert record.status is TaskStatus.COMPLETED
            assert record.result == {"value": "independent"}

        # Reproduce the shared mount lock held by ordinary recursive deletion.
        descriptor = os.open(mount_root, os.O_RDONLY)
        operation = None
        try:
            fcntl.flock(descriptor, fcntl.LOCK_SH)
            operation = asyncio.create_task(complete_and_read())
            done, _ = await asyncio.wait({operation}, timeout=1)
            completed_while_locked = operation in done
        finally:
            fcntl.flock(descriptor, fcntl.LOCK_UN)
            os.close(descriptor)
            if operation is not None:
                await operation

        assert completed_while_locked, "Task lifecycle waited for an unrelated mount-root lock"
    finally:
        client.close()
