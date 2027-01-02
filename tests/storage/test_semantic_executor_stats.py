# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

import asyncio
from types import SimpleNamespace
from typing import Any
from unittest.mock import AsyncMock

import pytest

from openviking.core.context import ContextLevel
from openviking.server.identity import RequestContext, Role
from openviking.service.task.queue_middleware import TaskWorkQueueMiddleware
from openviking.service.task.work_index import (
    TaskWorkRejected,
    bind_task_context,
    get_task_context,
)
from openviking.storage.abstract_overview import (
    freshness_metadata,
    parse_abstract_overview,
    render_abstract_overview,
)
from openviking.storage.errors import LockAcquisitionError
from openviking.storage.queuefs.named_queue import NamedQueue
from openviking.storage.queuefs.semantic_executor import (
    SemanticTreeExecutor,
    SemanticTreeScheduler,
    SemanticTreeStats,
    SemanticTreeWork,
)
from openviking.storage.queuefs.semantic_ops.directory_generation import DirectoryGeneration
from openviking.telemetry import (
    OperationTelemetry,
    bind_telemetry,
    get_current_telemetry,
)
from openviking.utils import model_aimd
from openviking_cli.session.user_id import UserIdentifier


class _FakeVikingFS:
    def __init__(self, tree, abstracts=None):
        self._tree = tree
        self._abstracts = abstracts or {}
        self.writes = []
        self._async_agfs = self

    async def ls(self, uri, node_limit=None, ctx=None):
        del node_limit
        return self._tree.get(uri, [])

    async def write_file(self, path, content, ctx=None, lease_ref=None):
        self.writes.append((path, content))

    async def abstract(self, uri, ctx=None):
        return self._abstracts.get(uri, "")

    async def pathlock_acquire_exact_batch(self, paths):
        return {"paths": paths}

    async def pathlock_release(self, lease):
        return None

    def _uri_to_path(self, uri, ctx=None):
        return uri.replace("viking://", "/local/acc1/")


class _FakeProcessor:
    def __init__(self, verify_streaming=False):
        self.vectorized_dirs = []
        self.vectorized_files = []
        self.vectorized_contexts = {}
        self.summarized_files = []
        self.overview_inputs = []
        self.verify_streaming = verify_streaming

    async def _generate_single_file_summary(self, file_path, llm_sem=None, ctx=None):
        self.summarized_files.append(file_path)
        result = {"name": file_path.split("/")[-1], "summary": "summary"}
        if self.verify_streaming:
            result["content"] = "x" * 100_000
        return result

    async def _load_indexed_file_summaries(self, file_paths, ctx=None):
        return {}

    async def _generate_directory_semantics(
        self, dir_uri, file_summaries, children_abstracts, **kwargs
    ):
        self.overview_inputs.append((dir_uri, file_summaries, children_abstracts, kwargs))
        if self.verify_streaming:
            assert all("content" not in item for item in file_summaries)
            assert all(
                f"{dir_uri}/{item['name']}" in self.vectorized_files for item in file_summaries
            )
        return DirectoryGeneration(overview="overview", abstract="abstract")

    async def _vectorize_directory(
        self,
        uri,
        context_type,
        abstract,
        overview,
        ctx=None,
        ingest_options=None,
    ):
        self.vectorized_dirs.append(uri)

    async def _vectorize_single_file(
        self,
        parent_uri,
        context_type,
        file_path,
        summary_dict,
        ctx=None,
        use_summary=False,
        ingest_options=None,
        file_md5=None,
    ):
        if self.verify_streaming:
            assert summary_dict["content"]
        self.vectorized_files.append(file_path)
        task_context = get_task_context()
        self.vectorized_contexts[file_path] = (
            task_context.task_id if task_context is not None else None,
            get_current_telemetry().telemetry_id,
        )

    async def _vectorize_directory_simple(self, uri, context_type, abstract, overview, ctx=None):
        await self._vectorize_directory(uri, context_type, abstract, overview, ctx=ctx)


class _TrackingProcessor(_FakeProcessor):
    def __init__(self):
        super().__init__()
        self.active_summaries = 0
        self.max_active_summaries = 0

    async def _generate_single_file_summary(self, file_path, llm_sem=None, ctx=None):
        self.active_summaries += 1
        self.max_active_summaries = max(self.max_active_summaries, self.active_summaries)
        try:
            await asyncio.sleep(0.01)
            return {"name": file_path.split("/")[-1], "summary": "summary"}
        finally:
            self.active_summaries -= 1


class _ScheduledExecutor:
    def __init__(self, run) -> None:
        self.closed = False
        self.failure = None
        self._run = run

    def _start_scheduled_work(self) -> None:
        return None

    def _finish_scheduled_work(self) -> None:
        return None

    async def _run_work(self, _work) -> None:
        await self._run()

    def fail(self, exc: Exception) -> None:
        self.failure = exc


def _patch_semantic_config(monkeypatch, *, overview_sample_limit=32):
    monkeypatch.setattr(
        "openviking.storage.queuefs.semantic_executor.get_openviking_config",
        lambda: SimpleNamespace(
            semantic=SimpleNamespace(overview_sample_limit=overview_sample_limit)
        ),
    )


def test_rate_limit_recovery_uses_current_episode_not_historical_success(monkeypatch):
    from openviking.utils import model_aimd

    now = 1000.0
    monkeypatch.setattr(model_aimd.time, "monotonic", lambda: now)
    window = model_aimd.ModelAimd(1)
    window._last_success_at = 0.0
    window._limited(0, 0)
    assert not window.recovery_exhausted(1, now)


@pytest.mark.asyncio
async def test_mixed_credential_rate_limit_retries_in_model_queue(monkeypatch):
    from openviking.models.model_error import ModelError, ModelErrorKind
    from openviking.utils.exceptions import AllCredentialsFailedError
    from openviking.utils.model_aimd import OfflineModelQueue

    monkeypatch.setattr("openviking.utils.model_aimd.MODEL_RATE_LIMIT_COOLDOWN_SECONDS", 0)
    monkeypatch.setattr("openviking.utils.model_aimd.MODEL_RATE_LIMIT_PROBE_SECONDS", 0)
    queue = OfflineModelQueue(1)
    attempts = 0

    async def invoke():
        nonlocal attempts
        attempts += 1
        if attempts == 1:
            rate = ModelError(ModelErrorKind.RATE_LIMIT_ERROR, "429")
            auth = ModelError(ModelErrorKind.AUTHENTICATION_ERROR, "401")
            raise AllCredentialsFailedError(
                [("primary", rate.kind, rate, 0), ("backup", auth.kind, auth, 1)]
            )
        return "ok"

    assert await queue.call(invoke) == "ok"
    assert attempts == 2


@pytest.mark.asyncio
async def test_semantic_executor_stats_collects_nodes(monkeypatch):
    root_uri = "viking://resources/root"
    tree = {
        root_uri: [
            {"name": "a.txt", "isDir": False},
            {"name": "b.txt", "isDir": False},
            {"name": "child", "isDir": True},
        ],
        f"{root_uri}/child": [
            {"name": "c.txt", "isDir": False},
        ],
    }
    fake_fs = _FakeVikingFS(tree)
    monkeypatch.setattr(
        "openviking.storage.queuefs.semantic_executor.get_viking_fs", lambda: fake_fs
    )
    _patch_semantic_config(monkeypatch)

    processor = _FakeProcessor(verify_streaming=True)
    ctx = RequestContext(user=UserIdentifier("acc1", "user1"), role=Role.USER)
    executor = SemanticTreeExecutor(
        processor=processor,
        context_type="resource",
        max_concurrent_llm=2,
        ctx=ctx,
    )
    await executor.run(root_uri)
    await asyncio.sleep(0)

    stats = executor.get_stats()
    assert isinstance(stats, SemanticTreeStats)
    assert stats.total_nodes == 5  # 2 dirs + 3 files
    assert stats.pending_nodes == 0
    assert stats.done_nodes == 5
    assert stats.in_progress_nodes == 0
    assert processor.vectorized_dirs == [f"{root_uri}/child", root_uri]
    assert sorted(processor.vectorized_files) == sorted(
        [
            f"{root_uri}/a.txt",
            f"{root_uri}/b.txt",
            f"{root_uri}/child/c.txt",
        ]
    )


@pytest.mark.asyncio
async def test_semantic_executor_bounds_active_node_work(monkeypatch):
    root_uri = "viking://resources/root"
    tree = {
        root_uri: [{"name": f"file-{idx}.txt", "isDir": False} for idx in range(40)],
    }
    fake_fs = _FakeVikingFS(tree)
    monkeypatch.setattr(
        "openviking.storage.queuefs.semantic_executor.get_viking_fs", lambda: fake_fs
    )
    _patch_semantic_config(monkeypatch)

    processor = _TrackingProcessor()
    ctx = RequestContext(user=UserIdentifier("acc1", "user1"), role=Role.USER)
    executor = SemanticTreeExecutor(
        processor=processor,
        context_type="resource",
        max_concurrent_llm=3,
        ctx=ctx,
    )

    max_running = 0
    run_task = asyncio.create_task(executor.run(root_uri))
    while not run_task.done():
        max_running = max(max_running, executor.get_stats().in_progress_nodes)
        await asyncio.sleep(0)
    await run_task

    stats = executor.get_stats()
    assert stats.total_nodes == 41
    assert stats.done_nodes == 41
    assert stats.pending_nodes == 0
    assert stats.in_progress_nodes == 0
    assert processor.max_active_summaries <= 3
    assert max_running <= 3
    assert len(processor.vectorized_files) == 40
    assert len(processor.overview_inputs[-1][1]) == 32


@pytest.mark.asyncio
@pytest.mark.parametrize("sample_limit", [4, 32])
async def test_incremental_wide_directory_samples_summary_inputs(monkeypatch, sample_limit):
    root_uri = "viking://resources/wide"
    tree = {
        root_uri: [{"name": f"file-{idx:03}.txt", "isDir": False} for idx in range(40)],
    }
    fake_fs = _FakeVikingFS(tree)
    monkeypatch.setattr(
        "openviking.storage.queuefs.semantic_executor.get_viking_fs", lambda: fake_fs
    )
    _patch_semantic_config(monkeypatch, overview_sample_limit=sample_limit)

    processor = _FakeProcessor()
    ctx = RequestContext(user=UserIdentifier("acc1", "user1"), role=Role.USER)
    executor = SemanticTreeExecutor(
        processor=processor,
        context_type="resource",
        max_concurrent_llm=2,
        ctx=ctx,
        incremental_update=True,
        target_uri=root_uri,
        recursive=False,
        changes={"modified": [f"{root_uri}/file-004.txt"]},
    )

    await executor.run(root_uri)

    assert len(processor.summarized_files) == sample_limit + 1
    assert f"{root_uri}/file-004.txt" in processor.vectorized_files
    _, summaries, _, coverage = processor.overview_inputs[-1]
    assert len(summaries) == sample_limit
    assert summaries[0]["name"] == "file-000.txt"
    assert summaries[-1]["name"] == "file-039.txt"
    assert "file-004.txt" not in {item["name"] for item in summaries}
    assert coverage["total_entries"] == 40
    overview = parse_abstract_overview(dict(fake_fs.writes)[f"{root_uri}/.overview.md"])
    assert overview.metadata["freshness"] == freshness_metadata(40, sample_limit)


@pytest.mark.asyncio
async def test_non_recursive_memory_samples_files_and_child_abstracts_together(monkeypatch):
    root_uri = "viking://user/alice/memories"
    child_a = f"{root_uri}/a-child"
    child_d = f"{root_uri}/d-child"
    tree = {
        root_uri: [
            {"name": "a-child", "isDir": True},
            {"name": "b.md", "isDir": False},
            {"name": "c.md", "isDir": False},
            {"name": "d-child", "isDir": True},
            {"name": "e.md", "isDir": False},
            {"name": "f.md", "isDir": False},
        ],
        child_a: [{"name": "nested.md", "isDir": False}],
        child_d: [{"name": "nested.md", "isDir": False}],
    }
    fake_fs = _FakeVikingFS(tree, abstracts={child_a: "child a abstract"})
    monkeypatch.setattr(
        "openviking.storage.queuefs.semantic_executor.get_viking_fs", lambda: fake_fs
    )
    _patch_semantic_config(monkeypatch, overview_sample_limit=3)

    processor = _FakeProcessor()
    ctx = RequestContext(user=UserIdentifier("acc1", "alice"), role=Role.USER)
    executor = SemanticTreeExecutor(
        processor=processor,
        context_type="memory",
        max_concurrent_llm=2,
        ctx=ctx,
        recursive=False,
        skip_vectorization=True,
        generation_trigger="reindex",
    )

    await executor.run(root_uri)

    assert processor.summarized_files == [f"{root_uri}/{name}.md" for name in ("c", "f")]
    assert executor.get_stats().total_nodes == 3
    assert processor.vectorized_files == []
    assert processor.vectorized_dirs == []
    _, file_summaries, child_abstracts, coverage = processor.overview_inputs[-1]
    assert [item["name"] for item in file_summaries] == ["c.md", "f.md"]
    assert child_abstracts == [
        {"name": "a-child", "abstract": "child a abstract"},
    ]
    assert coverage["total_entries"] == 6


@pytest.mark.asyncio
async def test_busy_parent_snapshot_preserves_changed_file_work(monkeypatch):
    root_uri = "viking://resources/wide"
    changed = f"{root_uri}/file-020.txt"
    tree = {
        root_uri: [{"name": f"file-{idx:03}.txt", "isDir": False} for idx in range(40)],
    }
    fake_fs = _FakeVikingFS(tree)
    # The pending-counter read only locks when a sidecar exists; provide one
    # so the busy lock is actually exercised.
    sidecar = render_abstract_overview(
        ContextLevel.ABSTRACT, root_uri, "abstract", {"freshness": freshness_metadata(40, 4, 0)}
    )

    async def read_file(uri, ctx=None):
        if uri == f"{root_uri}/.abstract.md":
            return sidecar
        raise FileNotFoundError(uri)

    monkeypatch.setattr(fake_fs, "read_file", read_file, raising=False)
    monkeypatch.setattr(
        "openviking.storage.queuefs.semantic_executor.get_viking_fs", lambda: fake_fs
    )
    _patch_semantic_config(monkeypatch, overview_sample_limit=4)
    monkeypatch.setattr(
        fake_fs, "pathlock_acquire_exact_batch", AsyncMock(side_effect=LockAcquisitionError("busy"))
    )

    processor = _FakeProcessor()
    ctx = RequestContext(user=UserIdentifier("acc1", "user1"), role=Role.USER)
    executor = SemanticTreeExecutor(
        processor=processor,
        context_type="resource",
        max_concurrent_llm=2,
        ctx=ctx,
        incremental_update=True,
        target_uri=root_uri,
        recursive=False,
        changes={"modified": [changed]},
        generation_trigger="content_write",
    )

    await executor.run(root_uri)

    assert processor.vectorized_files == [changed]
    assert processor.vectorized_dirs == []
    assert executor.get_stats().total_nodes == 2


@pytest.mark.asyncio
async def test_directory_listing_lock_conflict_propagates_for_retry(monkeypatch):
    root_uri = "viking://resources"
    changed = f"{root_uri}/cp-source-test.md"
    fake_fs = _FakeVikingFS({})
    fake_fs.ls = AsyncMock(side_effect=LockAcquisitionError("source write still locked"))
    monkeypatch.setattr(
        "openviking.storage.queuefs.semantic_executor.get_viking_fs", lambda: fake_fs
    )
    _patch_semantic_config(monkeypatch)

    executor = SemanticTreeExecutor(
        processor=_FakeProcessor(),
        context_type="resource",
        max_concurrent_llm=2,
        ctx=RequestContext(user=UserIdentifier("acc1", "user1"), role=Role.USER),
        incremental_update=True,
        target_uri=root_uri,
        recursive=False,
        changes={"added": [changed]},
        generation_trigger="content_write",
        aggregate_directory=False,
    )

    with pytest.raises(LockAcquisitionError, match="source write still locked"):
        await executor.run(root_uri)


@pytest.mark.asyncio
async def test_semantic_executor_shares_node_scheduler_across_roots(monkeypatch):
    root_a = "viking://resources/root-a"
    root_b = "viking://resources/root-b"
    tree = {
        root_a: [{"name": f"a-{idx}.txt", "isDir": False} for idx in range(20)],
        root_b: [{"name": f"b-{idx}.txt", "isDir": False} for idx in range(20)],
    }
    fake_fs = _FakeVikingFS(tree)
    monkeypatch.setattr(
        "openviking.storage.queuefs.semantic_executor.get_viking_fs", lambda: fake_fs
    )
    _patch_semantic_config(monkeypatch)

    processor = _TrackingProcessor()
    ctx = RequestContext(user=UserIdentifier("acc1", "user1"), role=Role.USER)
    telemetry_a = OperationTelemetry("semantic-a")
    telemetry_b = OperationTelemetry("semantic-b")
    with (
        bind_task_context("task-a", "acc1", "user1"),
        bind_telemetry(telemetry_a),
    ):
        executor_a = SemanticTreeExecutor(
            processor=processor,
            context_type="resource",
            max_concurrent_llm=1,
            ctx=ctx,
        )
    with (
        bind_task_context("task-b", "acc1", "user1"),
        bind_telemetry(telemetry_b),
    ):
        executor_b = SemanticTreeExecutor(
            processor=processor,
            context_type="resource",
            max_concurrent_llm=1,
            ctx=ctx,
        )

    await asyncio.gather(executor_a.run(root_a), executor_b.run(root_b))

    assert processor.max_active_summaries == 1
    assert executor_a.get_stats().done_nodes == 21
    assert executor_b.get_stats().done_nodes == 21
    assert {processor.vectorized_contexts[f"{root_a}/a-{idx}.txt"] for idx in range(20)} == {
        ("task-a", telemetry_a.telemetry_id)
    }
    assert {processor.vectorized_contexts[f"{root_b}/b-{idx}.txt"] for idx in range(20)} == {
        ("task-b", telemetry_b.telemetry_id)
    }


@pytest.mark.asyncio
async def test_task_work_rejection_does_not_stop_shared_semantic_worker():
    embedding_queue = NamedQueue(
        None,
        "/queue",
        "Embedding",
        middlewares=[TaskWorkQueueMiddleware()],
    )
    embedding_queue._initialized = True
    unrelated_ran = asyncio.Event()

    async def rejected_work() -> None:
        await embedding_queue.enqueue(
            {
                "task_id": "task-a",
                "account_id": "account-a",
                "user_id": "user-a",
            }
        )

    async def unrelated_work() -> None:
        unrelated_ran.set()

    rejected = _ScheduledExecutor(rejected_work)
    unrelated = _ScheduledExecutor(unrelated_work)
    scheduler = SemanticTreeScheduler(max_workers=1)
    scheduler.submit(rejected, SemanticTreeWork(kind="vectorize", dir_uri="a"))
    scheduler.submit(unrelated, SemanticTreeWork(kind="vectorize", dir_uri="b"))

    await asyncio.wait_for(unrelated_ran.wait(), timeout=0.5)
    await asyncio.wait_for(scheduler._queue.join(), timeout=0.5)
    await asyncio.sleep(scheduler._idle_timeout * 2)

    assert isinstance(rejected.failure, TaskWorkRejected)
    assert unrelated.failure is None
    assert scheduler._queue.empty()
    assert all(worker.done() for worker in scheduler._workers)


@pytest.mark.asyncio
async def test_semantic_executor_skip_vectorization_does_not_schedule_tasks(monkeypatch):
    root_uri = "viking://resources/root"
    tree = {
        root_uri: [
            {"name": "a.txt", "isDir": False},
            {"name": "child", "isDir": True},
        ],
        f"{root_uri}/child": [
            {"name": "b.txt", "isDir": False},
        ],
    }
    fake_fs = _FakeVikingFS(tree)
    monkeypatch.setattr(
        "openviking.storage.queuefs.semantic_executor.get_viking_fs", lambda: fake_fs
    )
    _patch_semantic_config(monkeypatch)

    processor = _FakeProcessor()
    ctx = RequestContext(user=UserIdentifier("acc1", "user1"), role=Role.USER)
    executor = SemanticTreeExecutor(
        processor=processor,
        context_type="resource",
        max_concurrent_llm=2,
        ctx=ctx,
        skip_vectorization=True,
    )
    await executor.run(root_uri)
    await asyncio.sleep(0)

    assert [uri for uri, _ in fake_fs.writes] == [
        f"{root_uri}/child/.overview.md",
        f"{root_uri}/child/.abstract.md",
        f"{root_uri}/.overview.md",
        f"{root_uri}/.abstract.md",
    ]
    assert [parse_abstract_overview(raw).body.strip() for _, raw in fake_fs.writes] == [
        "overview",
        "abstract",
        "overview",
        "abstract",
    ]
    assert all(
        parse_abstract_overview(raw).metadata["generated_by"]["component"] == "SemanticProcessor"
        for _, raw in fake_fs.writes
    )
    assert processor.vectorized_dirs == []
    assert processor.vectorized_files == []


@pytest.mark.asyncio
async def test_memory_reindex_tree_gets_a_turn_during_resource_backlog(monkeypatch):
    bulk_root = "viking://resources/bulk"
    memory_root = "viking://user/user1/memories/preferences"
    tree = {
        bulk_root: [{"name": f"bulk-{idx}.txt", "isDir": False} for idx in range(8)],
        memory_root: [{"name": "memory.txt", "isDir": False}],
    }
    fake_fs = _FakeVikingFS(tree)
    monkeypatch.setattr(
        "openviking.storage.queuefs.semantic_executor.get_viking_fs", lambda: fake_fs
    )
    _patch_semantic_config(monkeypatch)
    started, release, memory_submitted = asyncio.Event(), asyncio.Event(), asyncio.Event()
    order = []

    class BlockingProcessor(_FakeProcessor):
        def __init__(self):
            super().__init__()
            self.active = 0
            self.max_active = 0

        async def _generate_single_file_summary(self, file_path, llm_sem=None, ctx=None):
            self.active += 1
            self.max_active = max(self.max_active, self.active)
            try:
                order.append(file_path)
                bulk_started = sum(path.startswith(bulk_root) for path in order)
                if file_path.startswith(bulk_root) and bulk_started <= 2:
                    if bulk_started == 2:
                        started.set()
                    await release.wait()
                return await super()._generate_single_file_summary(
                    file_path, llm_sem=llm_sem, ctx=ctx
                )
            finally:
                self.active -= 1

    scheduler = SemanticTreeScheduler(max_workers=2)
    monkeypatch.setattr(
        "openviking.storage.queuefs.semantic_executor.get_semantic_tree_scheduler",
        lambda _max_workers: scheduler,
    )
    processor: Any = BlockingProcessor()
    ctx = RequestContext(user=UserIdentifier("acc1", "user1"), role=Role(Role.USER))
    bulk = SemanticTreeExecutor(processor, "resource", max_concurrent_llm=2, ctx=ctx)
    memory = SemanticTreeExecutor(processor, "memory", max_concurrent_llm=2, ctx=ctx)
    original_submit = scheduler.submit

    def submit(executor, work):
        original_submit(executor, work)
        if executor is memory:
            memory_submitted.set()

    monkeypatch.setattr(scheduler, "submit", submit)
    tasks = []
    try:
        tasks.append(asyncio.create_task(bulk.run(bulk_root)))
        await asyncio.wait_for(started.wait(), timeout=2)
        tasks.append(asyncio.create_task(memory.run(memory_root)))
        await asyncio.wait_for(memory_submitted.wait(), timeout=2)
        release.set()
        await asyncio.wait_for(asyncio.gather(*tasks), timeout=5)
        await asyncio.wait_for(scheduler._queue.join(), timeout=1)
    finally:
        release.set()
        for task in tasks:
            if not task.done():
                task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)

    bulk_order = [path for path in order if path.startswith(bulk_root)]
    assert bulk_order == [f"{bulk_root}/bulk-{idx}.txt" for idx in range(8)]
    assert order.index(f"{memory_root}/memory.txt") < len(bulk_order)
    assert processor.max_active == 2
    assert bulk.get_stats().done_nodes == 9
    assert memory.get_stats().done_nodes == 2


@pytest.mark.asyncio
@pytest.mark.parametrize("unknown_boundary", [False, True])
async def test_semantic_scheduler_preserves_scope_fifo_and_unknown_boundaries(unknown_boundary):
    scheduler = SemanticTreeScheduler(max_workers=1)
    started, release = asyncio.Event(), asyncio.Event()
    order = []

    class RecordingExecutor:
        def __init__(self, root):
            self._root_uri = root
            self.closed = False
            self.failure = None

        def _start_scheduled_work(self):
            pass

        def _finish_scheduled_work(self):
            pass

        async def _run_work(self, work):
            order.append(work.dir_uri)
            if work.dir_uri == "first":
                started.set()
                await release.wait()

        def fail(self, error):
            self.failure = error

    bulk = RecordingExecutor("viking://resources/shared")
    other_bulk = RecordingExecutor("viking://resources/shared")
    memory = RecordingExecutor("viking://user/alice/memories/preferences")
    unknown = RecordingExecutor("viking://user/alice")

    def submit(executor, name):
        scheduler.submit(executor, SemanticTreeWork(kind="file", dir_uri=name))

    try:
        submit(bulk, "first")
        await asyncio.wait_for(started.wait(), timeout=1)
        submit(bulk, "old-1")
        submit(bulk, "old-2")
        if unknown_boundary:
            submit(unknown, "boundary")
        submit(other_bulk, "later-same-scope")
        submit(memory, "memory-1")
        submit(memory, "memory-2")
        release.set()
        await asyncio.wait_for(scheduler._queue.join(), timeout=1)
        await asyncio.sleep(scheduler._idle_timeout * 2)
    finally:
        release.set()
        for worker in tuple(scheduler._workers):
            worker.cancel()
        await asyncio.gather(*scheduler._workers, return_exceptions=True)

    assert order.index("old-1") < order.index("old-2") < order.index("later-same-scope")
    assert order.index("memory-1") < order.index("memory-2")
    if unknown_boundary:
        assert order.index("old-2") < order.index("boundary") < order.index("memory-1")
    else:
        assert order.index("memory-1") < order.index("old-2") < order.index("memory-2")
    assert scheduler._queue.empty()
    assert all(executor.failure is None for executor in (bulk, other_bulk, memory, unknown))


@pytest.mark.asyncio
async def test_cancelled_waiting_memory_tree_does_not_block_resource_work(monkeypatch):
    memory_root = "viking://user/user1/memories/preferences"
    fake_fs = _FakeVikingFS({memory_root: [{"name": "memory.txt", "isDir": False}]})
    monkeypatch.setattr(
        "openviking.storage.queuefs.semantic_executor.get_viking_fs", lambda: fake_fs
    )
    _patch_semantic_config(monkeypatch)
    scheduler = SemanticTreeScheduler(max_workers=1)
    monkeypatch.setattr(
        "openviking.storage.queuefs.semantic_executor.get_semantic_tree_scheduler",
        lambda _max_workers: scheduler,
    )
    started, release, memory_submitted, other_ran = (asyncio.Event() for _ in range(4))

    async def hold_resource():
        started.set()
        await release.wait()

    async def run_other():
        other_ran.set()

    bulk: Any = _ScheduledExecutor(hold_resource)
    bulk._root_uri = "viking://resources/bulk"
    other: Any = _ScheduledExecutor(run_other)
    other._root_uri = "viking://resources/other"
    processor: Any = _FakeProcessor()
    ctx = RequestContext(user=UserIdentifier("acc1", "user1"), role=Role(Role.USER))
    memory = SemanticTreeExecutor(processor, "memory", max_concurrent_llm=1, ctx=ctx)
    original_submit = scheduler.submit

    def submit(executor, work):
        original_submit(executor, work)
        if executor is memory:
            memory_submitted.set()

    monkeypatch.setattr(scheduler, "submit", submit)
    memory_task = None
    try:
        scheduler.submit(bulk, SemanticTreeWork(kind="file", dir_uri="first"))
        await asyncio.wait_for(started.wait(), timeout=1)
        memory_task = asyncio.create_task(memory.run(memory_root))
        await asyncio.wait_for(memory_submitted.wait(), timeout=1)
        scheduler.submit(other, SemanticTreeWork(kind="file", dir_uri="other"))
        memory_task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await memory_task
        release.set()
        await asyncio.wait_for(other_ran.wait(), timeout=1)
        await asyncio.wait_for(scheduler._queue.join(), timeout=1)
    finally:
        release.set()
        if memory_task is not None and not memory_task.done():
            memory_task.cancel()
            await asyncio.gather(memory_task, return_exceptions=True)
        for worker in tuple(scheduler._workers):
            worker.cancel()
        await asyncio.gather(*scheduler._workers, return_exceptions=True)

    assert not processor.summarized_files
    assert scheduler._queue.empty()


@pytest.fixture
def aimd_queue(monkeypatch):
    monkeypatch.setattr(model_aimd, "MODEL_RATE_LIMIT_COOLDOWN_SECONDS", 0)
    monkeypatch.setattr(model_aimd, "MODEL_RATE_LIMIT_PROBE_SECONDS", 0)
    queue = model_aimd.OfflineModelQueue(8)
    queue.window._limited(0, 0)
    yield queue
    queue.close()


async def _full_batch(queue):
    await asyncio.wait_for(
        asyncio.gather(*(queue.call(asyncio.sleep, 0) for _ in range(queue.window.limit))),
        timeout=2,
    )


async def test_growth_requires_saturation_in_each_cycle(aimd_queue):
    for expected in (4, 5):
        for _ in range(20):
            await aimd_queue.call(asyncio.sleep, 0)
        assert aimd_queue.window.limit == expected
        await _full_batch(aimd_queue)
        assert aimd_queue.window.limit == expected + 1

    aimd_queue.window._successes = 1
    aimd_queue.window._reached_limit = True
    aimd_queue.configure(2)
    aimd_queue.configure(8)
    assert aimd_queue.window.limit == 2
    assert aimd_queue.window._successes == 0
    assert not aimd_queue.window._reached_limit
    for _ in range(10):
        await aimd_queue.call(asyncio.sleep, 0)
    assert aimd_queue.window.limit == 2

    aimd_queue.window._successes = 1
    aimd_queue.window._reached_limit = True
    aimd_queue.window._limited(aimd_queue.window._epoch, 0)
    assert aimd_queue.window.limit == 1
    assert aimd_queue.window._successes == 0
    assert not aimd_queue.window._reached_limit
    await aimd_queue.call(asyncio.sleep, 0)
    assert aimd_queue.window.limit == 2


async def test_reserved_and_cancelled_calls_do_not_mark_saturation(aimd_queue):
    aimd_queue.window._active += 1
    try:
        for _ in range(10):
            await aimd_queue.call(asyncio.sleep, 0)
        assert aimd_queue.window.limit == 4
    finally:
        aimd_queue.window._active -= 1
    entered = asyncio.Event()

    async def invoke():
        entered.set()
        await asyncio.Future()

    task = asyncio.create_task(aimd_queue.call(invoke))
    try:
        await asyncio.wait_for(entered.wait(), timeout=2)
    finally:
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
    assert aimd_queue.active == aimd_queue._inflight == 0
    assert not aimd_queue._jobs
    await _full_batch(aimd_queue)
    assert aimd_queue.window.limit == 5


if __name__ == "__main__":
    pytest.main([__file__])
