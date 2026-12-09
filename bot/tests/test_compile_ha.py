"""Shared Compile ownership, frozen-input recovery and bounded shutdown."""

import asyncio
import multiprocessing
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from vikingbot.compile.models import (
    MAX_COMPILE_RESTARTS,
    CompileErrorInfo,
    CompileFailure,
    CompileRequest,
    CompileTask,
    SanitizedCompileRequest,
    utc_now,
)
from vikingbot.compile.service import BotCompileService
from vikingbot.compile.store import CompileTaskStore
from vikingbot.config.schema import Config


def record(status="running"):
    return CompileTask(
        task_id="cmp_ha",
        principal_scope="principal",
        sanitized_request=SanitizedCompileRequest(
            **{
                "from": ["viking://resources/input"],
                "to": "viking://resources/output",
                "skill": "viking://agent/skills/wiki",
                "instruction": "Frozen input",
            }
        ),
        status=status,
        stage="queued",
        created_at=utc_now(),
        updated_at=utc_now(),
    )


def service(tmp_path):
    result = BotCompileService(
        agent_loop=SimpleNamespace(config=Config(storage_workspace=str(tmp_path)))
    )
    result._openviking_auth_mode = lambda: "dev"
    return result


def request():
    return CompileRequest(
        **{
            "from": ["viking://resources/changed"],
            "to": "viking://resources/changed",
            "skill": "viking://agent/skills/changed",
            "instruction": "Different input",
        }
    )


def increment(root, ready):
    async def run():
        store = CompileTaskStore(Path(root))
        ready.wait(10)
        for _ in range(25):
            await store.update(
                "cmp_ha", lambda task: task.meta.update(count=task.meta.get("count", 0) + 1)
            )

    asyncio.run(run())


def hold(root, pipe):
    owner = CompileTaskStore(Path(root)).claim_execution("cmp_ha")
    pipe.send(owner is not None)
    pipe.recv()
    owner.close()


async def test_two_processes_update_without_lost_writes(tmp_path):
    store = CompileTaskStore(tmp_path)
    await store.create(record())
    ctx = multiprocessing.get_context("spawn")
    ready = ctx.Event()
    processes = [ctx.Process(target=increment, args=(str(tmp_path), ready)) for _ in range(2)]
    try:
        for process in processes:
            process.start()
        ready.set()
        for process in processes:
            await asyncio.to_thread(process.join, 20)
            assert process.exitcode == 0
        assert (await store.get("cmp_ha")).meta["count"] == 50
    finally:
        for process in processes:
            if process.is_alive():
                process.kill()
                process.join(5)


async def test_live_owner_survives_scan_and_crash_releases_lock(tmp_path):
    store = CompileTaskStore(tmp_path)
    await store.create(record())
    ctx = multiprocessing.get_context("spawn")
    parent, child = ctx.Pipe()
    process = ctx.Process(target=hold, args=(str(tmp_path), child))
    process.start()
    try:
        assert await asyncio.to_thread(parent.poll, 15)
        assert parent.recv()
        assert store.claim_execution("cmp_ha") is None
        assert await store.mark_interrupted_failed() == 0
        assert (await store.get("cmp_ha")).status == "running"
        process.kill()
        await asyncio.to_thread(process.join, 5)
        assert await store.mark_interrupted_failed() == 1
        assert (await store.get("cmp_ha")).error.code == "BOT_RESTARTED"
    finally:
        if process.is_alive():
            process.kill()
        process.join(5)
        parent.close()
        child.close()


async def test_prune_respects_owner_and_create_is_exclusive(tmp_path):
    stores = [CompileTaskStore(tmp_path), CompileTaskStore(tmp_path)]
    results = await asyncio.gather(
        *(store.create(record("completed")) for store in stores), return_exceptions=True
    )
    assert results.count(None) == 1
    assert sum(isinstance(value, FileExistsError) for value in results) == 1
    owner = stores[0].claim_execution("cmp_ha")
    try:
        assert await stores[1].prune_terminal(retention_seconds=0, max_records=0) == 0
    finally:
        owner.close()
    assert await stores[1].prune_terminal(retention_seconds=0, max_records=0) == 1


@pytest.mark.parametrize(
    "status", ["running", "interrupted", "failed", "cancelled", "completed", "cancelling"]
)
async def test_only_interruption_resumes_original_id_and_inputs(tmp_path, status):
    bot = service(tmp_path)
    task = record("failed" if status == "interrupted" else status)
    if task.status == "failed":
        task.error = CompileErrorInfo(
            code="BOT_RESTARTED" if status == "interrupted" else "BUSINESS_FAILURE", message="test"
        )
    await bot.store.create(task)
    bot._normalize_request = AsyncMock(side_effect=AssertionError("must use frozen input"))
    bot._run_task = AsyncMock()
    accepted = await bot.create_task(request(), principal_scope="principal", task_id="cmp_ha")
    await asyncio.gather(*bot._tasks)
    assert accepted.task_id == "cmp_ha"
    if status in {"running", "interrupted"}:
        assert bot._run_task.await_args.args[1].instruction == "Frozen input"
    else:
        bot._run_task.assert_not_awaited()
    assert (await bot.store.get("cmp_ha")).sanitized_request == task.sanitized_request
    assert bot._admitted_tasks == 0


async def test_status_is_read_only_and_reports_orphan_to_started_replica(tmp_path):
    bot = service(tmp_path)
    await bot.start()
    await bot.store.create(record())
    before = bot.store._path("cmp_ha").read_bytes()
    owner = bot.store.claim_execution("cmp_ha")
    try:
        assert (await bot.get_task("cmp_ha", principal_scope="principal"))["status"] == "running"
    finally:
        owner.close()
    response = await bot.get_task("cmp_ha", principal_scope="principal")
    assert response["error"]["code"] == "BOT_RESTARTED"
    assert await bot.get_task("cmp_ha", principal_scope="stranger") is None
    assert bot.store._path("cmp_ha").read_bytes() == before
    assert not bot._tasks


async def test_recovery_requires_same_principal_and_authentication(tmp_path):
    bot = service(tmp_path)
    await bot.store.create(record())
    bot._openviking_auth_mode = lambda: "api_key"
    for principal, code in [("stranger", "PERMISSION_DENIED"), ("principal", "UNAUTHENTICATED")]:
        with pytest.raises(CompileFailure) as error:
            await bot.create_task(request(), principal_scope=principal, task_id="cmp_ha")
        assert error.value.code == code
    assert bot._admitted_tasks == 0 and not bot._tasks


@pytest.mark.parametrize("restarts", [MAX_COMPILE_RESTARTS, -1, "2", True])
async def test_restart_limit_is_durable_and_fail_closed(tmp_path, restarts):
    bot = service(tmp_path)
    task = record()
    task.meta["restarts"] = restarts
    await bot.store.create(task)
    bot._run_task = AsyncMock()
    await bot.create_task(request(), principal_scope="principal", task_id="cmp_ha")
    assert (await bot.store.get("cmp_ha")).error.code == "RECOVERY_EXHAUSTED"
    bot._run_task.assert_not_awaited()
    assert bot._admitted_tasks == 0


async def test_other_replica_cancel_waits_for_owner_cleanup(tmp_path):
    owner, other = service(tmp_path), service(tmp_path)
    await owner.store.create(record())
    started, cleaning, release = asyncio.Event(), asyncio.Event(), asyncio.Event()

    async def run(*args):
        started.set()
        try:
            await asyncio.Event().wait()
        finally:
            cleaning.set()
            await release.wait()

    owner._run_task = run
    await owner._resume_task(await owner.store.get("cmp_ha"), {})
    await started.wait()
    try:
        assert (await other.cancel_task("cmp_ha", principal_scope="principal"))[
            "status"
        ] == "cancelling"
        await asyncio.wait_for(cleaning.wait(), 2)
        assert other.store.claim_execution("cmp_ha") is None
        assert (await other.get_task("cmp_ha", principal_scope="principal"))[
            "status"
        ] == "cancelling"
        release.set()
        await asyncio.gather(*owner._tasks)
        assert (await other.get_task("cmp_ha", principal_scope="principal"))[
            "status"
        ] == "cancelled"
    finally:
        release.set()
        await owner.close()


async def test_cancel_before_first_turn_skips_business(tmp_path):
    bot = service(tmp_path)
    await bot.store.create(record())
    bot._run_task = AsyncMock()
    await bot._resume_task(await bot.store.get("cmp_ha"), {})
    await bot.cancel_task("cmp_ha", principal_scope="principal")
    await asyncio.gather(*bot._tasks)
    bot._run_task.assert_not_awaited()
    assert (await bot.store.get("cmp_ha")).status == "cancelled"


@pytest.mark.parametrize("finish", [False, True])
async def test_shutdown_drains_or_cancels_with_owner_cleanup(tmp_path, finish):
    bot = service(tmp_path)
    bot._drain_timeout_seconds = 0.02
    await bot.store.create(record())
    started, release = asyncio.Event(), asyncio.Event()
    events = []

    async def run(*args):
        started.set()
        try:
            await release.wait()
            events.append("finished")
        finally:
            events.append("cleaned")

    bot._run_task = run
    await bot._resume_task(await bot.store.get("cmp_ha"), {})
    await started.wait()
    closing = asyncio.create_task(bot.close())
    if finish:
        release.set()
    await asyncio.wait_for(closing, 1)
    assert events == (["finished", "cleaned"] if finish else ["cleaned"])
    assert bot._admitted_tasks == 0 and not bot._tasks
    with pytest.raises(CompileFailure, match="draining"):
        await bot.create_task(request(), principal_scope="principal")


async def test_cleanup_timeout_retains_owner(tmp_path, monkeypatch):
    monkeypatch.setattr("vikingbot.compile.service.SHUTDOWN_CLEANUP_SECONDS", 0.03)
    bot = service(tmp_path)
    bot._drain_timeout_seconds = 0
    await bot.store.create(record())
    started, release = asyncio.Event(), asyncio.Event()

    async def run(*args):
        started.set()
        try:
            await asyncio.Event().wait()
        finally:
            await release.wait()

    bot._run_task = run
    await bot._resume_task(await bot.store.get("cmp_ha"), {})
    await started.wait()
    try:
        with pytest.raises(RuntimeError, match="shutdown cleanup"):
            await bot.close()
        assert bot.store.claim_execution("cmp_ha") is None
    finally:
        release.set()
        await asyncio.gather(*bot._tasks, return_exceptions=True)
    await bot.close()
    assert bot._admitted_tasks == 0


async def test_runner_cancelled_before_first_turn_releases_owner(tmp_path):
    bot = service(tmp_path)
    await bot.store.create(record())
    await bot._resume_task(await bot.store.get("cmp_ha"), {})
    runner = next(iter(bot._tasks))
    runner.cancel()
    await asyncio.gather(runner, return_exceptions=True)
    await bot.close()
    assert bot._admitted_tasks == 0 and not bot._tasks
    owner = bot.store.claim_execution("cmp_ha")
    assert owner is not None
    owner.close()


async def test_shutdown_during_submission_does_not_start_a_late_runner(tmp_path):
    bot = service(tmp_path)

    async def normalize(*args, **kwargs):
        bot._closing = True
        return record().sanitized_request

    bot._normalize_request = normalize
    bot._run_task = AsyncMock()
    with pytest.raises(CompileFailure, match="draining"):
        await bot.create_task(request(), principal_scope="principal", task_id="cmp_ha")
    assert not bot._tasks and bot._admitted_tasks == 0
    bot._run_task.assert_not_awaited()
    owner = bot.store.claim_execution("cmp_ha")
    assert owner is not None
    owner.close()
