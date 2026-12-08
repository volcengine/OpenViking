# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

import json
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from openviking.models.model_error import ModelError, ModelErrorKind
from openviking.service.task_store import PersistentTaskStore
from openviking.service.task_tracker import TaskTracker
from openviking.service.task_work_index import bind_task_context
from openviking.storage.abstract_overview import render_abstract_overview
from openviking.storage.context_update_plan import (
    IndexSlot,
    SemanticPlan,
    SemanticTreeEntry,
    SemanticTreeSnapshot,
)
from openviking.storage.queuefs import model_requeue
from openviking.storage.queuefs.embedding_msg import EmbeddingMsg
from openviking.storage.queuefs.process_result import ProcessOutcome
from openviking.storage.queuefs.semantic_msg import SemanticMsg
from openviking.storage.queuefs.semantic_ops.directory_generation import DirectoryGeneration
from openviking.storage.queuefs.semantic_progress import SemanticProgress, verify_plan_inputs
from openviking.utils.content_hash import content_md5
from openviking.utils.model_aimd import ModelAimd
from tests.storage.test_semantic_executor_incremental import _FakeVikingFS
from tests.test_task_tracker import _FakeAgfs


@pytest.fixture
def bind_semantic_fs(monkeypatch):
    def bind(fs):
        for module in ("semantic_processor", "semantic_executor", "semantic_lock"):
            monkeypatch.setattr(f"openviking.storage.queuefs.{module}.get_viking_fs", lambda: fs)
        monkeypatch.setattr(
            "openviking.storage.queuefs.semantic_executor.get_openviking_config",
            lambda: SimpleNamespace(semantic=SimpleNamespace(overview_sample_limit=32)),
        )

    return bind


@pytest.fixture
async def file_task(monkeypatch):
    owner = {"account_id": "acc", "user_id": "alice"}
    agfs = _FakeAgfs()
    tracker = TaskTracker(PersistentTaskStore(agfs))
    monkeypatch.setattr("openviking.service.task_tracker._instance", tracker)
    task = await tracker.create("add_resource", **owner)
    await tracker.start(task.task_id, **owner)
    await tracker.register_work(task.task_id, "semantic", "Semantic", **owner)
    return agfs, tracker, task, owner


async def test_replay_accumulates_successes_and_collapses_completed_directory():
    calls = []

    async def summarize(prompt):
        calls.append(prompt)
        return prompt.upper()

    root = "viking://resources/target"
    progress = SemanticProgress(root, "plan", {})
    a = f"{root}/dir/a"
    b = f"{root}/dir/b"
    assert await progress.model_call(a, "text", ["a"], summarize, "a") == "A"
    progress.complete(a, "A")
    progress = SemanticProgress(root, "plan", progress.snapshot(1))
    assert progress.completed(a) == "A"
    assert await progress.model_call(b, "text", ["batch 1"], summarize, "batch 1") == "BATCH 1"

    progress = SemanticProgress(root, "plan", progress.snapshot(2))
    assert progress.completed(a) == "A"
    assert await progress.model_call(b, "text", ["batch 1"], summarize, "batch 1") == "BATCH 1"
    progress.complete(b, "B")
    progress.complete(f"{root}/dir", "DIR", directory=True)
    snapshot = progress.snapshot(3)
    assert snapshot["completed"] == [{"path": "dir", "abstract": "DIR", "directory": True}]
    assert snapshot["partial"] == []
    assert calls == ["a", "batch 1"]


async def test_requeue_retries_only_failed_io_and_requires_a_receipt(monkeypatch):
    calls = []

    async def delay(_):
        pass

    async def enqueue():
        calls.append("enqueue")
        if len(calls) == 1:
            return False
        return "receipt"

    monkeypatch.setattr(model_requeue, "sleep", delay)
    assert await model_requeue.retry_queue_io(enqueue) == "receipt"
    assert calls == ["enqueue", "enqueue"]


async def test_two_429s_resume_same_plan_after_confirmed_queue_replacement(
    tmp_path, monkeypatch, bind_semantic_fs
):
    from collections import Counter

    from openviking.service.task_tracker import set_task_tracker
    from openviking.storage.queuefs import queue_manager
    from openviking.storage.queuefs.process_result import ProcessResult
    from openviking.utils.agfs_utils import RagfsBindingConfig, create_agfs_client
    from openviking_cli.utils.config.agfs_config import AGFSConfig

    root = "viking://resources/target"
    paths = ["a/one.md", "b/two.md"]
    fs = _FakeVikingFS(
        {
            root: [{"name": name, "isDir": True} for name in ("a", "b")],
            f"{root}/a": [{"name": "one.md", "isDir": False}],
            f"{root}/b": [{"name": "two.md", "isDir": False}],
        },
        {f"{root}/{path}": path for path in paths},
    )
    fs.exists = AsyncMock(return_value=True)
    fs.pathlock_acquire_tree = AsyncMock(return_value={"id": "replay-lock"})
    fs.pathlock_to_handoff = AsyncMock(return_value={"id": "replay-lock"})
    fs.pathlock_handoff = AsyncMock()
    fs.pathlock_adopt = AsyncMock(return_value={"id": "replay-lock"})
    bind_semantic_fs(fs)
    monkeypatch.setattr("openviking.utils.model_retry.rate_limit_retry_delay", lambda _: 0)
    monkeypatch.setattr("openviking.storage.queuefs.model_requeue.sleep", AsyncMock())
    agfs = create_agfs_client(
        RagfsBindingConfig(agfs=AGFSConfig(path=str(tmp_path), backend="memory"))
    )
    tracker = TaskTracker(PersistentTaskStore(agfs))
    monkeypatch.setattr("openviking.service.task_tracker._instance", None)
    set_task_tracker(tracker)
    manager = queue_manager.init_queue_manager(
        agfs, max_concurrent_semantic=1, max_concurrent_embedding=1
    )
    monkeypatch.setattr(queue_manager, "_instance", manager)
    calls = Counter()

    async def completion(prompt):
        calls[prompt] += 1
        if prompt in {f"{root}/b/two.md", f"{root}/b"} and calls[prompt] == 1:
            raise ModelError(ModelErrorKind.RATE_LIMIT_ERROR, "429")
        return prompt.rsplit("/", 1)[-1]

    provider = SimpleNamespace(
        get_vlm=AsyncMock(return_value=SimpleNamespace(get_completion_async=completion)),
        effective_vlm_config=AsyncMock(return_value=SimpleNamespace(max_retries=3)),
    )
    manager.set_vlm_resolver(provider)
    manager.setup_standard_queues(object(), start=False)
    processor = manager.semantic_processor
    semantic_queue = manager.get_queue(manager.SEMANTIC)
    embedding_queue = manager.get_queue(manager.EMBEDDING)
    embedding_queue._dequeue_handler.on_dequeue = AsyncMock(return_value=ProcessResult.success())

    async def summarize(file_path, **kwargs):
        model = await processor._get_vlm_config(kwargs["ctx"])
        return {
            "name": file_path.rsplit("/", 1)[-1],
            "summary": await model.get_completion_async(file_path),
        }

    async def directory(uri, _files, _dirs, *, ctx, total_entries):
        model = await processor._get_vlm_config(ctx)
        summary = await model.get_completion_async(uri)
        return DirectoryGeneration(abstract=summary, overview=f"overview {summary}")

    async def vectorize_file(*, file_path, summary_dict, ctx, write_embedding, **_):
        return await write_embedding(
            EmbeddingMsg(
                message=summary_dict["summary"],
                context_data={"uri": file_path, "level": 2, "account_id": ctx.account_id},
                action="upsert",
            )
        )

    monkeypatch.setattr(processor, "_generate_single_file_summary", summarize)
    monkeypatch.setattr(processor, "_generate_directory_semantics", directory)
    monkeypatch.setattr(processor, "_vectorize_single_file", vectorize_file)
    owner = {"account_id": "acc", "user_id": "alice"}
    task = await tracker.create("add_resource", **owner)
    plan = SemanticPlan(
        root,
        "resource",
        SemanticTreeSnapshot(
            (
                *(
                    SemanticTreeEntry(path, "directory", "added", "aggregate")
                    for path in ("", "a", "b")
                ),
                *(
                    SemanticTreeEntry(
                        path,
                        "file",
                        "added",
                        "generate",
                        md5=content_md5(path.encode()),
                        index_slots=(IndexSlot(2, path, action="upsert"),),
                    )
                    for path in paths
                ),
            )
        ),
    )
    msg = SemanticMsg(
        uri=root, context_type="resource", plan=plan, propagate_to_parent=False, **owner
    )
    with bind_task_context(task.task_id, **owner):
        first = await semantic_queue.enqueue(msg)

    original_patch = tracker.patch_task
    patch_writes = []

    async def patch(task_id, update, **kwargs):
        if not patch_writes:
            patch_writes.append("failed")
            raise OSError("temporary Task write failure")
        result = await original_patch(task_id, update, **kwargs)
        patch_writes.append("saved")
        return result

    monkeypatch.setattr(tracker, "patch_task", patch)
    queue_write = semantic_queue._async_agfs.write
    lost = set()

    async def write(path, data, **kwargs):
        if path.endswith("/enqueue_ext") and "enqueue" not in lost:
            assert patch_writes == ["failed", "saved"]
            await queue_write(path, data, **kwargs)
            lost.add("enqueue")
            raise OSError("replacement committed but receipt was lost")
        if path.endswith("/ack") and "ack" not in lost:
            lost.add("ack")
            raise OSError("temporary ACK failure")
        return await queue_write(path, data, **kwargs)

    monkeypatch.setattr(semantic_queue._async_agfs, "write", write)

    async def process_next(queue, outcome):
        delivery = await queue.dequeue_raw()
        assert delivery is not None
        result = await queue.process_dequeued(delivery)
        assert result.outcome is outcome, result
        await queue.settle_dequeued(delivery, result)
        return delivery

    delivered = await process_next(semantic_queue, ProcessOutcome.REQUEUED)
    assert delivered["id"] == first
    assert lost == {"enqueue", "ack"}
    assert await semantic_queue.size() == 1
    # Producer settlement while a replacement is pending must preserve Task.auth.
    await tracker.complete(task.task_id, {}, **owner)
    snapshot = (await tracker.get_task_auth(task.task_id, **owner))["semantic_progress"][msg.id]
    assert snapshot["requeue_count"] == 1
    assert [node["path"] for node in snapshot["completed"]] == ["a/one.md"]
    await process_next(embedding_queue, ProcessOutcome.SUCCESS)
    # Embedding settlement leaves the saved checkpoint unchanged until the next
    # Semantic boundary. File recovery must tolerate this ACKed historical Work.
    tracker = TaskTracker(PersistentTaskStore(agfs))
    set_task_tracker(tracker)
    original_patch = tracker.patch_task
    monkeypatch.setattr(tracker, "patch_task", patch)
    await manager.prepare_task_tracking(tracker)
    snapshot = (await tracker.get_task_auth(task.task_id, **owner))["semantic_progress"][msg.id]
    assert len(snapshot["pending_embedding_work_ids"]) == 1

    await process_next(semantic_queue, ProcessOutcome.REQUEUED)
    snapshot = (await tracker.get_task_auth(task.task_id, **owner))["semantic_progress"][msg.id]
    assert snapshot["requeue_count"] == 2
    assert [node["path"] for node in snapshot["completed"]] == ["a", "b/two.md"]
    import asyncio

    delivery = await semantic_queue.dequeue_raw()
    assert delivery is not None
    finishing = asyncio.create_task(semantic_queue.process_dequeued(delivery))

    async def await_cleanup():
        while True:
            snapshot = (await tracker.get_task_auth(task.task_id, **owner))["semantic_progress"][
                msg.id
            ]
            if snapshot["done"]:
                return snapshot
            await asyncio.sleep(0)

    snapshot = await asyncio.wait_for(await_cleanup(), timeout=2)
    assert fs.pathlock_handoff.await_count == fs.pathlock_adopt.await_count == 1
    assert snapshot["done"]
    assert snapshot["completed"] == snapshot["partial"] == []
    assert calls == {
        f"{root}/a/one.md": 1,
        f"{root}/b/two.md": 2,
        f"{root}/a": 1,
        f"{root}/b": 2,
        root: 1,
    }
    assert patch_writes == ["failed", "saved", "saved", "saved"]
    await process_next(embedding_queue, ProcessOutcome.SUCCESS)
    result = await asyncio.wait_for(finishing, timeout=2)
    assert result.outcome is ProcessOutcome.SUCCESS
    await semantic_queue.settle_dequeued(delivery, result)
    assert await semantic_queue.size() == await embedding_queue.size() == 0
    assert await tracker.get_task_auth(task.task_id, **owner) == {}


async def test_embedding_rate_limit_requeues_whole_work_until_budget_is_exhausted(monkeypatch):
    from openviking.storage.collection_schemas import TextEmbeddingHandler

    window = ModelAimd(4)
    queued = []
    provider = SimpleNamespace(bind=lambda _: object(), max_retries=AsyncMock(return_value=1))
    embed = AsyncMock(side_effect=ModelError(ModelErrorKind.RATE_LIMIT_ERROR, "429"))
    monkeypatch.setattr("openviking.storage.collection_schemas.embed_compat", embed)
    monkeypatch.setattr("openviking.utils.model_retry.rate_limit_retry_delay", lambda _: 0)

    def payload(msg):
        return json.dumps({**msg.to_dict(), "_model_retry_serial": msg.id})

    async def enqueue(msg, *, delivery_id, retry_of=None):
        queued.append((payload(msg), delivery_id))
        return str(delivery_id)

    async def has_delivery(delivery_id):
        return any(str(receipt) == delivery_id for _, receipt in queued)

    handler = TextEmbeddingHandler(
        SimpleNamespace(
            is_closing=False,
            has_queue_manager=True,
            embedding_queue=SimpleNamespace(
                name="Embedding", enqueue=enqueue, has_delivery=has_delivery
            ),
        ),
        provider,
        model_window=window,
    )
    msg = EmbeddingMsg(
        "text", {"account_id": "acc", "uri": "viking://resources/x.md"}, _task_work_id="same-work"
    )
    first = await handler.on_dequeue({"data": payload(msg)})
    assert first.outcome is ProcessOutcome.REQUEUED
    assert window.limit == 2
    assert len(queued) == 1
    retry = EmbeddingMsg.from_json(queued[0][0])
    assert (retry.id, retry._task_work_id, retry.failure_requeue_count) == (msg.id, "same-work", 1)

    recovered = await handler.on_dequeue({"data": payload(msg)})
    assert recovered.outcome is ProcessOutcome.REQUEUED
    assert recovered.replacement_exists
    assert embed.await_count == 1

    final = await handler.on_dequeue({"data": queued[0][0]})
    assert final.outcome is ProcessOutcome.FAILED
    assert window.limit == 1
    assert len(queued) == 1
    assert embed.await_count == 2


async def test_recomputed_vector_content_gets_distinct_work_in_the_same_serial_queue():
    root = "viking://resources/target"
    queue = SimpleNamespace(name="Embedding", enqueue=AsyncMock(return_value="receipt"))

    async def enqueue(summary):
        progress = SemanticProgress(root, "unchanged-plan", {}, message_id="unchanged-message")
        message = EmbeddingMsg(
            summary, {"uri": root, "level": 0, "account_id": "acc"}, action="upsert"
        )
        with bind_task_context("task", "acc", "alice"):
            assert await progress.enqueue_embedding(queue, message)
        return message

    first = await enqueue("A")
    unchanged = await enqueue("A")
    changed = await enqueue("B")
    assert first._model_retry_serial_key == unchanged._model_retry_serial_key
    assert first._model_retry_serial_key == changed._model_retry_serial_key
    assert first._task_work_id == unchanged._task_work_id
    assert first._task_work_id != changed._task_work_id


def _replay_inputs(manual_metadata=None, *, child_action="reuse"):
    from openviking.server.identity import RequestContext, Role
    from openviking_cli.session.user_id import UserIdentifier

    root, source = "viking://resources/demo", b"original"
    ctx = RequestContext(UserIdentifier("acc", "alice"), Role.USER)
    plan = SemanticPlan(
        root,
        "resource",
        SemanticTreeSnapshot(
            (
                SemanticTreeEntry("", "directory", "modified", "aggregate"),
                SemanticTreeEntry("a.md", "file", "modified", "generate", md5=content_md5(source)),
                SemanticTreeEntry(
                    "unchanged",
                    "directory",
                    "unchanged",
                    child_action,
                    index_slots=(
                        IndexSlot(0, "reused-l0", existing_fields={"abstract": "reused abstract"}),
                    ),
                ),
            )
        ),
        vectorize=False,
    )
    fs = _FakeVikingFS(
        {
            root: [{"name": "a.md", "isDir": False}, {"name": "unchanged", "isDir": True}],
            f"{root}/unchanged": [],
        },
        {
            f"{root}/a.md": source,
            f"{root}/.abstract.md": render_abstract_overview(
                0, root, "existing abstract", manual_metadata
            ),
            f"{root}/.overview.md": "generated before",
            f"{root}/unchanged/.abstract.md": "reused abstract",
            f"{root}/unchanged/.overview.md": "reused overview",
        },
    )
    return root, ctx, plan, fs


async def test_reacquired_replay_accepts_its_generated_sidecars(
    monkeypatch, file_task, bind_semantic_fs
):
    from openviking.service.task_domain import TaskPatch
    from openviking.storage.queuefs.semantic_lock import SemanticLockScope
    from openviking.storage.queuefs.semantic_processor import SemanticProcessor
    from openviking.storage.queuefs.semantic_progress import _digest

    root, ctx, plan, fs = _replay_inputs(child_action="aggregate")
    fs.exists = AsyncMock(return_value=True)
    fs.read_file = AsyncMock(wraps=fs.read_file)
    _, tracker, task, owner = file_task
    msg = SemanticMsg(
        uri=root,
        context_type="resource",
        plan=plan,
        failure_requeue_count=1,
        task_id=task.task_id,
        _task_work_id="semantic",
        propagate_to_parent=False,
        **owner,
    )
    progress = SemanticProgress(root, _digest(plan.to_dict()), {})
    progress.complete(f"{root}/a.md", "saved file summary")
    progress.complete(f"{root}/unchanged", "reused abstract", directory=True)
    await progress.checkpoint_inputs(plan, fs, ctx)
    checkpoint_reads = [call.args[0] for call in fs.read_file.await_args_list]
    await tracker.patch_task(
        task.task_id,
        TaskPatch(
            auth={"semantic_progress": {msg.id: progress.snapshot(1)}},
        ),
        **owner,
    )
    # The resumed attempt wrote its outputs, then crashed before its next flush.
    await fs.write_file(f"{root}/.abstract.md", "generated after checkpoint")
    await fs.write_file(f"{root}/.overview.md", "generated after checkpoint")
    processor = SemanticProcessor(model_window=ModelAimd(1), vlm_resolver=SimpleNamespace())
    processor._generate_single_file_summary = AsyncMock()
    processor._generate_directory_semantics = AsyncMock(
        return_value=DirectoryGeneration(abstract="regenerated", overview="regenerated overview"),
    )
    queue = SimpleNamespace(name="Semantic", has_delivery=AsyncMock(return_value=False))
    manager = SimpleNamespace(
        SEMANTIC="Semantic", EMBEDDING="Embedding", get_queue=lambda *a: queue
    )
    monkeypatch.setattr("openviking.storage.queuefs.get_queue_manager", lambda: manager)
    bind_semantic_fs(fs)
    monkeypatch.setattr(
        SemanticLockScope,
        "resolve",
        AsyncMock(
            return_value=SemanticLockScope({"id": "reacquired"}, _owned=False, reacquired=True),
        ),
    )
    from openviking.storage.queuefs.model_requeue import model_delivery_id

    legacy = progress.snapshot(2)
    legacy["version"] = 1
    await tracker.patch_task(
        task.task_id,
        TaskPatch(auth={"semantic_progress": {msg.id: legacy}}),
        **owner,
    )
    queue.has_delivery.side_effect = lambda delivery_id: (
        delivery_id == str(model_delivery_id("Semantic", msg.id, 2))
    )
    msg.failure_requeue_count = 0
    with bind_task_context(task.task_id, **owner, enqueued_work=[], work_id="semantic"):
        result = await processor.on_dequeue(
            {
                "data": json.dumps({**msg.to_dict(), "_model_retry_serial": True}),
            }
        )
    assert result.outcome is ProcessOutcome.REQUEUED
    processor._generate_directory_semantics.assert_not_awaited()

    queue.has_delivery.side_effect = None
    await tracker.patch_task(
        task.task_id,
        TaskPatch(auth={"semantic_progress": {msg.id: progress.snapshot(1)}}),
        **owner,
    )
    msg.failure_requeue_count = 1
    with bind_task_context(task.task_id, **owner, enqueued_work=[], work_id="semantic"):
        result = await processor.on_dequeue(
            {
                "data": json.dumps({**msg.to_dict(), "_model_retry_serial": True}),
            }
        )
    assert result.outcome is ProcessOutcome.SUCCESS, result
    assert checkpoint_reads == [f"{root}/.abstract.md", f"{root}/unchanged/.abstract.md"]
    processor._generate_single_file_summary.assert_not_awaited()
    processor._generate_directory_semantics.assert_awaited_once()
    assert await fs.read_file_bytes(f"{root}/a.md") == b"original"
    assert (await tracker.get_task_auth(task.task_id, **owner))["semantic_progress"][msg.id]["done"]


async def test_replay_versions_keep_real_input_guards():
    for changed in (
        "file",
        "membership",
        "reuse_abstract",
        "manual_body",
        "manual_mode",
        "completed_output",
    ):
        manual = {"maintenance": "manual"} if changed.startswith("manual") else None
        root, ctx, plan, fs = _replay_inputs(
            manual,
            child_action="aggregate" if changed == "completed_output" else "reuse",
        )
        progress = SemanticProgress(root, "plan", {})
        if changed == "completed_output":
            progress.complete(f"{root}/unchanged", "reused abstract", directory=True)
        await progress.checkpoint_inputs(plan, fs, ctx)
        if changed == "file":
            await fs.write_file(f"{root}/a.md", b"changed")
        elif changed == "membership":
            fs._tree[root].append({"name": "new.md", "isDir": False})
        elif changed in {"reuse_abstract", "completed_output"}:
            await fs.write_file(f"{root}/unchanged/.abstract.md", "changed")
        else:
            await fs.write_file(
                f"{root}/.abstract.md",
                render_abstract_overview(
                    0,
                    root,
                    "changed" if changed == "manual_body" else "existing abstract",
                    {"maintenance": "manual"} if changed == "manual_body" else None,
                ),
            )
        with pytest.raises(ValueError):
            await verify_plan_inputs(
                plan,
                fs,
                ctx,
                progress.input_version,
                completed={"unchanged": "reused abstract"} if changed == "completed_output" else {},
            )
    legacy = progress.snapshot(2)
    legacy.update(version=1, done=True, pending_embedding_work_ids=["embedding"])
    restored = SemanticProgress(root, "plan", legacy)
    assert not restored.resumed
    assert restored.has_checkpoint and restored.done and restored.requeues == 2
    assert restored._embedding_work == {"embedding"}
    assert restored.input_version is None
    assert not restored._completed and not restored._partial
    assert not SemanticProgress(root, "other-plan", legacy).has_checkpoint


async def test_manual_and_reused_sidecar_metadata_can_be_rewritten():
    for origin in (
        {"maintenance": "manual"},
        {"generated_by": {"component": "VikingFS.write_context", "trigger": "context_write"}},
    ):
        root, ctx, plan, fs = _replay_inputs(origin)
        opaque_reuse = "generated_by" in origin
        if opaque_reuse:
            # REUSE consumes the frozen IndexSlot.abstract, not the live OKF.
            await fs.write_file(f"{root}/unchanged/.abstract.md", "---\ndirectory: [broken")
        progress = SemanticProgress(root, "plan", {})
        await progress.checkpoint_inputs(plan, fs, ctx)
        metadata = {
            "generated_by": {"component": "SemanticProcessor", "trigger": "semantic_refresh"}
        }
        await fs.write_file(
            f"{root}/.abstract.md",
            render_abstract_overview(
                0,
                root,
                "existing abstract",
                {**metadata, "maintenance": "manual"},
            ),
        )
        await fs.write_file(f"{root}/.overview.md", "generated after")
        if not opaque_reuse:
            await fs.write_file(
                f"{root}/unchanged/.abstract.md",
                render_abstract_overview(
                    0,
                    f"{root}/unchanged",
                    "reused abstract",
                    metadata,
                ),
            )
        await fs.write_file(f"{root}/unchanged/.overview.md", "changed unused overview")
        await verify_plan_inputs(plan, fs, ctx, progress.input_version)
        if opaque_reuse:
            await fs.write_file(f"{root}/unchanged/.abstract.md", "---\ndirectory: [changed")
            with pytest.raises(ValueError):
                await verify_plan_inputs(plan, fs, ctx, progress.input_version)


async def test_embedding_completion_does_not_rewrite_semantic_checkpoint(file_task):
    agfs, tracker, task, owner = file_task
    children = {"e1", "e2", "e3"}
    for work_id in children:
        await tracker.register_work(task.task_id, work_id, "Embedding", **owner)
        await tracker.start_work(task.task_id, work_id, queue_name="Embedding", **owner)
    root = "viking://resources/demo"
    progress = SemanticProgress(root, "plan", {})
    progress._embedding_work = children.copy()

    async def summary():
        return "x" * 100000

    await progress.model_call(root, "text", ["batch"], summary)
    msg = SemanticMsg(
        uri=root, context_type="resource", task_id=task.task_id, failure_requeue_count=1, **owner
    )
    context = SimpleNamespace(task_id=task.task_id, **owner)
    await progress.save(msg, context)
    saved = await tracker.get_task_auth(task.task_id, **owner)
    agfs.write_calls.clear()
    for work_id in children:
        await tracker.mark_work_done(task.task_id, work_id, **owner)
    assert agfs.write_calls == []
    assert await tracker.get_task_auth(task.task_id, **owner) == saved

    msg.failure_requeue_count = 2
    await progress.save(msg, context)
    assert len(agfs.write_calls) == 1
    state = (await tracker.get_task_auth(task.task_id, **owner))["semantic_progress"][msg.id]
    assert state["pending_embedding_work_ids"] == []
    assert state["partial"]

    await progress.save(msg, context, done=True)
    assert len(agfs.write_calls) == 2
    state = (await tracker.get_task_auth(task.task_id, **owner))["semantic_progress"][msg.id]
    assert state["done"] and state["partial"] == state["completed"] == []


async def test_replay_uses_known_work_and_file_queue_recovery():
    from openviking.service.task_domain import WorkRecoveryMode, WorkState

    for mode in (WorkRecoveryMode.QUEUE_SNAPSHOT, WorkRecoveryMode.DURABLE_STORE):
        states = {"pending": WorkState.PENDING, "done": WorkState.DONE}

        async def get_states(_task, work_ids, *, work_states=states, **_owner):
            return {work_id: work_states[work_id] for work_id in work_ids if work_id in work_states}

        async def reconcile(_task, work_id, _queue, *, work_states=states, **_owner):
            work_states[work_id] = WorkState.PENDING

        async def messages():
            return [
                {
                    "id": "delivery",
                    "data": json.dumps(
                        {
                            "task_id": "task",
                            "_task_work_id": "queued",
                            "account_id": "acc",
                            "user_id": "alice",
                        }
                    ),
                }
            ]

        tracker = SimpleNamespace(
            work_recovery_mode=mode,
            get_work_states=get_states,
            reconcile_delivery=reconcile,
        )
        queue = SimpleNamespace(name="Embedding", snapshot=messages)
        context = SimpleNamespace(task_id="task", account_id="acc", user_id="alice")
        progress = SemanticProgress("viking://resources/demo", "plan", {})
        progress._embedding_work = {"pending", "done", "queued", "lost"}
        enqueued = []
        with bind_task_context("task", "acc", "alice", enqueued_work=enqueued):
            if mode is WorkRecoveryMode.DURABLE_STORE:
                with pytest.raises(ValueError, match="cannot confirm"):
                    await progress.restore_embedding_work(tracker, context, queue)
            else:
                await progress.restore_embedding_work(tracker, context, queue)
                assert progress._embedding_work == {"pending", "done", "queued"}
                assert set(enqueued) == {("Embedding", "pending"), ("Embedding", "queued")}
                assert "lost" not in states

        for failure in (WorkState.FAILED, WorkState.CANCELLED):
            progress._embedding_work = {"failed"}
            states["failed"] = failure
            with pytest.raises(ValueError, match=failure.value):
                await progress.restore_embedding_work(tracker, context, queue)


@pytest.mark.parametrize("error_type", [TypeError, AttributeError, KeyError])
async def test_queue_io_programming_errors_fail_without_retry(monkeypatch, error_type):
    error = error_type("invalid storage call")
    operation = AsyncMock(side_effect=error)
    backoff = AsyncMock(side_effect=AssertionError("programming error was retried"))
    monkeypatch.setattr(model_requeue, "sleep", backoff)
    with pytest.raises(error_type) as raised:
        await model_requeue.retry_queue_io(operation)
    assert raised.value is error
    operation.assert_awaited_once()
    backoff.assert_not_awaited()


async def test_saved_snapshot_compacts_and_releases_memory(file_task, monkeypatch):
    agfs, tracker, task, owner = file_task
    await tracker.register_work(task.task_id, "embedding", "Embedding", **owner)
    root = "viking://resources/demo"
    progress = SemanticProgress(root, "plan", {})
    progress._embedding_work = {"embedding"}
    for index in range(1000):
        progress.complete(f"{root}/done/{index}.md", "x" * 1024)
    progress.complete(f"{root}/done", "directory summary", directory=True)
    calls = 0

    async def summary():
        nonlocal calls
        calls += 1
        return "partial batch"

    assert (
        await progress.model_call(f"{root}/partial", "text", ["batch"], summary) == "partial batch"
    )
    original_patch = tracker.patch_task
    patches = 0

    async def patch_task(*args, **kwargs):
        nonlocal patches
        patches += 1
        if patches == 1:
            raise OSError("temporary checkpoint write failure")
        return await original_patch(*args, **kwargs)

    async def backoff(_):
        # An unsuccessful save must retain every result for its retry.
        assert len(progress._completed) == 1001
        assert "partial" in progress._partial

    monkeypatch.setattr(tracker, "patch_task", patch_task)
    monkeypatch.setattr(model_requeue, "sleep", backoff)
    msg = SemanticMsg(uri=root, context_type="resource", failure_requeue_count=1, **owner)
    ctx = SimpleNamespace(task_id=task.task_id, **owner)
    agfs.write_calls.clear()
    await progress.save(msg, ctx)
    assert patches == 2 and len(agfs.write_calls) == 1
    assert set(progress._completed) == {"done"}
    assert set(progress._partial) == {"partial"}
    assert progress._embedding_work == {"embedding"}
    assert (
        await progress.model_call(f"{root}/partial", "text", ["batch"], summary) == "partial batch"
    )
    assert calls == 1

    await progress.save(msg, ctx, done=True)
    assert not progress._completed and not progress._partial
    assert progress._embedding_work == {"embedding"}
    assert len(agfs.write_calls) == 2


async def test_fresh_semantic_run_releases_results_without_task_write(
    monkeypatch, file_task, bind_semantic_fs
):
    from openviking.storage.queuefs.semantic_processor import SemanticProcessor
    from openviking.storage.queuefs.semantic_work import SemanticMessageWork

    agfs, tracker, task, owner = file_task
    root, _, plan, fs = _replay_inputs()
    fs.exists = AsyncMock(return_value=True)
    bind_semantic_fs(fs)
    queue = SimpleNamespace(name="Semantic", has_delivery=AsyncMock(return_value=False))
    manager = SimpleNamespace(SEMANTIC="Semantic", get_queue=lambda *_: queue)
    monkeypatch.setattr("openviking.storage.queuefs.get_queue_manager", lambda: manager)
    progress = []
    original_init = SemanticProgress.__init__
    original_finish = SemanticMessageWork.finish_processing

    def capture(instance, *args, **kwargs):
        original_init(instance, *args, **kwargs)
        progress.append(instance)

    async def finish(work, succeeded):
        # Results must be released before any wait for dependent Embedding work.
        assert len(progress) == 1
        assert not progress[0]._completed and not progress[0]._partial
        await original_finish(work, succeeded)

    monkeypatch.setattr(SemanticProgress, "__init__", capture)
    monkeypatch.setattr(SemanticMessageWork, "finish_processing", finish)
    processor = SemanticProcessor(model_window=ModelAimd(1), vlm_resolver=SimpleNamespace())
    processor._generate_single_file_summary = AsyncMock(
        return_value={"name": "a.md", "summary": "file summary"}
    )
    processor._generate_directory_semantics = AsyncMock(
        return_value=DirectoryGeneration(abstract="directory", overview="directory overview")
    )
    msg = SemanticMsg(
        uri=root, context_type="resource", plan=plan, propagate_to_parent=False, **owner
    )
    agfs.write_calls.clear()
    with bind_task_context(task.task_id, **owner, enqueued_work=[], work_id="semantic"):
        result = await processor.on_dequeue(
            {"data": json.dumps({**msg.to_dict(), "_model_retry_serial": True})}
        )
    assert result.outcome is ProcessOutcome.SUCCESS, result
    assert not progress[0].has_checkpoint
    assert agfs.write_calls == []
