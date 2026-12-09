"""Session publication survives interruption and unknown enqueue replies."""

import json
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from openviking.message import TextPart
from openviking.service.session_commit_recovery import PUBLICATION_KEY, SessionCommitRecovery
from openviking.service.task_domain import TaskStatus, WorkState
from openviking.service.task_store import PersistentTaskStore
from openviking.service.task_store_sqlite import SQLiteTaskWorkStore
from openviking.service.task_tracker import TaskTracker
from openviking.session.session import Session
from openviking.storage.viking_fs import VikingFS
from openviking.utils.agfs_utils import RagfsBindingConfig, create_agfs_client
from openviking_cli.utils.config.agfs_config import AGFSConfig
from tests.test_task_tracker import _FakeAgfs
from tests.utils.task_service import StoreHTTPPeer


class ProcessStopped(BaseException):
    pass


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "stage", ["before_root", "after_root", "before_ready", "enqueue_reply", "claimed_reply"]
)
@pytest.mark.parametrize("provider", ["sqlite", "file", "http", "mysql"])
@pytest.mark.parametrize("session_uri", [None, "viking://user/default/sessions/imported-root"])
async def test_durable_intent_repaired_without_resubmitting_messages(
    tmp_path, monkeypatch, stage, provider, session_uri
):
    agfs = create_agfs_client(
        RagfsBindingConfig(agfs=AGFSConfig(path=str(tmp_path / "data"), backend="local"))
    )
    storage = VikingFS(agfs=agfs)
    path = str(tmp_path / "tasks.db")
    task_files = _FakeAgfs()
    admin = None
    if provider == "mysql":
        from tests.service.test_task_work_contract import (
            _provision_task_schema,
            _relational_backend,
        )

        sqlalchemy, store_class, params, schemas = _relational_backend("mysql")
        initial = store_class(params=params)
        admin = sqlalchemy.create_async_engine(initial._url, **initial._engine_options)
        await _provision_task_schema(admin, params, schemas)

    async def open_tracker():
        if provider == "file":
            return TaskTracker(PersistentTaskStore(task_files))
        durable = (
            store_class(params=params)
            if provider == "mysql"
            else SQLiteTaskWorkStore(params={"path": path})
        )
        await durable.load()
        if provider == "http":
            peer = StoreHTTPPeer(tasks=durable)
            client = peer.client()
            return TaskTracker(client.tasks), (client, durable)
        return TaskTracker(durable), (None, durable)

    resources = []

    async def reopen():
        result = await open_tracker()
        if provider == "file":
            return result
        tracker, resource = result
        resources.append(resource)
        return tracker

    async def close(tracker):
        await tracker.close()
        if provider == "http":
            await resources[-1][0].close()
            await resources[-1][1].close()

    tracker = await reopen()
    monkeypatch.setattr("openviking.service.task_tracker.get_task_tracker", lambda: tracker)
    monkeypatch.setattr("openviking.session.session._enabled_memory_types", lambda: set())
    queued = []

    async def enqueue(queue, payload, **kwargs):
        queued.append((dict(payload), kwargs))
        await tracker.register_work(
            payload["task_id"],
            payload["_task_work_id"],
            queue,
            account_id=payload["account_id"],
            user_id=payload["user_id"],
        )
        if stage == "claimed_reply" and len(queued) == 1:
            claimed = await tracker.start_work(
                payload["task_id"],
                payload["_task_work_id"],
                delivery_token="claimed-before-reply",
                account_id=payload["account_id"],
                user_id=payload["user_id"],
            )
            assert claimed.is_applied
        if stage in ("enqueue_reply", "claimed_reply") and len(queued) == 1:
            raise RuntimeError("Redis reply lost after publish")
        return payload["_queue_message_id"]

    monkeypatch.setattr(
        "openviking.storage.queuefs.get_queue_manager", lambda: SimpleNamespace(enqueue=enqueue)
    )
    session = Session(viking_fs=storage, session_id="session", session_uri=session_uri)
    await session.ensure_exists()
    first = await session.add_message_async("user", [TextPart("archive this")])
    retained = await session.add_message_async("assistant", [TextPart("retain this")])
    try:
        with monkeypatch.context() as patch:
            if stage in ("before_root", "after_root"):
                write = session._write_to_agfs_async

                async def interrupt(*args, **kwargs):
                    if stage == "after_root":
                        await write(*args, **kwargs)
                    raise ProcessStopped()

                patch.setattr(session, "_write_to_agfs_async", interrupt)
            elif stage == "before_ready":
                patch.setattr(session, "_save_meta", AsyncMock(side_effect=ProcessStopped()))
            with pytest.raises(
                Exception if stage in ("enqueue_reply", "claimed_reply") else ProcessStopped
            ):
                await session.commit_async(
                    keep_recent_count=1,
                    enable_working_memory=False,
                    memory_policy={"self": {"enabled": False}, "peer": {"enabled": False}},
                )

        await close(tracker)
        tracker = await reopen()
        tasks = await tracker.list_tasks(
            task_type="session_commit",
            limit=None,
            account_id=session.ctx.account_id,
            user_id=session.ctx.user.user_id,
        )
        assert len(tasks) == 1
        task = tasks[0]
        owner = {"account_id": task.account_id, "user_id": task.user_id}
        payload = (await tracker.get_task_auth(task.task_id, **owner))[PUBLICATION_KEY]
        assert task.status in (TaskStatus.PENDING, TaskStatus.RUNNING)
        await close(tracker)
        tracker = await reopen()
        live = Session(viking_fs=storage, session_id="session", session_uri=session_uri)
        await live.load()
        tail = await live.add_message_async("user", [TextPart("new tail")])
        service = SimpleNamespace(
            viking_fs=storage,
            session=lambda ctx, sid, **kwargs: Session(
                viking_fs=storage, ctx=ctx, session_id=sid, **kwargs
            ),
        )
        repair = SessionCommitRecovery(service)
        await repair.recover(warm_file_store=True)
        await repair.recover()
        fresh = Session(viking_fs=storage, session_id="session", session_uri=session_uri)
        await fresh.load()
        assert [m.id for m in fresh.messages] == [retained.id, tail.id]
        assert [m.id for m in await fresh._archives.read_messages(payload["archive_uri"])] == [
            first.id
        ]
        expected = (
            WorkState.RUNNING
            if stage == "claimed_reply" and provider != "file"
            else WorkState.PENDING
        )
        assert (
            await tracker.get_work_state(task.task_id, payload["_task_work_id"], **owner)
            is expected
        )
        assert await tracker.is_enqueue_complete(task.task_id, payload["_task_work_id"], **owner)
        assert len(queued) == (2 if stage in ("enqueue_reply", "claimed_reply") else 1)
        assert queued[-1][0]["task_id"] == task.task_id
        assert queued[-1][0]["_queue_message_id"] == payload["_queue_message_id"]
        marker = json.loads(
            await storage.read_file(f"{payload['archive_uri']}/.meta.json", ctx=fresh.ctx)
        )
        assert marker["phase1"]["status"] == "ready"
    finally:
        await close(tracker)
        if admin is not None:
            async with admin.begin() as connection:
                await connection.run_sync(initial._models.Base.metadata.drop_all)
            await admin.dispose()
        agfs.close()
