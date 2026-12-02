"""Task routes retain their contract across bucket moves and logical expiry."""

import pytest

from openviking.server.identity import RequestContext, Role
from openviking.server.routers import tasks
from openviking.service import task_store_file_bucketed as bucketed
from openviking.service.task_domain import TaskRecord
from openviking.service.task_tracker import TaskTracker
from openviking_cli.exceptions import OpenVikingError, PermissionDeniedError
from openviking_cli.session.user_id import UserIdentifier
from tests.service.test_task_store_file_bucketed import OWNER, VersionedAGFS, timestamp


@pytest.fixture
def harness(monkeypatch):
    clock = [timestamp(2, hour=12)]
    monkeypatch.setattr(bucketed.time, "time", lambda: clock[0])
    fs = VersionedAGFS()
    fs.make_dirs("/local/a")
    tracker = TaskTracker(bucketed.BucketedFileTaskStore(fs))
    monkeypatch.setattr(tasks, "get_task_tracker", lambda: tracker)
    context = RequestContext(
        user=UserIdentifier(OWNER["account_id"], OWNER["user_id"]), role=Role.USER
    )
    return fs, tracker, clock, context


async def create(tracker, task_id, created_at, *, task_type="session_commit"):
    await tracker._store.create(
        TaskRecord(
            task_id=task_id,
            task_type=task_type,
            created_at=created_at,
            updated_at=created_at,
            **OWNER,
        )
    )


async def list_records(context, **filters):
    options = {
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
    options.update(filters)
    return await tasks.list_tasks(**options)


@pytest.mark.asyncio
async def test_detail_events_and_expiry_do_not_expose_storage_metadata(harness):
    fs, tracker, clock, context = harness
    await create(tracker, "detail", timestamp(2))
    await tracker.complete("detail", {"value": 1}, **OWNER)
    plain = (await tasks.get_task("detail", include_events=False, _ctx=context)).result
    assert plain["status"] == "completed"
    assert plain["result"]["value"] == 1
    assert "execution_events" not in plain
    assert "expire_at" not in plain and "generation" not in plain
    events = (await tasks.get_task("detail", include_events=True, _ctx=context)).result
    assert events["execution_events"]["items"]
    assert any("/completed/20261203/" in path for path in fs.files)
    clock[0] = timestamp(4)
    with pytest.raises(OpenVikingError) as error:
        await tasks.get_task("detail", include_events=False, _ctx=context)
    assert str(error.value.code) == "NOT_FOUND"
    assert (await list_records(context)).result == []
    assert any("/completed/20261203/" in path for path in fs.files)


@pytest.mark.asyncio
async def test_owner_scope_root_cancel_and_repeated_cancel(harness):
    _, tracker, _, context = harness
    await create(tracker, "cancel", timestamp(2))
    other = RequestContext(user=UserIdentifier("a", "other"), role=Role.USER)
    with pytest.raises(OpenVikingError) as error:
        await tasks.get_task("cancel", include_events=False, _ctx=other)
    assert str(error.value.code) == "NOT_FOUND"
    root = RequestContext(user=context.user, role=Role.ROOT)
    with pytest.raises(PermissionDeniedError):
        await tasks.cancel_task("cancel", _ctx=root)
    first = (await tasks.cancel_task("cancel", _ctx=context)).result
    again = (await tasks.cancel_task("cancel", _ctx=context)).result
    assert first["status"] == again["status"] == "cancelled"
    assert first["updated_at"] == again["updated_at"]
    assert [
        item["task_id"] for item in (await list_records(context, status="cancelled")).result
    ] == ["cancel"]


@pytest.mark.asyncio
async def test_cursor_sort_uses_creation_not_expiry_bucket(harness):
    _, tracker, clock, context = harness
    await create(tracker, "created-first", timestamp(1))
    await create(tracker, "created-later", timestamp(2))
    await tracker.complete("created-later", {}, **OWNER)
    clock[0] = timestamp(3, hour=12)
    await tracker.complete("created-first", {}, **OWNER)
    first = (await list_records(context, limit=1, pagination="cursor")).result
    assert first["items"][0]["task_id"] == "created-later"
    assert first["has_more"] is True
    next_page = (
        await list_records(context, limit=1, pagination="cursor", cursor=first["next_cursor"])
    ).result
    assert next_page["items"][0]["task_id"] == "created-first"
    assert next_page["has_more"] is False
