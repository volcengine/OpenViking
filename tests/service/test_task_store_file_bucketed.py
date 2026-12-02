# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

import asyncio
import json
from datetime import datetime, timezone
from uuid import UUID

import pytest

from openviking.pyagfs import AsyncAGFSClient
from openviking.pyagfs.exceptions import AGFSAlreadyExistsError
from openviking.service import task_store_file_bucketed as bucketed
from openviking.service.task_domain import TaskPatch, TaskRecord, TaskStatus, WorkRecord, WorkState
from openviking.service.task_store import StoreOperationCode

ACCOUNT = "a"
USER = "completed"
ROOT = "/local/a/_system/tasks_bucketed"
OWNER = {"account_id": ACCOUNT, "user_id": USER}
TASK_ID = "caller-id"
SOURCE = f"{ROOT}/running/{USER}/{TASK_ID}.json"
COMPLETED = f"{ROOT}/completed/20261203/{USER}/{TASK_ID}.json"
FAILED = f"{ROOT}/failed/20261209/{USER}/{TASK_ID}.json"
GC = f"{ROOT}/_gc/.control.json"


def timestamp(day, *, hour=0):
    return datetime(2026, 12, day, hour, tzinfo=timezone.utc).timestamp()


class VersionedAGFS(AsyncAGFSClient):
    def __init__(self):
        self.dirs = {"/local"}
        self.files = {}
        self.counter = 0
        self.reads = []
        self.listings = []
        self.deleted = []
        self.before_write = None
        self.before_read = None
        self.before_rm = None
        self.before_remove_versioned = None

    async def recover_directory_removals(self, parent_path, *, fs_ctx):
        self._ctx(parent_path, fs_ctx)
        return 0

    @staticmethod
    def _ctx(path, fs_ctx):
        parts = path.split("/")
        assert fs_ctx["account_id"] == (parts[2] if len(parts) > 2 else "_system")

    def make_dirs(self, path):
        while path and path not in self.dirs:
            self.dirs.add(path)
            path = path.rsplit("/", 1)[0]

    def put(self, path, value):
        self.make_dirs(path.rsplit("/", 1)[0])
        self.counter += 1
        self.files[path] = (value, str(self.counter).encode())

    async def mkdir(self, path, *, fs_ctx):
        self._ctx(path, fs_ctx)
        if path in self.dirs:
            raise AGFSAlreadyExistsError(path)
        if path.rsplit("/", 1)[0] not in self.dirs:
            raise FileNotFoundError(path)
        self.dirs.add(path)

    async def ls(self, path, *, fs_ctx):
        self._ctx(path, fs_ctx)
        self.listings.append(path)
        if path not in self.dirs:
            raise FileNotFoundError(path)
        return [
            {"name": name.rsplit("/", 1)[-1], "path": name, "isDir": name in self.dirs}
            for name in sorted(self.dirs | self.files.keys())
            if name.rsplit("/", 1)[0] == path
        ]

    async def read_versioned(self, path, *, fs_ctx):
        self._ctx(path, fs_ctx)
        self.reads.append(path)
        if self.before_read is not None:
            await self.before_read(path)
        if path not in self.files:
            raise FileNotFoundError(path)
        data, version = self.files[path]
        return {"data": data, "version": version}

    async def write_atomic(
        self, path, data, *, expected_version=None, create_only=False, auto_pathlock, fs_ctx
    ):
        self._ctx(path, fs_ctx)
        assert not auto_pathlock
        if self.before_write is not None:
            await self.before_write(path, data)
        current = self.files.get(path)
        if (create_only and current is not None) or (
            expected_version is not None and (current is None or current[1] != expected_version)
        ):
            return False
        if path.rsplit("/", 1)[0] not in self.dirs:
            raise FileNotFoundError(path)
        self.put(path, data)
        return True

    async def remove_versioned(self, path, version, *, auto_pathlock, fs_ctx):
        self._ctx(path, fs_ctx)
        assert not auto_pathlock
        if self.before_remove_versioned is not None:
            await self.before_remove_versioned(path)
        if path not in self.files or self.files[path][1] != version:
            return False
        del self.files[path]
        return True

    async def rm(self, path, *, auto_pathlock, recursive, force=True, fs_ctx):
        self._ctx(path, fs_ctx)
        assert not auto_pathlock and recursive
        if self.before_rm is not None:
            await self.before_rm(path)
        if path not in self.dirs and path not in self.files:
            raise FileNotFoundError(path)
        self.dirs = {item for item in self.dirs if item != path and not item.startswith(path + "/")}
        self.files = {
            item: data for item, data in self.files.items() if not item.startswith(path + "/")
        }
        self.deleted.append(path)


@pytest.fixture
def stores(monkeypatch):
    clock = [timestamp(2, hour=12)]
    monkeypatch.setattr(bucketed.time, "time", lambda: clock[0])
    agfs = VersionedAGFS()
    return agfs, bucketed.BucketedFileTaskStore(agfs), bucketed.BucketedFileTaskStore(agfs), clock


def make_task(task_id=TASK_ID, *, user=USER, created_at=None):
    created_at = timestamp(2) if created_at is None else created_at
    return TaskRecord(
        task_id,
        "skill",
        account_id=ACCOUNT,
        user_id=user,
        created_at=created_at,
        updated_at=created_at,
    )


async def outcome(store, task_id=TASK_ID, *, error=None):
    return await store.record_outcome(
        task_id, result={"value": 42}, error=error, resource_id=None, cancelled=False, **OWNER
    )


async def cancel(store):
    return await store.request_cancellation(
        TASK_ID, cancellable_types={"skill"}, allow_terminal=True, **OWNER
    )


def test_generated_task_ids_preserve_uuid_shape_and_embed_unix_ms():
    created_at = timestamp(2) + 0.123
    ids = {bucketed.BucketedFileTaskStore.new_task_id(created_at) for _ in range(30)}
    assert len(ids) == 30
    for task_id in ids:
        value = UUID(task_id)
        assert value.version == 8 and len(task_id) == 36
        assert int(task_id[-12:], 16) == 1796169600123


@pytest.mark.asyncio
@pytest.mark.parametrize("repair", ["maintenance", "load"])
async def test_terminal_write_succeeds_even_if_archive_fails(stores, repair):
    agfs, writer, other, _ = stores
    await writer.create(make_task())
    active_id = "active-kept"
    await writer.create(make_task(active_id))

    async def fail_archive(path, data):
        if path == COMPLETED:
            raise OSError("archive unavailable")

    agfs.before_write = fail_archive
    assert (await outcome(writer)).is_applied
    assert SOURCE in agfs.files and COMPLETED not in agfs.files
    fetched = await other.get_task_with_events(TASK_ID, **OWNER)
    assert fetched.status is TaskStatus.COMPLETED
    assert fetched.result["value"] == 42
    assert "_file_bucketed" not in fetched.to_dict(include_events=True)
    assert [item.task_id for item in await other.list(ACCOUNT, status="completed")] == [TASK_ID]
    assert not (await cancel(other)).accepted

    agfs.before_write = None
    agfs.reads.clear()
    if repair == "maintenance":
        report = await writer.maintenance(now=timestamp(2, hour=12))
        assert report.archive_retries == 1
    else:
        unrelated = f"{ROOT}/failed/20261205/{USER}/unrelated.json"
        agfs.put(unrelated, b"archived payload must not be scanned during startup")
        await other.load()
        assert SOURCE in agfs.files
        await other.recover_archive_sources()
        assert unrelated not in agfs.reads
    assert SOURCE not in agfs.files and COMPLETED in agfs.files
    assert (await other.get_task(active_id, **OWNER)).status is TaskStatus.PENDING


@pytest.mark.asyncio
async def test_terminal_skill_cancel_keeps_failed_retention_and_fresh_reads(stores):
    agfs, writer, other, clock = stores
    await writer.create(make_task())
    assert await other.get_task_status(TASK_ID, **OWNER) is TaskStatus.PENDING
    assert (await outcome(writer, error="failed")).is_applied
    assert FAILED in agfs.files
    assert await other.get_task_status(TASK_ID, **OWNER) is TaskStatus.FAILED
    clock[0] = timestamp(8)
    assert (await cancel(other)).is_applied
    assert (await writer.get_durable_task(TASK_ID, **OWNER)).status is TaskStatus.CANCELLED
    assert FAILED in agfs.files and COMPLETED not in agfs.files
    clock[0] = timestamp(9, hour=23)
    assert (await writer.get_task(TASK_ID, **OWNER)).status is TaskStatus.CANCELLED
    clock[0] = timestamp(10)
    assert await writer.get_task(TASK_ID, **OWNER) is None
    assert await other.list(ACCOUNT, user_id=USER) == []
    assert (await cancel(other)).code is StoreOperationCode.NOT_FOUND
    assert FAILED in agfs.files


@pytest.mark.asyncio
async def test_uuid_hint_falls_back_after_delayed_terminal_date(stores):
    agfs, writer, other, clock = stores
    created_at = timestamp(2)
    task_id = writer.new_task_id(created_at)
    await writer.create(make_task(task_id, created_at=created_at))
    clock[0] = timestamp(6)
    await outcome(writer, task_id)
    assert (await other.get_task(task_id, **OWNER)).status is TaskStatus.COMPLETED
    assert f"{ROOT}/completed/20261207/{USER}/{task_id}.json" in agfs.files


@pytest.mark.asyncio
async def test_gc_uses_date_buckets_only_and_rechecks_next_day(stores):
    agfs, writer, other, clock = stores
    expired = f"{ROOT}/completed/20261201"
    archived = f"{expired}/{USER}/{TASK_ID}.json"
    keep = [
        f"{ROOT}/failed/20261202/{USER}/today.json",
        f"{ROOT}/failed/20261131/{USER}/invalid-date.json",
        f"{ROOT}/completed/notes/{USER}/stray.json",
        f"{ROOT}/running/running/active.json",
        "/local/a/_system/tasks/completed/20261201/unrelated.json",
    ]
    for path in [archived, *keep]:
        agfs.put(path, b"invalid task bytes should never be read by GC")
    agfs.put("/local/_system/tasks_bucketed/failed/20261201/root/sys.json", b"system")
    report = await writer.maintenance(now=clock[0])
    assert (
        report.accounts_checked,
        report.accounts_done,
        report.buckets_deleted,
        report.errors,
    ) == (2, 2, 2, 0)
    assert set(agfs.deleted) == {expired, "/local/_system/tasks_bucketed/failed/20261201"}
    assert all(path.endswith("/_gc/.control.json") for path in agfs.reads)
    assert not any(path.endswith("/20261201") for path in agfs.listings)
    assert all(path in agfs.files for path in keep)

    agfs.put(archived, b"late prefix recreation")
    assert (await other.maintenance(now=clock[0])).buckets_deleted == 0
    assert archived in agfs.files
    clock[0] = timestamp(3)
    assert (await other.maintenance(now=clock[0])).buckets_deleted == 2
    assert archived not in agfs.files
    assert json.loads(agfs.files[GC][0])["last_gc_date"] == "20261203"


@pytest.mark.asyncio
async def test_bucket_gc_checks_accounts_only_once_per_hour(stores):
    agfs, writer, _, clock = stores
    agfs.make_dirs(f"{ROOT}/completed/20261201")
    started = clock[0]
    assert (await writer.maintenance(now=started)).buckets_deleted == 1
    agfs.reads.clear()
    agfs.listings.clear()

    for elapsed in (300, 3599):
        report = await writer.maintenance(now=started + elapsed)
        assert report.accounts_checked == 0
        assert agfs.reads == [] and agfs.listings == []

    report = await writer.maintenance(now=started + 3600)
    assert report.accounts_checked == 1
    assert GC in agfs.reads


@pytest.mark.asyncio
async def test_archive_retries_continue_between_hourly_bucket_sweeps(stores):
    agfs, writer, _, clock = stores
    await writer.create(make_task())
    assert (await writer.maintenance(now=clock[0])).accounts_checked == 1

    async def fail_archive(path, data):
        if path == COMPLETED:
            raise OSError("archive unavailable")

    agfs.before_write = fail_archive
    assert (await outcome(writer)).is_applied
    agfs.before_write = None
    agfs.reads.clear()
    clock[0] += 300

    report = await writer.maintenance(now=clock[0])
    assert report.archive_retries == 1 and report.accounts_checked == 0
    assert SOURCE not in agfs.files and COMPLETED in agfs.files
    assert GC not in agfs.reads


@pytest.mark.asyncio
async def test_midnight_logical_expiry_does_not_wait_for_hourly_gc(stores):
    agfs, writer, _, clock = stores
    await writer.create(make_task())
    assert (await outcome(writer)).is_applied
    clock[0] = timestamp(3, hour=23) + 55 * 60
    assert (await writer.maintenance(now=clock[0])).buckets_deleted == 0

    clock[0] = timestamp(4)
    assert await writer.get_task(TASK_ID, **OWNER) is None
    assert (await writer.maintenance(now=clock[0])).accounts_checked == 0
    assert COMPLETED in agfs.files

    clock[0] += 55 * 60
    assert (await writer.maintenance(now=clock[0])).buckets_deleted == 1
    assert COMPLETED not in agfs.files


@pytest.mark.asyncio
async def test_gc_partial_failure_and_lost_owner_do_not_mark_the_day(stores):
    agfs, writer, other, clock = stores
    first = f"{ROOT}/completed/20261130"
    second = f"{ROOT}/failed/20261201"
    agfs.make_dirs(first)
    agfs.make_dirs(second)

    async def fail_second(path):
        if path == second:
            raise OSError("recursive remove failed")

    agfs.before_rm = fail_second
    report = await writer.maintenance(now=clock[0])
    assert (report.errors, report.buckets_deleted, report.accounts_done) == (1, 1, 0)
    assert not json.loads(agfs.files[GC][0])["last_gc_date"]

    async def take_over(path):
        control = json.loads(agfs.files[GC][0])
        control.update(owner="another", epoch=control["epoch"] + 1, lease_until=clock[0] + 60)
        agfs.put(GC, json.dumps(control).encode())

    agfs.before_rm = take_over
    report = await other.maintenance(now=clock[0])
    assert report.accounts_done == 0
    control = json.loads(agfs.files[GC][0])
    assert control["owner"] == "another" and not control["last_gc_date"]
    contender = bucketed.BucketedFileTaskStore(agfs)
    assert (await contender.maintenance(now=clock[0])).accounts_busy == 1
    agfs.before_rm = None
    clock[0] += 3600
    assert (await writer.maintenance(now=clock[0])).accounts_done == 1


@pytest.mark.asyncio
async def test_concurrent_cas_retries_against_the_fresh_current_task(stores):
    agfs, writer, other, _ = stores
    await writer.create(make_task())

    async def competing_update(path, data):
        if path != SOURCE:
            return
        agfs.before_write = None
        assert (
            await other.patch_task(TASK_ID, TaskPatch(result={"from-other": True}), **OWNER)
        ).is_applied

    agfs.before_write = competing_update
    assert (await writer.start_task(TASK_ID, stage="new stage", **OWNER)).is_applied
    current = await other.get_task_with_events(TASK_ID, **OWNER)
    assert current.result == {"from-other": True}
    assert current.stage == "new stage"
    assert current.status is TaskStatus.RUNNING


@pytest.mark.asyncio
async def test_stale_delete_does_not_remove_recreated_generation(stores):
    agfs, writer, other, _ = stores
    await writer.create(make_task())

    async def replace(path):
        if path != SOURCE:
            return
        agfs.before_remove_versioned = None
        assert (await other.withdraw_unaccepted(TASK_ID, **OWNER)).is_applied
        assert (await other.create(make_task())).created

    agfs.before_remove_versioned = replace
    await writer.withdraw_unaccepted(TASK_ID, **OWNER)
    assert (await other.get_task(TASK_ID, **OWNER)).status is TaskStatus.PENDING


@pytest.mark.asyncio
async def test_explicit_owner_deletion_preserves_blockers_and_old_provider_data(stores):
    agfs, writer, other, _ = stores
    legacy = f"/local/a/_system/tasks/{USER}/{TASK_ID}.json"
    agfs.put(legacy, b"legacy is isolated")
    await writer.create(make_task())
    assert (await writer.add_work(WorkRecord("wait", TASK_ID, "Inline"), **OWNER)).is_applied
    assert not (await writer.delete_tasks(account_id=ACCOUNT)).accepted
    assert (await cancel(writer)).is_applied
    result = await other.delete_tasks(account_id=ACCOUNT)
    assert [item.task_id for item in result.deleted] == [TASK_ID]
    assert legacy in agfs.files
    assert await writer.get_task(TASK_ID, **OWNER) is None
    assert not any("/_system/tasks/" in path for path in agfs.reads + agfs.listings)


@pytest.mark.asyncio
async def test_expired_read_does_not_drop_pending_archive_cleanup(stores):
    agfs, writer, _, clock = stores
    await writer.create(make_task())

    async def fail_archive(path, data):
        if path == COMPLETED:
            raise OSError("archive unavailable")

    agfs.before_write = fail_archive
    assert (await outcome(writer)).is_applied
    clock[0] = timestamp(4)
    assert await writer.get_task(TASK_ID, **OWNER) is None
    assert (await writer.maintenance(now=clock[0])).errors == 0
    assert SOURCE not in agfs.files


@pytest.mark.asyncio
async def test_create_racing_terminal_move_returns_existing_caller_id(stores):
    agfs, writer, other, _ = stores

    async def settle_before_create(path, data):
        if path == SOURCE:
            agfs.before_write = None
            assert (await other.create(make_task())).created
            assert (await outcome(other)).is_applied

    agfs.before_write = settle_before_create
    result = await writer.create(make_task())
    assert not result.created
    assert result.task.status is TaskStatus.COMPLETED
    assert SOURCE not in agfs.files


@pytest.mark.asyncio
async def test_delayed_archive_cannot_resurrect_deleted_task(stores):
    agfs, writer, other, _ = stores
    await writer.create(make_task())

    async def delete_before_publish(path, data):
        if path == COMPLETED:
            agfs.before_write = None
            result = await other.delete_tasks(TASK_ID, **OWNER)
            assert [item.task_id for item in result.deleted] == [TASK_ID]

    agfs.before_write = delete_before_publish
    assert (await outcome(writer)).is_applied
    assert await other.get_task(TASK_ID, **OWNER) is None
    assert (await other.create(make_task())).created
    assert (await outcome(other)).is_applied
    assert (await writer.get_task(TASK_ID, **OWNER)).status is TaskStatus.COMPLETED


@pytest.mark.asyncio
async def test_startup_fails_without_native_atomic_apis_even_when_empty():
    class LegacyBinding:
        def ls(self, path, *, ctx):
            return []

    store = bucketed.BucketedFileTaskStore(LegacyBinding())
    with pytest.raises(RuntimeError, match="read_versioned.*write_atomic.*remove_versioned"):
        await store.load()


@pytest.mark.asyncio
async def test_retry_continues_after_successful_daily_gc(stores):
    agfs, writer, other, clock = stores
    await writer.create(make_task())
    assert (await writer.maintenance(now=clock[0])).accounts_done == 1

    async def fail_source_remove(path):
        if path == SOURCE:
            raise OSError("source remove unavailable")

    agfs.before_remove_versioned = fail_source_remove
    assert (await outcome(writer)).is_applied
    assert SOURCE in agfs.files and COMPLETED in agfs.files
    assert len(await other.list(ACCOUNT)) == 1
    agfs.before_remove_versioned = None
    report = await writer.maintenance(now=clock[0])
    assert report.archive_retries == 1
    assert SOURCE not in agfs.files and COMPLETED in agfs.files


@pytest.mark.asyncio
async def test_work_finalization_keeps_file_store_blockers_and_events(stores):
    agfs, writer, reader, _ = stores
    await writer.create(make_task())
    work = WorkRecord("running-work", TASK_ID, "Semantic")
    assert (await writer.add_work(work, **OWNER)).is_applied
    assert (await writer.start_work(TASK_ID, work.work_id, **OWNER)).is_applied
    assert (await outcome(writer)).is_applied
    assert await reader.get_task_status(TASK_ID, **OWNER) is TaskStatus.RUNNING
    assert (
        await writer.delete_tasks(TASK_ID, **OWNER)
    ).result.code is StoreOperationCode.ACTIVE_TASK
    assert (
        await writer.finish_work(
            TASK_ID,
            work.work_id,
            WorkState.DONE,
            error=None,
            errors=None,
            context_count_delta=1,
            **OWNER,
        )
    ).is_applied
    task = await reader.get_task_with_events(TASK_ID, **OWNER)
    assert task.status is TaskStatus.COMPLETED
    assert [item["status"] for item in task.execution_events["items"]] == [
        "pending",
        "running",
        "completed",
    ]
    assert SOURCE not in agfs.files and COMPLETED in agfs.files


@pytest.mark.asyncio
async def test_archive_retry_does_not_recreate_deleted_account(stores):
    agfs, writer, _, clock = stores
    await writer.create(make_task())

    async def fail_archive(path, data):
        if path == COMPLETED:
            raise OSError("archive unavailable")

    agfs.before_write = fail_archive
    assert (await outcome(writer)).is_applied
    await agfs.rm("/local/a", recursive=True, auto_pathlock=False, fs_ctx={"account_id": "a"})
    agfs.before_write = None
    assert (await writer.maintenance(now=clock[0])).archive_retries == 1
    assert "/local/a" not in agfs.dirs
    assert await writer.get_task(TASK_ID, **OWNER) is None


@pytest.mark.asyncio
async def test_gc_renews_lease_while_recursive_delete_is_in_flight(stores, monkeypatch):
    agfs, writer, _, clock = stores
    monkeypatch.setattr(bucketed, "_RENEW_SECONDS", 0.01)
    agfs.make_dirs(f"{ROOT}/failed/20261201")
    renewed = asyncio.Event()
    lease_until = []

    async def remember_control(path, data):
        if path == GC and (control := json.loads(data))["owner"]:
            lease_until.append(control["lease_until"])
            if len(lease_until) == 2:
                renewed.set()

    async def wait_for_renewal(path):
        await asyncio.wait_for(renewed.wait(), timeout=1)

    agfs.before_write = remember_control
    agfs.before_rm = wait_for_renewal
    report = await writer.maintenance(now=clock[0])
    assert (report.accounts_done, report.buckets_deleted, report.errors) == (1, 1, 0)
    assert lease_until[1] > lease_until[0]


@pytest.mark.asyncio
@pytest.mark.parametrize("retention_class", ["completed", "failed"])
async def test_gc_recovers_detached_tree_before_listing_and_marking_success(stores, retention_class):
    agfs, writer, _, clock = stores
    parent = f"{ROOT}/{retention_class}"
    orphan = f"{parent}/private-detached/tree/{USER}/{TASK_ID}.json"
    agfs.put(orphan, b"expired detached Task")
    recovered = []

    async def recover(parent_path, *, fs_ctx):
        agfs._ctx(parent_path, fs_ctx)
        if parent_path == parent:
            assert parent not in agfs.listings
            del agfs.files[orphan]
            recovered.append(parent_path)
            return 1
        return 0

    agfs.recover_directory_removals = recover
    report = await writer.maintenance(now=clock[0])
    assert orphan not in agfs.files
    assert recovered == [parent]
    assert (report.accounts_done, report.buckets_deleted, report.errors) == (1, 1, 0)
    assert json.loads(agfs.files[GC][0])["last_gc_date"] == "20261202"


@pytest.mark.asyncio
async def test_gc_recovery_error_keeps_day_retryable(stores):
    agfs, writer, _, clock = stores
    parent = f"{ROOT}/completed"
    orphan = f"{parent}/private-detached/tree/{USER}/{TASK_ID}.json"
    agfs.put(orphan, b"expired detached Task")

    async def recover(parent_path, *, fs_ctx):
        agfs._ctx(parent_path, fs_ctx)
        if parent_path == parent:
            raise OSError("detached tree cleanup unavailable")
        return 0

    agfs.recover_directory_removals = recover
    report = await writer.maintenance(now=clock[0])
    assert orphan in agfs.files
    assert (report.accounts_done, report.errors) == (0, 1)
    assert json.loads(agfs.files[GC][0])["last_gc_date"] == ""

    async def retry(parent_path, *, fs_ctx):
        if parent_path == parent:
            del agfs.files[orphan]
            return 1
        return 0

    agfs.recover_directory_removals = retry
    clock[0] += 3600
    report = await writer.maintenance(now=clock[0])
    assert orphan not in agfs.files
    assert (report.accounts_done, report.buckets_deleted, report.errors) == (1, 1, 0)


@pytest.mark.asyncio
async def test_owner_fence_skips_archive_repair_but_allows_explicit_removal(stores):
    agfs, writer, other, clock = stores
    await writer.create(make_task())

    async def owner_blocked(account, user):
        return (account, user) == (ACCOUNT, USER)

    writer.set_identity_guards(owner_guard=owner_blocked)
    other.set_identity_guards(owner_guard=owner_blocked)
    assert (await outcome(writer)).is_applied
    assert SOURCE in agfs.files and f"{ROOT}/completed" not in agfs.dirs
    await other.load()
    await other.recover_archive_sources()
    assert (await writer.maintenance(now=clock[0])).errors == 0
    assert SOURCE in agfs.files and f"{ROOT}/completed" not in agfs.dirs
    assert [item.task_id for item in (await writer.delete_tasks(TASK_ID, **OWNER)).deleted] == [
        TASK_ID
    ]
    assert SOURCE not in agfs.files


@pytest.mark.asyncio
async def test_account_fence_skips_gc_claim_and_prevents_success_mark(stores):
    agfs, writer, _, clock = stores
    agfs.make_dirs(f"{ROOT}/failed/20261201")
    blocked = True

    async def account_blocked(account):
        return blocked and account == ACCOUNT

    writer.set_identity_guards(account_guard=account_blocked)
    assert (await writer.maintenance(now=clock[0])).accounts_done == 0
    assert f"{ROOT}/_gc" not in agfs.dirs

    async def fence_while_removing(path):
        nonlocal blocked
        blocked = True

    blocked = False
    clock[0] += 3600
    agfs.before_rm = fence_while_removing
    assert (await writer.maintenance(now=clock[0])).accounts_done == 0
    assert not json.loads(agfs.files[GC][0])["last_gc_date"]


@pytest.mark.asyncio
async def test_terminal_skill_cancellation_with_open_work_returns_to_running(stores):
    agfs, writer, other, clock = stores
    await writer.create(make_task())
    work = WorkRecord("running-work", TASK_ID, "Semantic")
    assert (await writer.add_work(work, **OWNER)).is_applied
    assert (await writer.start_work(TASK_ID, work.work_id, **OWNER)).is_applied
    assert (await outcome(other, error="other worker failed")).is_applied
    assert FAILED in agfs.files
    assert (await cancel(writer)).is_applied
    assert SOURCE in agfs.files and FAILED not in agfs.files
    assert await other.get_task_status(TASK_ID, **OWNER) is TaskStatus.CANCELLING
    clock[0] = timestamp(10)
    assert (await other.maintenance(now=clock[0])).errors == 0
    assert await other.get_task_status(TASK_ID, **OWNER) is TaskStatus.CANCELLING
    assert (
        await writer.finish_work(
            TASK_ID,
            work.work_id,
            WorkState.DONE,
            error=None,
            errors=None,
            context_count_delta=0,
            **OWNER,
        )
    ).is_applied
    assert await writer.get_task(TASK_ID, **OWNER) is None
    assert SOURCE not in agfs.files and FAILED not in agfs.files


@pytest.mark.asyncio
async def test_lookup_does_not_miss_task_during_move_back_to_running(stores):
    agfs, writer, other, _ = stores
    await writer.create(make_task())
    work = WorkRecord("running-work", TASK_ID, "Semantic")
    assert (await writer.add_work(work, **OWNER)).is_applied
    assert (await writer.start_work(TASK_ID, work.work_id, **OWNER)).is_applied
    assert (await outcome(other, error="other worker failed")).is_applied

    async def cancel_while_reading(path):
        if path == FAILED:
            agfs.before_read = None
            assert (await cancel(writer)).is_applied

    agfs.before_read = cancel_while_reading
    assert await other.get_task_status(TASK_ID, **OWNER) is TaskStatus.CANCELLING


async def leave_interrupted_create(agfs, store):
    task = make_task()
    task.auth = {"old-identity-secret": True}

    async def interrupt_publication(path, data):
        if path == SOURCE and SOURCE in agfs.files:
            raise OSError("interrupted create")

    agfs.before_write = interrupt_publication
    with pytest.raises(OSError, match="interrupted create"):
        await store.create(task)
    agfs.before_write = None


@pytest.mark.asyncio
async def test_identity_cleanup_removes_interrupted_create(stores):
    agfs, writer, other, _ = stores
    await leave_interrupted_create(agfs, writer)
    assert SOURCE in agfs.files
    assert (await other.delete_tasks(account_id=ACCOUNT, user_id=USER)).accepted
    assert SOURCE not in agfs.files


@pytest.mark.asyncio
async def test_identity_cleanup_removes_stage_created_after_first_running_pass(stores):
    agfs, writer, other, _ = stores
    await writer.create(make_task("already-archived"))
    assert (await outcome(writer, task_id="already-archived")).is_applied
    archived = f"{ROOT}/completed/20261203/{USER}/already-archived.json"

    async def stage_while_scanning_archive(path):
        if path == archived:
            agfs.before_read = None
            await leave_interrupted_create(agfs, writer)

    agfs.before_read = stage_while_scanning_archive
    result = await other.delete_tasks(account_id=ACCOUNT, user_id=USER)
    assert result.accepted
    assert SOURCE not in agfs.files


@pytest.mark.asyncio
async def test_new_create_never_publishes_another_attempts_payload(stores):
    agfs, writer, other, _ = stores
    await leave_interrupted_create(agfs, writer)
    result = await other.create(make_task())
    assert result.created
    assert result.task.auth == {}


@pytest.mark.asyncio
async def test_bulk_delete_does_not_clear_replacement_generation_work(stores, monkeypatch):
    _, writer, other, _ = stores
    await writer.create(make_task())
    assert (await outcome(writer)).is_applied
    original_scan = writer._scan

    async def replace_during_scan(*args, **kwargs):
        captured = await original_scan(*args, **kwargs)
        assert (await other.delete_tasks(TASK_ID, **OWNER)).accepted
        assert (await writer.create(make_task())).created
        assert (
            await writer.add_work(WorkRecord("survivor", TASK_ID, "Semantic"), **OWNER)
        ).is_applied
        return captured

    monkeypatch.setattr(writer, "_scan", replace_during_scan)
    result = await writer.delete_tasks(account_id=ACCOUNT, user_id=USER)
    assert not result.deleted
    assert await writer.get_work(TASK_ID, "survivor", **OWNER) is not None


@pytest.mark.asyncio
async def test_list_does_not_miss_task_during_move_back_to_running(stores):
    agfs, writer, other, _ = stores
    await writer.create(make_task())
    work = WorkRecord("running-work", TASK_ID, "Semantic")
    assert (await writer.add_work(work, **OWNER)).is_applied
    assert (await writer.start_work(TASK_ID, work.work_id, **OWNER)).is_applied
    assert (await outcome(other, error="other worker failed")).is_applied

    async def cancel_while_reading(path):
        if path == FAILED:
            agfs.before_read = None
            assert (await cancel(writer)).is_applied

    agfs.before_read = cancel_while_reading
    records = await other.list(ACCOUNT, user_id=USER)
    assert [(item.task_id, item.status) for item in records] == [(TASK_ID, TaskStatus.CANCELLING)]


@pytest.mark.asyncio
async def test_terminal_work_only_finish_does_not_wait_for_archive_repair(stores):
    agfs, writer, other, _ = stores
    await writer.create(make_task())
    work = WorkRecord("running-work", TASK_ID, "Semantic")
    assert (await writer.add_work(work, **OWNER)).is_applied
    assert (await writer.start_work(TASK_ID, work.work_id, **OWNER)).is_applied

    async def fail_archive(path, data):
        if path == FAILED:
            raise OSError("archive unavailable")

    agfs.before_write = fail_archive
    assert (await outcome(other, error="other worker failed")).is_applied
    assert SOURCE in agfs.files and FAILED not in agfs.files
    result = await writer.finish_work(
        TASK_ID,
        work.work_id,
        WorkState.DONE,
        error=None,
        errors=None,
        context_count_delta=0,
        **OWNER,
    )
    assert result.is_applied
    assert not await writer.has_open_work(TASK_ID, **OWNER)
    assert await other.get_task_status(TASK_ID, **OWNER) is TaskStatus.FAILED
