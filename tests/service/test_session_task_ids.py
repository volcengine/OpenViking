"""Session publications keep the provider's preallocated Task ID everywhere."""

import hashlib
from uuid import UUID

import pytest_asyncio

from openviking.message import TextPart
from openviking.pyagfs import get_binding_client
from openviking.server.identity import RequestContext, Role
from openviking.service.task_store import PersistentTaskStore
from openviking.service.task_store_file_bucketed import BucketedFileTaskStore
from openviking.service.task_tracker import TaskTracker
from openviking.session.session import Session
from openviking.storage.queuefs.queue_manager import QueueManager
from openviking.storage.viking_fs import VikingFS
from openviking_cli.session.user_id import UserIdentifier

DISABLED_MEMORY = {
    "working_memory": {"enabled": False},
    "self": {"enabled": False},
    "peer": {"enabled": False},
}


@pytest_asyncio.fixture(params=[("file", 4), ("file_bucketed", 8)])
async def publication(tmp_path, monkeypatch, request):
    provider, version = request.param
    client_type, _ = get_binding_client()
    client = client_type()
    client.mount("localfs", "/local", {"local_dir": str(tmp_path)})
    client.mount("queuefs", "/queue", {"backend": "memory"})
    store = BucketedFileTaskStore(client) if provider == "file_bucketed" else PersistentTaskStore(client)
    tracker = TaskTracker(store)
    monkeypatch.setattr("openviking.service.task_tracker._instance", tracker)
    monkeypatch.setattr("openviking.session.session._enabled_memory_types", lambda: set())
    manager = QueueManager(client)
    queue = manager.get_queue("SessionCommit", allow_create=True)
    monkeypatch.setattr("openviking.storage.queuefs.get_queue_manager", lambda: manager)
    session = Session(
        viking_fs=VikingFS(agfs=client),
        ctx=RequestContext(user=UserIdentifier("acme", "alice"), role=Role.USER),
        session_id="task-id-contract",
    )
    try:
        await session.ensure_exists()
        await session.add_message_async("user", [TextPart("archive this message")])
        yield session, tracker, queue, version
    finally:
        client.close()


async def test_commit_uses_one_provider_task_id_in_marker_queue_and_record(publication):
    session, tracker, queue, version = publication
    result = await session.commit_async(memory_policy=DISABLED_MEMORY)
    task_id = result["task_id"]
    assert len(task_id) == 36 and UUID(task_id).version == version
    phase1 = await session._read_phase1_meta(result["archive_uri"])
    assert phase1["queue_message"]["task_id"] == task_id
    queued = session._queue_payload((await queue.snapshot())[0])
    assert queued["task_id"] == task_id
    task = await tracker.get(task_id, account_id="acme", user_id="alice")
    assert task is not None and task.task_id == task_id


async def test_recovery_uses_one_new_provider_task_id_and_preserves_previous_id(publication):
    session, tracker, queue, version = publication
    original = await session.commit_async(memory_policy=DISABLED_MEMORY)
    previous_id = original["task_id"]
    await queue.clear()
    await tracker.fail(previous_id, "interrupted", account_id="acme", user_id="alice")
    raw = await session._viking_fs.read_file(f"{original['archive_uri']}/messages.jsonl", ctx=session.ctx)
    recovered = await session.retry_archive(
        "archive_001",
        expected_messages_sha256=hashlib.sha256(raw.encode()).hexdigest(),
        allow_ownerless_ready=True,
    )
    task_id = recovered["task_id"]
    assert task_id != previous_id and len(task_id) == 36 and UUID(task_id).version == version
    assert recovered["previous_task_id"] == previous_id
    queued = session._queue_payload((await queue.snapshot())[0])
    assert queued["task_id"] == queued["recovery"]["task_id"] == task_id
    assert queued["recovery"]["previous_task_id"] == previous_id
    meta = await session._archives.read_meta(original["archive_uri"])
    assert meta["recovery"]["task_id"] == task_id
    assert meta["recovery"]["previous_task_id"] == previous_id
    assert (await tracker.get(task_id, account_id="acme", user_id="alice")).task_id == task_id
