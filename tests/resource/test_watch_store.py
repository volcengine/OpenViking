# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Watch store contracts on File, SQLite, MySQL and PostgreSQL.

In file mode every simulated node shares the one process's store. Set
OPENVIKING_WATCH_MYSQL_PARAMS to a JSON object of connection parameters for
an isolated MySQL database; the fixture provisions a randomly named table from
openviking/service/sql/001_watch_tasks.sql and drops them afterwards.
OPENVIKING_WATCH_POSTGRES_PARAMS similarly enables PostgreSQL using its shipped DDL.
"""

import asyncio
import base64
import json
import os
import uuid
from datetime import datetime, timedelta
from pathlib import Path

import pytest
import pytest_asyncio

from openviking.privacy.sanitizer import PrivacySanitizer
from openviking.privacy.service import UserPrivacyConfigService
from openviking.resource.watch_store import WatchStore
from openviking.resource.watch_store_file import FileWatchStore
from openviking.resource.watch_store_mysql import MySQLWatchStore
from openviking.resource.watch_store_postgres import PostgresWatchStore
from openviking.resource.watch_store_sqlite import SQLiteWatchStore
from openviking.resource.watch_types import (
    PermissionDeniedError,
    WatchAuthority,
    WatchPatch,
    WatchRunResult,
    WatchTask,
)
from openviking_cli.exceptions import ConflictError, InvalidArgumentError
from tests.utils.watch_fixtures import local_viking_fs, reserve_watch

MYSQL_PARAMS = os.environ.get("OPENVIKING_WATCH_MYSQL_PARAMS")
POSTGRES_PARAMS = os.environ.get("OPENVIKING_WATCH_POSTGRES_PARAMS")
SCHEMA = Path(__file__).parents[2] / "openviking/service/sql/001_watch_tasks.sql"
POSTGRES_SCHEMA = SCHEMA.with_name("001_watch_tasks_postgres.sql")
ACCOUNT = "account-a"
OWNER = WatchAuthority(ACCOUNT, "user-a", "user")
CONNECTOR_AUTH = {"provider": "connector_encrypted", "ciphertext": "unused"}
ENCRYPTION_KEY = base64.urlsafe_b64encode(b"k" * 32).decode()


def _mysql_connection(params):
    import pymysql

    values = {key: value for key, value in params.items() if key != "maxsize"}
    return pymysql.connect(**values, charset="utf8mb4", autocommit=True)


@pytest_asyncio.fixture(params=["file", "sqlite", "mysql", "postgres", "http"])
async def make_store(request, tmp_path):
    """Return a factory for stores sharing one database (one per simulated node)."""
    created: list[WatchStore] = []
    cleanup = None
    if request.param == "file":
        viking_fs = local_viking_fs(tmp_path / "agfs")
    elif request.param in {"sqlite", "http"}:
        params = {
            "path": str(tmp_path / "watch.db"),
            "credential_encryption_key": ENCRYPTION_KEY,
        }
    elif request.param == "mysql":
        if not MYSQL_PARAMS:
            pytest.skip("OPENVIKING_WATCH_MYSQL_PARAMS is not configured")
        base = json.loads(MYSQL_PARAMS)
        table = "ov_test_watch_" + uuid.uuid4().hex[:12]
        params = {**base, "table": table, "credential_encryption_key": ENCRYPTION_KEY}

        def provision():
            connection = _mysql_connection(base)
            sql = SCHEMA.read_text()
            sql = sql[sql.index("CREATE TABLE") :].replace("ov_watch_tasks", table)
            with connection.cursor() as cursor:
                for statement in sql.split(";"):
                    if statement.strip():
                        cursor.execute(statement)
            return connection

        connection = await asyncio.to_thread(provision)

        def cleanup():
            try:
                with connection.cursor() as cursor:
                    cursor.execute(f"DROP TABLE `{table}`")
            finally:
                connection.close()

    else:
        if not POSTGRES_PARAMS:
            pytest.skip("OPENVIKING_WATCH_POSTGRES_PARAMS is not configured")
        import psycopg
        from psycopg import sql

        base = json.loads(POSTGRES_PARAMS)
        table = "ov_test_watch_" + uuid.uuid4().hex[:12]
        params = {**base, "table": table, "credential_encryption_key": ENCRYPTION_KEY}
        connect = {key: value for key, value in base.items() if key != "maxsize"}
        connect["dbname"] = connect.pop("database")

        def provision():
            connection = psycopg.connect(**connect, autocommit=True)
            try:
                ddl = POSTGRES_SCHEMA.read_text().replace("ov_watch_tasks", table)
                ddl = "\n".join(
                    line for line in ddl.splitlines() if not line.lstrip().startswith("--")
                )
                for statement in ddl.split(";"):
                    if statement.strip():
                        connection.execute(statement)
            except BaseException:
                connection.close()
                raise
            return connection

        connection = await asyncio.to_thread(provision)

        def cleanup():
            try:
                connection.execute(sql.SQL("DROP TABLE {}").format(sql.Identifier(table)))
            finally:
                connection.close()

    async def factory(service_name: str = "watch-test", **overrides) -> WatchStore:
        if request.param == "file":
            if created:
                return created[0]
            store: WatchStore = FileWatchStore(viking_fs)
        else:
            cls = {
                "mysql": MySQLWatchStore,
                "postgres": PostgresWatchStore,
                "sqlite": SQLiteWatchStore,
                "http": SQLiteWatchStore,
            }[request.param]
            store = cls(service_name=service_name, params={**params, **overrides})
        await store.initialize()
        created.append(store)
        if request.param == "http":
            from tests.utils.task_service import StoreHTTPPeer

            client_store = StoreHTTPPeer(watches=store).client().watches
            await client_store.initialize()
            created.insert(0, client_store)
            return client_store
        return store

    try:
        yield factory
    finally:
        try:
            for store in created:
                await store.close()
        finally:
            if cleanup is not None:
                await asyncio.to_thread(cleanup)


@pytest_asyncio.fixture
async def store(make_store):
    return await make_store()


async def create(store, uri="viking://resources/a", *, initial_run_id=None, due=False, **values):
    values.setdefault("account_id", ACCOUNT)
    values.setdefault("user_id", "user-a")
    values.setdefault("path", "https://example.org/doc")
    if due:
        values["created_at"] = datetime.now() - timedelta(minutes=5)
    task = WatchTask(to_uri=uri, watch_interval=1, **values)
    task.next_execution_time = task.calculate_next_execution_time() if task.is_active else None
    await store.create_task(task, initial_run_id=initial_run_id)
    return task


@pytest.mark.asyncio
@pytest.mark.parametrize("make_store", ["sqlite", "mysql", "postgres"], indirect=True)
async def test_sql_duplicate_watch_id_reports_conflict_without_overwriting(store):
    task = await create(store, task_id="duplicate-id")
    with pytest.raises(ConflictError, match="already exists"):
        await create(store, "viking://resources/other", task_id=task.task_id)
    assert (await store.get_task(task.task_id)).to_uri == task.to_uri
    await create(store, "viking://resources/other", task_id="new-id")


@pytest.mark.parametrize("violation", ["not_null", "check"])
@pytest.mark.asyncio
@pytest.mark.parametrize("make_store", ["sqlite", "mysql", "postgres"], indirect=True)
async def test_sql_create_preserves_nonduplicate_constraint_error(store, violation):
    from sqlalchemy import text
    from sqlalchemy.exc import IntegrityError, OperationalError

    if store.provider == "sqlite" and violation == "check":
        pytest.skip("SQLite CHECK constraints must be defined before table creation")
    task = WatchTask(
        task_id="invalid-id",
        path="https://example.org/doc",
        to_uri="viking://resources/invalid",
        account_id=ACCOUNT,
        user_id=OWNER.user_id,
    )
    if violation == "not_null":
        # Bypass model validation to exercise the database constraint.
        task = task.model_copy(update={"original_role": None})
    else:

        async def provision_check():
            async with store._transaction() as session:
                await session.execute(
                    text(
                        f"ALTER TABLE {store._table_name} ADD CONSTRAINT watch_role_guard "
                        "CHECK (original_role <> 'invalid')"
                    )
                )

        await store._sql_runtime.run(provision_check)
        task.original_role = "invalid"
    # PyMySQL classifies CHECK violations as OperationalError.
    expected_error = (
        OperationalError if store.provider == "mysql" and violation == "check" else IntegrityError
    )
    with pytest.raises(expected_error) as raised:
        await store.create_task(task)
    if store.provider == "postgres":
        assert raised.value.orig.sqlstate == ("23502" if violation == "not_null" else "23514")
    elif store.provider == "sqlite":
        assert "NOT NULL constraint failed" in str(raised.value.orig)
    else:
        assert raised.value.orig.args[0] == (1048 if violation == "not_null" else 3819)
    assert await store.get_task(task.task_id) is None
    # The failed transaction must release the connection and permit a retry.
    await create(store, task.to_uri, task_id=task.task_id)


@pytest.mark.asyncio
async def test_list_pages_return_public_fields_and_stable_ties(make_store):
    first, second = await make_store(), await make_store()
    timestamp = datetime(2026, 7, 24, 10)
    tasks = [
        await create(
            first,
            f"viking://resources/page-{index}",
            task_id=f"page-{index}",
            created_at=timestamp if index < 4 else timestamp + timedelta(seconds=1),
            auth_state=CONNECTOR_AUTH,
            connector_states={"stream": {"secret": "private"}},
            source_checkpoint={"cursor": "x" * 10000},
            source_type="url",
            processor_kwargs={"nested": [True, {"name": "中文"}]},
        )
        for index in range(5)
    ]
    deleted = await create(
        first, "viking://resources/deleted", initial_run_id="deleted-run", created_at=timestamp
    )
    await first.delete_task(deleted.task_id, OWNER)
    seen = []
    cursor = None
    while True:
        page = await second.list_tasks_page(OWNER, limit=2, cursor=cursor)
        assert page.total == 5
        assert 1 <= len(page.tasks) <= 2
        seen.extend(page.tasks)
        cursor = page.next_cursor
        if cursor is None:
            break
    assert seen == [task.to_dict() for task in reversed(tasks)]
    # Listing must not strip private state from shared cached tasks or other callers.
    stored = await first.get_task(tasks[0].task_id, OWNER)
    assert stored.auth_state == CONNECTOR_AUTH
    assert stored.source_checkpoint == tasks[0].source_checkpoint


@pytest.mark.asyncio
async def test_list_cursor_survives_deleted_boundary_and_newer_insert(store):
    timestamp = datetime(2026, 7, 24, 10)
    for task_id in ("a", "b", "c", "d"):
        await create(store, f"viking://resources/{task_id}", task_id=task_id, created_at=timestamp)
    first = await store.list_tasks_page(OWNER, limit=2)
    assert [task["task_id"] for task in first.tasks] == ["d", "c"]
    await store.delete_task("c", OWNER)
    await create(store, "viking://resources/e", task_id="e", created_at=timestamp)
    second = await store.list_tasks_page(OWNER, limit=2, cursor=first.next_cursor)
    assert [task["task_id"] for task in second.tasks] == ["b", "a"]
    assert second.total == 4
    assert second.next_cursor is None


@pytest.mark.asyncio
async def test_list_pages_enforce_identity_filters_and_cursor_scope(store):
    active = await create(store, "viking://resources/active")
    await create(store, "viking://resources/paused", is_active=False)
    await create(store, "viking://resources/other-user", user_id="other")
    await create(store, "viking://resources/other-account", account_id="other")
    page = await store.list_tasks_page(OWNER, active_only=True, limit=1)
    assert page.tasks == [active.to_dict()]
    assert page.total == 1
    assert page.next_cursor is None
    page = await store.list_tasks_page(OWNER, limit=1)
    assert page.total == 2
    for authority, active_only in (
        (OWNER, True),
        (WatchAuthority(ACCOUNT, "other", "user"), False),
        (WatchAuthority("other", OWNER.user_id, "user"), False),
        (WatchAuthority(), False),
    ):
        with pytest.raises(InvalidArgumentError):
            await store.list_tasks_page(
                authority, active_only=active_only, limit=1, cursor=page.next_cursor
            )
    assert (await store.list_tasks_page(WatchAuthority(), limit=200)).total == 4


@pytest.mark.asyncio
async def test_list_pages_validate_limit_and_cursor(store):
    for limit in (0, -1, 201, True):
        with pytest.raises(InvalidArgumentError):
            await store.list_tasks_page(OWNER, limit=limit)
    for cursor in ("", "garbage", "e30=", "W10=", "x" * 2049):
        with pytest.raises(InvalidArgumentError):
            await store.list_tasks_page(OWNER, cursor=cursor)
    page = await store.list_tasks_page(OWNER)
    assert page.tasks == []
    assert page.total == 0
    assert page.next_cursor is None


@pytest.mark.asyncio
async def test_snapshot_reservations_are_exclusive_across_nodes(make_store):
    first, second = await make_store(), await make_store()
    task = await create(first, due=True)
    candidate = (await first.due_candidates(1))[0]

    runs = await asyncio.gather(*[node.begin_run(candidate) for node in (first, second) * 3])

    winners = [run for run in runs if run is not None]
    assert len(winners) == 1
    state = await second.get_state(task.task_id)
    assert state.current_run_id == winners[0].run_id
    assert state.run_started_at is not None
    assert await first.due_candidates(10) == []
    assert [s.current_run_id for s in await second.running()] == [winners[0].run_id]


@pytest.mark.asyncio
async def test_start_without_id_and_attach_real_task_across_nodes(make_store):
    first, second = await make_store(), await make_store()
    task = await create(first, due=True, auth_state=CONNECTOR_AUTH)
    run = await reserve_watch(
        first,
        task.task_id,
        target_uri=task.to_uri,
    )
    assert run
    await first.patch_task(task.task_id, WatchPatch({"path": "changed", "reason": "new"}))
    assert run.run_id is None
    assert run.task.path == "https://example.org/doc"
    assert run.task.auth_state == CONNECTOR_AUTH
    assert not await second.has_running_overlap(ACCOUNT, [task.to_uri])
    assert await second.due_candidates(10) == []
    claims = await asyncio.gather(
        first.attach_task(task.task_id, "real-a", started_at=run.started_at),
        second.attach_task(task.task_id, "real-b", started_at=run.started_at),
    )
    assert sum(claims) == 1
    state = await first.get_state(task.task_id)
    assert state.current_run_id == ("real-a" if claims[0] else "real-b")
    assert await second.finish_run(
        task.task_id, state.current_run_id, WatchRunResult(status="completed")
    )
    assert (await first.get_state(task.task_id)).run_started_at is None


@pytest.mark.asyncio
async def test_expired_start_cannot_attach_or_settle_next_submission(make_store):
    first, second = await make_store(), await make_store()
    task = await create(first, due=True)
    run = await reserve_watch(
        first,
        task.task_id,
        target_uri=task.to_uri,
    )
    assert await second.finish_run(
        task.task_id, None, WatchRunResult(status="failed"), started_at=run.started_at
    )
    next_run = await reserve_watch(second, task.task_id, target_uri=task.to_uri, manual=True)
    assert next_run
    assert not await first.attach_task(task.task_id, "late", started_at=run.started_at)
    assert not await first.finish_run(
        task.task_id, None, WatchRunResult(status="failed"), started_at=run.started_at
    )
    assert await second.attach_task(task.task_id, "new", started_at=next_run.started_at)


@pytest.mark.asyncio
async def test_candidate_freezes_current_parameters_only_when_occupied(store):
    task = await create(store, due=True)
    candidate = (await store.due_candidates(1))[0]
    assert candidate.task_id == task.task_id
    assert not hasattr(candidate, "task")
    await store.patch_task(
        task.task_id, WatchPatch({"instruction": "latest", "path": "https://example.org/latest"})
    )
    run = await store.begin_run(candidate)
    assert run is not None
    assert run.task.instruction == "latest"
    assert run.task.path == "https://example.org/latest"
    assert run.task.run_source_checkpoint_version == run.task.source_checkpoint_version == 1
    assert await store.finish_run(
        task.task_id, None, WatchRunResult(status="completed"), started_at=run.started_at
    )

    moved_uri = "viking://resources/moved"
    await store.move(account_id=ACCOUNT, from_uri=task.to_uri, to_uri=moved_uri)
    assert await store.begin_run(candidate, manual=True) is None
    await store.move(account_id=ACCOUNT, from_uri=moved_uri, to_uri=task.to_uri)
    current = await store.begin_run(candidate, manual=True)
    assert current is not None and current.task.instruction == "latest"


@pytest.mark.asyncio
async def test_reservation_requires_due_enabled_and_unmoved_target(store):
    not_due = await create(store, "viking://resources/later")
    task = await create(store, due=True)

    assert (
        await reserve_watch(store, not_due.task_id, run_id="not-due", target_uri=not_due.to_uri)
        is None
    )
    assert (
        await reserve_watch(
            store,
            task.task_id,
            run_id="moved",
            target_uri="viking://resources/moved",
            manual=True,
        )
        is None
    )
    await store.patch_task(task.task_id, WatchPatch({"is_active": False}))
    assert await reserve_watch(store, task.task_id, run_id="paused", target_uri=task.to_uri) is None

    manual = await reserve_watch(
        store,
        task.task_id,
        run_id="manual",
        target_uri=task.to_uri,
        manual=True,
    )
    assert manual is not None and manual.run_id == "manual"


@pytest.mark.asyncio
async def test_deactivate_idle_skips_occupied_and_moved_watches(store):
    occupied = await create(store, "viking://resources/busy", initial_run_id="run-1")
    task = await create(store, due=True)

    assert not await store.deactivate_idle(
        occupied.task_id, target_uri=occupied.to_uri, error="gone"
    )
    assert not await store.deactivate_idle(
        task.task_id, target_uri="viking://resources/moved", error="gone"
    )
    assert await store.deactivate_idle(task.task_id, target_uri=task.to_uri, error="gone")

    assert not (await store.get_task(task.task_id)).is_active
    assert (await store.get_state(occupied.task_id)).current_run_id == "run-1"


@pytest.mark.asyncio
@pytest.mark.parametrize("status", ["completed", "failed"])
async def test_only_the_owning_run_can_settle_and_advance_its_cursor(store, status):
    task = await create(
        store, initial_run_id="run-1", auth_state=CONNECTOR_AUTH, connector_states={"cursor": 1}
    )

    result = WatchRunResult(
        status=status,
        execution_task_id="run-1",
        connector_states={"cursor": 2},
        has_connector_states=True,
    )
    assert not await store.finish_run(task.task_id, "run-2", result)
    assert (await store.get_state(task.task_id)).current_run_id == "run-1"
    assert await store.finish_run(
        task.task_id,
        "run-1",
        result,
    )
    assert not await store.finish_run(task.task_id, "run-1", WatchRunResult(status="failed"))

    state = await store.get_state(task.task_id)
    assert state.current_run_id is None
    assert state.task.last_status == status
    assert state.task.last_task_id == "run-1"
    assert state.task.connector_states == {"cursor": 2}
    expected = state.task.last_execution_time.timestamp() + 60
    assert abs(state.task.next_execution_time.timestamp() - expected) < 1

    second = await reserve_watch(
        store,
        task.task_id,
        run_id="run-2",
        target_uri=task.to_uri,
        manual=True,
    )
    assert second is not None
    assert not await store.finish_run(
        task.task_id,
        "run-1",
        WatchRunResult(status="failed", error="stale"),
    )

    state = await store.get_state(task.task_id)
    assert state.current_run_id == "run-2"
    assert state.task.last_status == status


@pytest.mark.asyncio
async def test_pause_wins_over_concurrent_run_settlement(store):
    task = await create(store, initial_run_id="run-1")
    await asyncio.gather(
        store.patch_task(task.task_id, WatchPatch({"is_active": False}), OWNER),
        store.finish_run(task.task_id, "run-1", WatchRunResult(status="completed")),
    )

    state = await store.get_state(task.task_id)
    assert state.task.is_active is False
    assert state.task.last_status == "completed"
    assert state.task.next_execution_time is None


@pytest.mark.asyncio
async def test_permissions(store):
    task = await create(store)
    intruder = WatchAuthority(ACCOUNT, "user-b", "admin")

    assert await store.get_task(task.task_id, intruder) is None
    with pytest.raises(PermissionDeniedError):
        await store.patch_task(task.task_id, WatchPatch({"reason": "x"}), intruder)
    with pytest.raises(PermissionDeniedError):
        await store.delete_task(task.task_id, intruder)
    assert (await store.patch_task(task.task_id, WatchPatch({"reason": "x"}), OWNER)).reason == "x"


@pytest.mark.asyncio
@pytest.mark.parametrize("is_active", [False, True])
async def test_native_targets_remain_exclusive_within_their_account(store, is_active):
    await create(store, is_active=is_active)
    await create(store, auth_state=CONNECTOR_AUTH)
    with pytest.raises(ConflictError):
        await create(store)
    await create(store, account_id="account-b")


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("first_connector", "second_connector"), [(False, True), (True, False), (True, True)]
)
async def test_connector_targets_can_share_with_any_watch(store, first_connector, second_connector):
    first = await create(
        store, auth_state=CONNECTOR_AUTH if first_connector else None, initial_run_id="first"
    )
    second = await create(
        store, auth_state=CONNECTOR_AUTH if second_connector else None, initial_run_id="second"
    )

    assert len(await store.list_tasks(OWNER)) == 2
    assert (await store.get_state(first.task_id)).current_run_id == "first"
    assert (await store.get_state(second.task_id)).current_run_id == "second"


@pytest.mark.asyncio
async def test_occupied_tombstone_is_hidden_and_purged_on_settlement(store):
    task = await create(store, initial_run_id="run-1")

    assert await store.delete_task(task.task_id, OWNER)
    assert await store.get_task(task.task_id) is None
    assert await store.list_tasks(OWNER) == []
    assert (
        await reserve_watch(
            store,
            task.task_id,
            run_id="deleted",
            target_uri=task.to_uri,
            manual=True,
        )
        is None
    )
    assert await store.has_running_overlap(ACCOUNT, [task.to_uri])

    await store.finish_run(task.task_id, "run-1", WatchRunResult(status="cancelled"))
    assert await store.get_state(task.task_id) is None


@pytest.mark.asyncio
async def test_delete_tasks_returns_runs_to_release(store):
    idle = await create(store, "viking://resources/idle")
    busy = await create(store, "viking://resources/busy", initial_run_id="run-1")
    other = await create(store, "viking://resources/other", user_id="user-b")

    running = await store.delete_tasks(ACCOUNT, "user-a")

    assert [(state.task.task_id, state.current_run_id) for state in running] == [
        (busy.task_id, "run-1")
    ]
    assert await store.get_state(idle.task_id) is None
    assert (await store.get_state(busy.task_id)).deleted
    assert await store.get_task(other.task_id) is not None


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("target", "uris", "expected"),
    [
        ("viking://resources/a/b", ["viking://resources/a"], True),
        ("viking://resources/a/b", ["viking://resources/a/b/c.md"], True),
        ("viking://resources/a/b", ["viking://resources/a/bc"], False),
        ("viking://resources/a_b", ["viking://resources/a%b"], False),
    ],
)
async def test_running_overlap_uses_path_boundaries(store, target, uris, expected):
    await create(store, target, initial_run_id="run-1")

    assert await store.has_running_overlap(ACCOUNT, uris) is expected
    assert await store.has_running_overlap("account-b", uris) is False


@pytest.mark.asyncio
async def test_connector_runs_reserve_watch_without_occupying_shared_target(make_store):
    first, second = await make_store(), await make_store()
    task = await create(
        first,
        "viking://resources",
        initial_run_id="connector-first",
        due=True,
        auth_state=CONNECTOR_AUTH,
    )
    state = await second.get_state(task.task_id)
    assert state.current_run_id == "connector-first"
    assert [run.task_id for run in await second.running()] == [task.task_id]
    assert await second.due_candidates(10) == []
    assert await second.begin_run(await second.get_candidate(task.task_id), manual=True) is None
    assert not await second.has_running_overlap(ACCOUNT, ["viking://resources/other"])
    assert not await second.finish_run(task.task_id, "stale", WatchRunResult(status="completed"))
    assert await second.finish_run(
        task.task_id, "connector-first", WatchRunResult(status="completed")
    )

    run = await first.begin_run(await first.get_candidate(task.task_id), manual=True)
    assert run is not None and run.run_id is None
    # Periodic submissions reserve the Watch without occupying the shared target.
    assert not await second.has_running_overlap(ACCOUNT, ["viking://resources/other"])
    assert await first.attach_task(task.task_id, "connector-periodic", started_at=run.started_at)
    assert not await second.has_running_overlap(ACCOUNT, ["viking://resources/other"])
    assert await second.begin_run(await second.get_candidate(task.task_id), manual=True) is None
    assert not await second.finish_run(
        task.task_id, "connector-first", WatchRunResult(status="failed")
    )
    assert await second.finish_run(
        task.task_id, "connector-periodic", WatchRunResult(status="completed")
    )
    assert not await first.has_running_overlap(ACCOUNT, ["viking://resources/other"])


@pytest.mark.asyncio
@pytest.mark.parametrize("connector", [False, True])
async def test_begin_run_rejects_candidate_with_changed_lock_requirement(store, connector):
    task = await create(store, auth_state=CONNECTOR_AUTH if connector else None)
    candidate = await store.get_candidate(task.task_id)
    assert candidate.connector is connector
    await store.patch_task(
        task.task_id, WatchPatch({"auth_state": None if connector else CONNECTOR_AUTH})
    )
    assert await store.begin_run(candidate, manual=True) is None
    current = await store.get_candidate(task.task_id)
    assert current.connector is not connector
    assert await store.begin_run(current, manual=True) is not None


@pytest.mark.asyncio
async def test_running_connector_does_not_hide_overlapping_native_watch(store):
    await create(store, "viking://resources", auth_state=CONNECTOR_AUTH, initial_run_id="connector")
    native = await create(store, "viking://resources/native", initial_run_id="native")
    assert not await store.has_running_overlap(ACCOUNT, ["viking://resources/sibling"])
    assert await store.has_running_overlap(ACCOUNT, [native.to_uri + "/child"])


@pytest.mark.asyncio
async def test_scan_pages_do_not_lose_due_or_running_watches(store):
    tasks = [await create(store, f"viking://resources/{i}", due=True) for i in range(3)]
    due = await store.due_candidates(2)
    remaining = await store.due_candidates(2, offset=2)
    assert [candidate.task_id for candidate in due + remaining] == [task.task_id for task in tasks]
    for candidate in due + remaining:
        run = await store.begin_run(candidate)
        await store.attach_task(run.task_id, f"scan-{run.task_id}", started_at=run.started_at)
    page = await store.running(limit=2)
    remaining = await store.running(after=page[-1].task_id, limit=2)
    assert [state.task_id for state in page + remaining] == sorted(task.task_id for task in tasks)


@pytest.mark.asyncio
@pytest.mark.parametrize("make_store", ["sqlite", "mysql", "postgres"], indirect=True)
async def test_sql_running_scan_does_not_decrypt_private_state(make_store):
    first = await make_store()
    task = await create(
        first,
        due=True,
        auth_state=CONNECTOR_AUTH,
        connector_states={"private": "state"},
        source_checkpoint={"private": "x" * 10000},
        instruction="中文 instruction",
    )
    second = await make_store(
        credential_encryption_key=base64.urlsafe_b64encode(b"z" * 32).decode()
    )
    candidates = await second.due_candidates(10)
    assert [candidate.task_id for candidate in candidates] == [task.task_id]
    assert await second.get_candidate(task.task_id) == candidates[0]
    with pytest.raises(RuntimeError, match="Cannot decrypt"):
        await second.begin_run(candidates[0])
    assert await second.running() == []
    run = await first.begin_run(candidates[0])
    await first.attach_task(task.task_id, "scan", started_at=run.started_at)
    states = await second.running()
    assert len(states) == 1
    state = states[0]
    assert (state.task_id, state.current_run_id, state.run_started_at) == (
        task.task_id,
        "scan",
        run.started_at,
    )
    assert state.connector and state.instruction == task.instruction
    with pytest.raises(RuntimeError, match="Cannot decrypt"):
        await second.get_state(task.task_id)


@pytest.mark.asyncio
@pytest.mark.parametrize("source_connector", [False, True])
@pytest.mark.parametrize("target_connector", [False, True])
async def test_move_only_conflicts_between_native_watches(
    store, source_connector, target_connector
):
    source, target = "viking://resources/source", "viking://resources/target"
    moving = await create(store, source, auth_state=CONNECTOR_AUTH if source_connector else None)
    staying = await create(store, target, auth_state=CONNECTOR_AUTH if target_connector else None)
    moving_connector = await create(store, source, auth_state=CONNECTOR_AUTH)
    staying_connector = await create(store, target, auth_state=CONNECTOR_AUTH)
    if not source_connector and not target_connector:
        with pytest.raises(ConflictError):
            await store.move(account_id=ACCOUNT, from_uri=source, to_uri=target)
        assert (await store.get_task(moving.task_id)).to_uri == source
        assert (await store.get_task(moving_connector.task_id)).to_uri == source
    else:
        moved = await store.move(account_id=ACCOUNT, from_uri=source, to_uri=target)
        assert set(moved.task_ids) == {moving.task_id, moving_connector.task_id}
        assert (await store.get_task(moving.task_id)).to_uri == target
        assert (await store.get_task(moving_connector.task_id)).to_uri == target
    assert (await store.get_task(staying.task_id)).to_uri == target
    assert (await store.get_task(staying_connector.task_id)).to_uri == target


@pytest.mark.asyncio
async def test_move_escapes_nothing_and_respects_boundaries(store):
    exact = await create(store, "viking://resources/a_b")
    child = await create(store, "viking://resources/a_b/c")
    lookalike = await create(store, "viking://resources/aXb")
    sibling = await create(store, "viking://resources/a_bc")

    moved = await store.move(
        account_id=ACCOUNT,
        from_uri="viking://resources/a_b",
        to_uri="viking://resources/z",
    )

    assert set(moved.task_ids) == {exact.task_id, child.task_id}
    assert (await store.get_task(child.task_id)).to_uri == "viking://resources/z/c"
    assert (await store.get_task(lookalike.task_id)).to_uri == "viking://resources/aXb"
    assert (await store.get_task(sibling.task_id)).to_uri == "viking://resources/a_bc"


@pytest.mark.asyncio
async def test_move_with_task_ids_is_exact_and_reversible(store):
    root = await create(store, "viking://resources/source")
    child = await create(store, "viking://resources/source/child")

    moved = await store.move(
        account_id=ACCOUNT,
        from_uri="viking://resources/source",
        to_uri="viking://resources/target",
        task_ids=[child.task_id],
    )
    assert moved.task_ids == (child.task_id,)
    assert (await store.get_task(root.task_id)).to_uri == "viking://resources/source"
    assert (await store.get_task(child.task_id)).to_uri == "viking://resources/target/child"

    restored = await store.move(
        account_id=ACCOUNT,
        from_uri="viking://resources/target",
        to_uri="viking://resources/source",
        task_ids=moved.task_ids,
    )
    assert restored.task_ids == moved.task_ids
    assert (await store.get_task(child.task_id)).to_uri == "viking://resources/source/child"


@pytest.mark.asyncio
async def test_move_rejects_incomplete_explicit_task_selection(store):
    task = await create(store, "viking://resources/source")

    with pytest.raises(ConflictError, match="source changed"):
        await store.move(
            account_id=ACCOUNT,
            from_uri="viking://resources/source",
            to_uri="viking://resources/target",
            task_ids=[task.task_id, "missing"],
        )

    assert (await store.get_task(task.task_id)).to_uri == "viking://resources/source"


@pytest.mark.asyncio
@pytest.mark.parametrize("make_store", ["sqlite", "mysql", "postgres"], indirect=True)
async def test_service_names_partition_rows(make_store):
    first = await make_store()
    other = await make_store("other-service")
    task = await create(first, initial_run_id="run-1")

    assert await other.get_state(task.task_id) is None
    assert await other.running() == []
    assert not await other.has_running_overlap(ACCOUNT, [task.to_uri])
    await create(other)


@pytest.mark.parametrize(
    "key,error",
    [
        ("not base64!", "must be base64-encoded"),
        (base64.b64encode(b"short").decode(), "must decode to exactly 32 bytes"),
    ],
)
def test_sql_store_rejects_malformed_encryption_keys(key, error):
    with pytest.raises(ValueError, match=f"credential_encryption_key {error}"):
        MySQLWatchStore(
            service_name="watch-test",
            params={
                "user": "u",
                "password": "p",
                "database": "d",
                "credential_encryption_key": key,
            },
        )


class TestFileRecovery:
    @pytest.mark.asyncio
    async def test_large_snapshot_is_unchanged_until_run_settles(self, watch_vfs, watch_store):
        payload = {"entries": {str(index): "x" * 1000 for index in range(2000)}}
        task = await create(watch_store, due=True, source_checkpoint=payload)
        data = json.loads(await watch_vfs.read_file(FileWatchStore.STORAGE_URI))
        bulk = [
            WatchTask(
                task_id=f"bulk-{index}",
                path="https://example.org/doc",
                to_uri=f"viking://resources/bulk/{index}",
                account_id=ACCOUNT,
                user_id="user-a",
                is_active=False,
                watch_interval=1,
            )
            for index in range(1001)
        ]
        data["tasks"].extend(item.to_storage_dict() for item in bulk)
        await watch_vfs.write_file(FileWatchStore.STORAGE_URI, json.dumps(data))
        watch_store = FileWatchStore(watch_vfs)
        await watch_store.initialize()
        snapshot = await watch_vfs.read_file(FileWatchStore.STORAGE_URI)
        assert len(snapshot) > 2_000_000
        run = await watch_store.begin_run((await watch_store.due_candidates(1))[0])
        assert run
        assert await watch_vfs.read_file(FileWatchStore.STORAGE_URI) == snapshot
        assert await watch_store.attach_task(task.task_id, "real-task", started_at=run.started_at)
        assert await watch_vfs.read_file(FileWatchStore.STORAGE_URI) == snapshot
        assert await watch_store.has_running_overlap(ACCOUNT, [task.to_uri])

        reopened = FileWatchStore(watch_vfs)
        await reopened.initialize()
        assert await reopened.running() == []
        assert [candidate.task_id for candidate in await reopened.due_candidates(10)] == [
            task.task_id
        ]
        await watch_store.patch_task(task.task_id, WatchPatch({"reason": "updated"}), OWNER)
        saved = await watch_vfs.read_file(FileWatchStore.STORAGE_URI)
        fields = json.loads(saved)["tasks"][0]
        assert (
            not {"current_run_id", "run_started_at", "run_source_checkpoint_version"}
            & fields.keys()
        )
        await watch_store.patch_task(task.task_id, WatchPatch({"reason": "updated"}), OWNER)
        assert await watch_vfs.read_file(FileWatchStore.STORAGE_URI) == saved
        reloaded = FileWatchStore(watch_vfs)
        await reloaded.initialize()
        state = await reloaded.get_state(task.task_id)
        assert state.current_run_id is None and state.run_started_at is None
        assert await watch_store.finish_run(
            task.task_id,
            "real-task",
            WatchRunResult(status="completed", source_checkpoint={"cursor": "next"}),
        )
        assert await watch_vfs.read_file(FileWatchStore.STORAGE_URI) != snapshot
        settled = FileWatchStore(watch_vfs)
        await settled.initialize()
        assert await settled.running() == []
        assert (await settled.get_task(task.task_id)).source_checkpoint == {"cursor": "next"}
        moved = await settled.move(
            account_id=ACCOUNT,
            from_uri="viking://resources/bulk",
            to_uri="viking://resources/moved",
        )
        assert len(moved.task_ids) == 1001
        after_move = FileWatchStore(watch_vfs)
        await after_move.initialize()
        assert (await after_move.get_task("bulk-1000")).to_uri == "viking://resources/moved/1000"

    @pytest.mark.asyncio
    async def test_legacy_file_normalizes_active_paused_and_deleted_watches(self, watch_vfs):
        created = datetime.now() - timedelta(hours=1)
        legacy = {
            "path": "https://example.org/doc",
            "to_uri": "viking://resources/doc",
            "created_at": created.isoformat(),
            "watch_interval": 5,
        }
        await watch_vfs.write_file(
            FileWatchStore.STORAGE_URI,
            json.dumps(
                {
                    "tasks": [
                        {**legacy, "task_id": "active"},
                        {
                            **legacy,
                            "task_id": "paused",
                            "to_uri": "viking://resources/paused",
                            "is_active": False,
                            "next_execution_time": created.isoformat(),
                            "current_run_id": "old-task",
                            "run_started_at": 1.0,
                            "run_source_checkpoint_version": 0,
                        },
                        {
                            **legacy,
                            "task_id": "deleted",
                            "to_uri": "viking://resources/deleted",
                            "deleted": True,
                            "current_run_id": "deleted-task",
                            "run_started_at": 1.0,
                        },
                    ]
                }
            ),
        )
        store = FileWatchStore(watch_vfs)
        await store.initialize()
        active = await store.get_task("active")
        assert active is not None
        assert active.next_execution_time == created + timedelta(minutes=5)
        assert active.processing_mode == "semantic_and_vectors"
        paused = await store.get_task("paused")
        assert paused is not None and paused.next_execution_time is None
        assert await store.running() == []
        assert await store.get_state("deleted") is None
        saved = json.loads(await watch_vfs.read_file(FileWatchStore.STORAGE_URI))
        assert {task["task_id"] for task in saved["tasks"]} == {"active", "paused"}

    @pytest.mark.asyncio
    async def test_corrupt_primary_recovers_from_backup(self, watch_vfs, watch_store):
        task = await create(watch_store)
        await watch_store.patch_task(task.task_id, WatchPatch({"reason": "updated"}), OWNER)
        await watch_vfs.write_file(FileWatchStore.STORAGE_URI, "{not json")
        reopened = FileWatchStore(watch_vfs)
        await reopened.initialize()
        loaded = await reopened.get_task(task.task_id)
        assert loaded is not None and loaded.to_uri == task.to_uri
        saved = json.loads(await watch_vfs.read_file(FileWatchStore.STORAGE_URI))
        assert [task["task_id"] for task in saved["tasks"]] == [task.task_id]

    @pytest.mark.asyncio
    async def test_occupied_deletion_is_persisted_without_runtime_occupancy(
        self, watch_vfs, watch_store
    ):
        sanitizer = PrivacySanitizer(UserPrivacyConfigService(watch_vfs))
        connector_states = {"cursor": "x" * sanitizer.max_content_bytes}
        retained = await create(
            watch_store,
            "viking://resources/retained",
            connector_states=connector_states,
        )
        task = await create(watch_store, initial_run_id="run-1")
        watch_vfs.set_privacy_sanitizer(sanitizer)
        await watch_store.delete_task(task.task_id, OWNER)
        assert await watch_store.has_running_overlap(ACCOUNT, [task.to_uri])
        snapshot = await watch_vfs.read_file(FileWatchStore.STORAGE_URI)
        reopened = FileWatchStore(watch_vfs)
        await reopened.initialize()
        loaded = await reopened.get_task(retained.task_id)
        assert loaded is not None and loaded.connector_states == connector_states
        assert await reopened.get_task(task.task_id) is None
        assert await reopened.get_state(task.task_id) is None
        assert not await reopened.has_running_overlap(ACCOUNT, [task.to_uri])
        await watch_store.finish_run(task.task_id, "run-1", WatchRunResult(status="cancelled"))
        assert await watch_vfs.read_file(FileWatchStore.STORAGE_URI) == snapshot
        assert await watch_store.get_state(task.task_id) is None

    @pytest.mark.asyncio
    async def test_can_persist_under_the_resources_tree_lock(self, watch_vfs, watch_manager):
        async with watch_manager.locks.tree("default", "viking://resources"):
            task = await create(watch_manager.store, initial_run_id="run-1")
            await watch_manager.finish_run(
                task.task_id, "run-1", WatchRunResult(status="completed")
            )
        reopened = FileWatchStore(watch_vfs)
        await reopened.initialize()
        loaded = await reopened.get_task(task.task_id)
        assert loaded is not None and loaded.last_status == "completed"
