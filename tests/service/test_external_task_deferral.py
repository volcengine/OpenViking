"""A compile runs remotely for minutes. Its delivery must not hold a queue worker meanwhile."""

import asyncio
from types import SimpleNamespace

import pytest

from openviking.service import external_task_service as module
from openviking.service.external_task_service import ExternalTaskCancellation, ExternalTaskService, ExternalTaskSnapshot
from openviking.service.task_tracker import TaskTracker
from openviking_cli.exceptions import NotFoundError
from tests.test_task_tracker import _FakeAgfs
from openviking.service.task_store import PersistentTaskStore

OWNER = {"account_id": "acme", "user_id": "alice"}
TASK = "cmp_" + "c" * 32


class SlowProvider:
    """A compile whose remote session is still running for every poll."""

    task_type = "compile"
    task_id_prefix = "cmp_"
    poll_max_attempts = 3
    poll_interval_seconds = 0.01
    deferrable = True

    def __init__(self, status="running"):
        self.status, self.submits, self.polls = status, 0, 0

    def serialization_key(self, payload):
        return None

    async def on_start(self, task):
        return "proceed"

    async def submit(self, ov_task_id, payload, private_payload, connection):
        self.submits += 1
        return "session-1"

    async def get(self, external_task_id, connection, *, payload=None, private_payload=None):
        self.polls += 1
        return ExternalTaskSnapshot(status=self.status)

    async def cancel(self, *args, **kwargs):
        return ExternalTaskSnapshot(status="cancelled")

    async def on_finish(self, task, snapshot):
        return snapshot

    async def on_cancel(self, task, *, external_task_id, payload, private_payload, connection, failure):
        return ExternalTaskCancellation(external_task_id=external_task_id, snapshot=ExternalTaskSnapshot(status="cancelled"))


@pytest.fixture
def harness(monkeypatch):
    tracker = TaskTracker(PersistentTaskStore(_FakeAgfs()))
    monkeypatch.setattr(module, "get_task_tracker", lambda: tracker)
    enqueued = []

    class Queue:
        EXTERNAL_TASK = "ExternalTask"

        async def enqueue(self, name, data, **kwargs):
            enqueued.append((name, data, kwargs))

    monkeypatch.setattr("openviking.storage.queuefs.get_queue_manager", lambda: Queue())
    service = ExternalTaskService()
    provider = SlowProvider()
    service.register(provider)
    return service, provider, tracker, enqueued


async def running_task(tracker, **auth):
    await tracker.create("compile", task_id=TASK, meta={"request": {"to": "viking://resources/target"}}, auth={"external_task_id": "session-1", **auth}, **OWNER)
    await tracker.start(TASK, **OWNER, stage="polling")
    return await tracker.get(TASK, **OWNER)


@pytest.mark.asyncio
async def test_a_running_remote_task_releases_its_slot_and_is_polled_again_later(harness):
    service, provider, tracker, enqueued = harness
    task = await running_task(tracker)

    async def quick():
        return await service._execute_task(task, provider, task.meta["request"], **OWNER)

    await asyncio.wait_for(quick(), timeout=2)
    # One poll happened, then the delivery let go of the worker instead of sleeping in it.
    assert provider.polls == 1
    assert TASK in service._poll_timers
    await asyncio.sleep(0.05)
    assert enqueued == [("ExternalTask", {"task_id": TASK, "account_id": "acme", "user_id": "alice"}, {"serial_key": None})]
    # The entry stays until the delivery is picked up (_execute_once drops it), so the
    # delivery that runs next starts exactly one new chain.
    first = service._poll_timers[TASK]
    service._poll_timers.pop(TASK)
    await service._execute_task(task, provider, task.meta["request"], **OWNER)
    assert service._poll_timers[TASK] is not first and not service._poll_timers[TASK].done()
    for pending in list(service._poll_timers.values()):
        pending.cancel()


@pytest.mark.asyncio
async def test_a_finished_remote_task_settles_without_being_deferred(harness):
    service, provider, tracker, enqueued = harness
    provider.status = "failed"
    task = await running_task(tracker)
    await service._execute_task(task, provider, task.meta["request"], **OWNER)
    assert enqueued == []
    assert TASK not in service._poll_timers
    assert (await tracker.get(TASK, **OWNER)).status.value == "failed"


@pytest.mark.asyncio
async def test_an_account_at_its_cap_waits_outside_the_slot_before_submitting(harness):
    service, provider, tracker, enqueued = harness
    service.configure_polling(max_in_flight_per_account=1)
    await running_task(tracker)  # one compile of this account is already running remotely
    other = "cmp_" + "d" * 32
    await tracker.create("compile", task_id=other, meta={"request": {"to": "viking://resources/other"}}, auth={}, **OWNER)
    await tracker.start(other, **OWNER, stage="submitting")
    task = await tracker.get(other, **OWNER)

    await service._execute_task(task, provider, task.meta["request"], **OWNER)
    assert provider.submits == 0
    assert (await tracker.get(other, **OWNER)).stage == "queued"
    await asyncio.sleep(0.05)
    assert [item[1]["task_id"] for item in enqueued] == [other]
    for pending in list(service._poll_timers.values()):
        pending.cancel()


@pytest.mark.asyncio
async def test_another_account_is_not_held_by_the_cap(harness):
    service, provider, tracker, enqueued = harness
    service.configure_polling(max_in_flight_per_account=1)
    await running_task(tracker)
    assert await service._admit(SimpleNamespace(task_type="compile", account_id="acme"), provider) is False
    assert await service._admit(SimpleNamespace(task_type="compile", account_id="other-account"), provider) is True


@pytest.mark.asyncio
async def test_a_provider_that_cannot_be_deferred_keeps_waiting_in_the_slot(harness):
    service, provider, tracker, enqueued = harness
    provider.deferrable = False
    task = await running_task(tracker)

    async def endless():
        while True:
            await service._execute_task(task, provider, task.meta["request"], **OWNER)

    worker = asyncio.create_task(endless())
    await asyncio.sleep(0.05)
    worker.cancel()
    assert provider.polls > 1  # it kept polling in the same delivery
    assert enqueued == []
