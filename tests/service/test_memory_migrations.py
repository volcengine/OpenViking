# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Exercise migration dispatch and the tracked compile path with a deterministic planner."""

import asyncio
import contextvars
import json
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from openviking.service.compile.memory import MemoryCompileRunner
from openviking.service.compile.migration_state import MigrationStateStore
from openviking.service.compile.migrations import MemoryMigrationManager
from openviking.service.task.store_file import FileTaskWorkStore
from openviking.service.task.tracker import TaskStatus, TaskTracker
from openviking.session.memory.dataclass import MemoryFile, ResolvedOperation
from openviking.session.memory.memory_updater import MemoryUpdateResult
from openviking_cli.exceptions import NotFoundError
from tests.service.test_memory_migration_state import CTX, PEER, SELF
from tests.service.test_memory_migration_state import fs as fs
from tests.session.memory.test_consolidation_compile import language_config as language_config
from tests.test_task_tracker import _FakeAgfs

pytestmark = pytest.mark.asyncio


@pytest.fixture
def compile_env(fs, language_config, monkeypatch):
    language_config.output_language_override = "en"
    language_config.vlm.get_vlm_instance = lambda: SimpleNamespace(model="test")
    fs.commit = AsyncMock(return_value={"commit_oid": "snapshot"})
    fs.read_file_bytes = AsyncMock(return_value=b"before")
    fs.show = AsyncMock(return_value=b"before")
    service = SimpleNamespace(
        ensure_write_access=AsyncMock(),
        stat=AsyncMock(return_value={"isDir": True}),
        _ensure_initialized=lambda: fs,
    )
    tracker = TaskTracker(FileTaskWorkStore(_FakeAgfs()))
    apply = AsyncMock(return_value=MemoryUpdateResult())
    monkeypatch.setattr("openviking.service.compile.memory.get_task_tracker", lambda: tracker)
    monkeypatch.setattr("openviking.service.compile.memory.MemoryUpdater.apply_operations", apply)
    monkeypatch.setattr(
        "openviking.service.compile.memory.acquire_memory_operation_lease",
        AsyncMock(return_value=None),
    )
    return SimpleNamespace(
        runner=MemoryCompileRunner(service), tracker=tracker, apply=apply, stat=service.stat
    )


def _migration(version, plan, memory_type="preferences"):
    return SimpleNamespace(migration_id=version, memory_type=memory_type, plan=plan)


async def _receipt(fs, version="v1", target=SELF):
    path = MigrationStateStore._path(CTX, target, version)
    return json.loads(await fs._async_agfs.read(path))


async def _schedule(manager, *, peer=False):
    manager.schedule(
        CTX,
        self_enabled=not peer,
        peer_ids={"project"} if peer else set(),
        memory_types={"preferences"},
    )
    await asyncio.sleep(0)  # Dispatch the thread-safe callbacks before draining their tasks.
    await asyncio.gather(*manager._pending)


async def test_worker_thread_dispatch_respects_scope_and_serializes_versions(compile_env, fs):
    entered, release = asyncio.Event(), asyncio.Event()
    caller = contextvars.ContextVar("caller", default=None)
    seen = []
    loop = asyncio.get_running_loop()

    async def plan(run, *, target, **kwargs):
        seen.append((run.migration.migration_id, target, asyncio.get_running_loop(), caller.get()))
        entered.set()
        await release.wait()

    migrations = [
        _migration("skip", plan, "entities"),
        _migration("v1", plan),
        _migration("v2", plan),
    ]
    manager = MemoryMigrationManager(compile_env.runner, migrations)

    def commit_worker():
        caller.set("commit")
        manager.schedule(
            CTX, self_enabled=False, peer_ids={"project"}, memory_types={"preferences"}
        )

    await asyncio.to_thread(commit_worker)
    await asyncio.wait_for(entered.wait(), timeout=5)
    try:
        await asyncio.wait_for(
            _schedule(MemoryMigrationManager(compile_env.runner, migrations), peer=True), timeout=5
        )
        assert seen == [("v1", PEER, loop, None)]
    finally:
        release.set()
        await asyncio.gather(*manager._pending)
        await manager.close()

    assert (await _receipt(fs, "v2", PEER))["status"] == "completed"
    await _schedule(MemoryMigrationManager(compile_env.runner, migrations), peer=True)
    assert seen == [("v1", PEER, loop, None), ("v2", PEER, loop, None)]


async def test_failed_version_defers_next_version_and_review_is_terminal(compile_env, fs):
    async def plan(run, **kwargs):
        if run.claim.attempts == 1:
            raise RuntimeError("planner unavailable")
        run.review.append(f"{SELF}/unknown/food.md")

    next_plan = AsyncMock()
    manager = MemoryMigrationManager(
        compile_env.runner, [_migration("v1", plan), _migration("v2", next_plan)]
    )
    await _schedule(manager)
    assert (await _receipt(fs))["status"] == "failed"
    next_plan.assert_not_awaited()
    await _schedule(manager)
    await _schedule(manager)
    receipt = await _receipt(fs)
    assert receipt["status"] == "needs_review"
    assert receipt["attempts"] == 2
    assert receipt["review"] == [f"{SELF}/unknown/food.md"]
    assert receipt["review_reason"] == "unresolved_items"
    next_plan.assert_awaited_once()
    compile_env.apply.assert_not_awaited()
    fs.commit.assert_not_awaited()


async def test_missing_target_settles_without_planning(compile_env, fs):
    compile_env.stat.side_effect = NotFoundError(SELF)
    plan = AsyncMock()
    manager = MemoryMigrationManager(compile_env.runner, [_migration("v1", plan)])
    await _schedule(manager)
    await _schedule(manager)
    compile_env.stat.assert_awaited_once()
    plan.assert_not_awaited()
    assert (await _receipt(fs))["status"] == "completed"


@pytest.mark.parametrize(
    "case, writes, status",
    [
        ("no_snapshot", 0, "failed"),
        ("missing_source", 0, "failed"),
        ("changed_source", 0, "failed"),
        ("incorrect_write", 1, "needs_review"),
        ("partial_write", 1, "needs_review"),
        ("success", 1, "completed"),
    ],
)
async def test_compile_checks_snapshot_and_verifies_writes(compile_env, fs, case, writes, status):
    uri = f"{SELF}/food.md"

    async def plan(run, **kwargs):
        run.before[uri] = "before"
        run.after[uri] = "after"
        run.operations.upsert_operations.append(
            ResolvedOperation(
                memory_fields={"content": "after"}, memory_type="preferences", uris=[uri]
            )
        )

    fs.read_file_bytes.side_effect = {
        "missing_source": [NotFoundError(uri)],
        "changed_source": [b"edited"],
        "incorrect_write": [b"before", b"different"],
    }.get(case, [b"before", b"after"])
    compile_env.apply.return_value.add_written(uri)
    if case == "no_snapshot":
        fs.commit.return_value = {}
    if case == "partial_write":
        compile_env.apply.return_value.add_error(uri, RuntimeError("partial write"))
    await _schedule(MemoryMigrationManager(compile_env.runner, [_migration("v1", plan)]))
    receipt = await _receipt(fs)
    assert compile_env.apply.await_count == writes
    assert receipt["status"] == status
    assert receipt["snapshot_oid"] == (None if case == "no_snapshot" else "snapshot")
    task = await compile_env.tracker.get(receipt["task_id"], account_id="test", user_id="alice")
    assert task.result["review"] == ([uri] if status == "needs_review" else [])
    if status == "needs_review":
        assert receipt["review"] == [uri]
        assert task.result["review_reason"] == receipt["review_reason"] == "unverified_write"
        assert task.status == TaskStatus.FAILED
        later, unrelated = AsyncMock(), AsyncMock()
        restarted = MemoryMigrationManager(
            compile_env.runner,
            [
                _migration("v1", plan),
                _migration("v2", later),
                _migration("v3", unrelated, "entities"),
            ],
        )
        restarted.schedule(CTX, self_enabled=True, peer_ids=set(), memory_types=None)
        await asyncio.sleep(0)
        await asyncio.gather(*restarted._pending)
        assert compile_env.apply.await_count == 1
        later.assert_not_awaited()
        unrelated.assert_awaited_once()
    if case == "success":
        assert compile_env.apply.await_args.kwargs["raise_on_enqueue_failure"]
        assert task.status == TaskStatus.COMPLETED
        assert task.result["updates"] == [uri]
        assert task.result["snapshot_oid"] == "snapshot"
    elif case == "partial_write":
        assert task.result["errors"] == ["partial write"]
    else:
        assert task.status == TaskStatus.FAILED


async def test_registration_failure_settles_the_public_task(compile_env, fs, monkeypatch):
    monkeypatch.setattr(
        compile_env.tracker, "register_running_task", AsyncMock(side_effect=OSError("unavailable"))
    )
    await _schedule(MemoryMigrationManager(compile_env.runner, [_migration("v1", AsyncMock())]))
    record = await _receipt(fs)
    assert record["status"] == "failed"
    task = await compile_env.tracker.get(record["task_id"], account_id="test", user_id="alice")
    assert task.status == TaskStatus.FAILED
    assert task.result["review"] == []
    compile_env.apply.assert_not_awaited()


async def test_implicit_rename_cannot_delete_an_undeclared_source(compile_env, fs):
    uri = f"{SELF}/editor.md"

    async def plan(run, **kwargs):
        run.before[uri] = None
        run.after[uri] = "Vim"
        run.operations.upsert_operations.append(
            ResolvedOperation(
                memory_type="preferences",
                uris=[uri],
                memory_fields={"content": "Vim"},
                old_memory_file_content=MemoryFile(
                    uri=f"{SELF}/alice/editor.md", content="Vim", memory_type="preferences"
                ),
            )
        )

    fs.read_file_bytes.side_effect = [NotFoundError(uri), b"Vim"]
    await _schedule(MemoryMigrationManager(compile_env.runner, [_migration("v1", plan)]))
    compile_env.apply.assert_not_awaited()
    fs.commit.assert_not_awaited()
    assert (await _receipt(fs))["status"] == "failed"


@pytest.mark.parametrize("during_apply", [False, True])
async def test_shutdown_only_reports_recovery_paths_after_checkpoint(compile_env, fs, during_apply):
    uri = f"{SELF}/editor.md"
    applying = asyncio.Event()

    async def plan(run, **kwargs):
        run.before[uri] = "before"
        run.after[uri] = "after"
        run.operations.upsert_operations.append(
            ResolvedOperation(
                memory_type="preferences", uris=[uri], memory_fields={"content": "after"}
            )
        )

    async def interrupted_write(*args, **kwargs):
        applying.set()
        await asyncio.Event().wait()

    if during_apply:
        compile_env.apply.side_effect = interrupted_write
    else:
        fs.read_file_bytes.side_effect = interrupted_write
    manager = MemoryMigrationManager(compile_env.runner, [_migration("v1", plan)])
    manager.schedule(CTX, self_enabled=True, peer_ids=set(), memory_types={"preferences"})
    try:
        await asyncio.wait_for(applying.wait(), timeout=5)
    finally:
        await manager.close()
    record = await _receipt(fs)
    assert record["status"] == ("needs_review" if during_apply else "failed")
    task = await compile_env.tracker.get(record["task_id"], account_id="test", user_id="alice")
    assert task.status == TaskStatus.FAILED
    assert task.result and task.result["snapshot_oid"] == record["snapshot_oid"] == "snapshot"
    if during_apply:
        assert task.result["review"] == record["review"] == [uri]
        assert record["review_reason"] == task.result["review_reason"] == "unverified_write"
    else:
        assert task.result["review"] == []
        compile_env.apply.assert_not_awaited()


@pytest.mark.parametrize("case", ["ignored", "concurrent_edit", "unrelated_ignore"])
async def test_only_apply_with_a_restorable_and_current_source(compile_env, tmp_path, case):
    from openviking.pyagfs import get_binding_client
    from openviking.server.identity import RequestContext, Role
    from openviking.storage.viking_fs import VikingFS
    from tests.agfs.test_viking_fs_git import _write_workspace

    config, root = _write_workspace(tmp_path)
    client = get_binding_client()[0](git_config_path=str(config))
    try:
        client.mount("localfs", "/local", {"local_dir": str(root)})
        vfs = VikingFS(
            agfs=client,
            content_cache_config=SimpleNamespace(
                enabled=True, ttl_seconds=600, max_entries=8, max_entry_bytes=65536
            ),
        )
        compile_env.runner._fs._ensure_initialized = lambda: vfs
        uri = f"{SELF}/editor.md"
        await vfs.write_file(uri, "before", ctx=CTX)
        await vfs.write_file(f"{SELF}/unrelated.txt", "unrelated", ctx=CTX)
        await vfs.set_gitignore(
            "*.md\n" if case == "ignored" else "*.txt\n",
            ctx=RequestContext(CTX.user, Role.ROOT),
        )

        async def plan(run, **kwargs):
            run.before[uri] = await vfs.read_file(uri, ctx=CTX)
            run.after[uri] = None
            run.operations.delete_file_contents.append(
                MemoryFile(uri=uri, content="before", memory_type="preferences")
            )

        async def apply(*args, **kwargs):
            await vfs.rm(uri, ctx=CTX)
            return MemoryUpdateResult()

        compile_env.apply.side_effect = apply
        if case == "concurrent_edit":
            commit = vfs.commit

            async def concurrent_commit(**kw):
                result = await commit(**kw)
                # A different process edited the file after the snapshot.
                (root / "test/user/alice/memories/preferences/editor.md").write_text("new")
                return result

            vfs.commit = concurrent_commit

        await _schedule(MemoryMigrationManager(compile_env.runner, [_migration("v1", plan)]))
        if case == "unrelated_ignore":
            compile_env.apply.assert_awaited_once()
            assert (await _receipt(vfs))["status"] == "completed"
        else:
            compile_env.apply.assert_not_awaited()
            assert (await _receipt(vfs))["status"] == "failed"
    finally:
        client.close()
