# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

import asyncio
from collections import Counter
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from openviking.config.binding import manager_over_source
from openviking.config.source import MemoryConfigSource
from openviking.config.vlm import AccountVLMProvider
from openviking.models.model_error import ModelError, ModelErrorKind
from openviking.service.task_domain import TaskPatch
from openviking.service.task_store import PersistentTaskStore
from openviking.service.task_tracker import TaskTracker, set_task_tracker
from openviking.service.task_work_index import bind_task_context
from openviking.storage.context_update_plan import (
    IndexSlot,
    SemanticPlan,
    SemanticTreeEntry,
    SemanticTreeSnapshot,
)
from openviking.storage.queuefs import queue_manager
from openviking.storage.queuefs.embedding_msg import EmbeddingMsg
from openviking.storage.queuefs.process_result import ProcessOutcome, ProcessResult
from openviking.storage.queuefs.semantic_msg import SemanticMsg
from openviking.storage.queuefs.semantic_ops.directory_generation import DirectoryGeneration
from openviking.utils.agfs_utils import RagfsBindingConfig, create_agfs_client
from openviking.utils.content_hash import content_md5
from openviking_cli.utils.config.agfs_config import AGFSConfig
from openviking_cli.utils.config.open_viking_config import OpenVikingConfig
from openviking_cli.utils.config.vlm_config import VLMConfig
from tests.storage.test_semantic_executor_incremental import _FakeVikingFS


@pytest.mark.parametrize("mode", ["normal", "legacy", "exhausted"])
async def test_partial_semantic_model_retry_keeps_results_without_task_checkpoints(
    tmp_path, monkeypatch, mode
):
    legacy = mode == "legacy"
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
    fs.pathlock_acquire_tree = AsyncMock(return_value={"id": "lock"})
    fs.pathlock_to_handoff = AsyncMock(return_value={"id": "lock"})
    fs.pathlock_handoff = AsyncMock()
    fs.pathlock_adopt = AsyncMock(return_value={"id": "lock"})
    for module in ("semantic_processor", "semantic_executor", "semantic_lock"):
        monkeypatch.setattr(f"openviking.storage.queuefs.{module}.get_viking_fs", lambda: fs)
    monkeypatch.setattr(
        "openviking.storage.queuefs.semantic_executor.get_openviking_config",
        lambda: SimpleNamespace(semantic=SimpleNamespace(overview_sample_limit=32)),
    )
    monkeypatch.setattr("openviking.utils.model_aimd.MODEL_RATE_LIMIT_COOLDOWN_SECONDS", 0)
    monkeypatch.setattr("openviking.utils.model_retry.rate_limit_retry_delay", lambda _: 0)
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
    base = OpenVikingConfig.from_dict(
        {"vlm": {"model": "test", "provider": "openai", "api_key": "test", "max_concurrent": 1}}
    )
    configs = manager_over_source(MemoryConfigSource(), base_config=base)
    await configs.initialize()
    provider = AccountVLMProvider(configs)
    manager.set_vlm_resolver(provider)
    manager.setup_standard_queues(object(), start=False)
    processor = manager.semantic_processor
    semantic = manager.get_queue(manager.SEMANTIC)
    embedding = manager.get_queue(manager.EMBEDDING)
    embedding._dequeue_handler.on_dequeue = AsyncMock(return_value=ProcessResult.success())
    calls = Counter()

    async def completion(config, prompt, **kwargs):
        calls[prompt] += 1
        if (mode == "exhausted" and prompt == f"{root}/b/two.md") or (
            prompt in {f"{root}/b/two.md", f"{root}/b:2"} and calls[prompt] == 1
        ):
            raise ModelError(ModelErrorKind.RATE_LIMIT_ERROR, "429")
        return prompt.rsplit("/", 1)[-1]

    async def summarize(file_path, **kwargs):
        model = await processor._get_vlm_config(kwargs["ctx"])
        return {
            "name": file_path.rsplit("/", 1)[-1],
            "summary": await model.get_completion_async(file_path),
        }

    async def directory(uri, _files, _dirs, *, ctx, total_entries):
        model = await processor._get_vlm_config(ctx)
        first = await model.get_completion_async(f"{uri}:1")
        second = await model.get_completion_async(f"{uri}:2")
        return DirectoryGeneration(abstract=second, overview=first)

    async def vectorize_file(*, file_path, summary_dict, ctx, write_embedding, **kwargs):
        return await write_embedding(
            EmbeddingMsg(
                summary_dict["summary"],
                {"uri": file_path, "level": 2, "account_id": ctx.account_id},
                action="upsert",
            )
        )

    monkeypatch.setattr(VLMConfig, "get_completion_async", completion)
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
    if legacy:
        import hashlib
        import json

        plan_hash = hashlib.sha256(
            json.dumps(plan.to_dict(), sort_keys=True, ensure_ascii=False).encode()
        ).hexdigest()
        old_state = TaskPatch(
            auth={
                "semantic_progress": {
                    msg.id: {
                        "version": 2,
                        "plan_hash": plan_hash,
                        "done": True,
                        "completed": [{"path": "", "abstract": "OLD", "directory": True}],
                        "pending_embedding_work_ids": [],
                    }
                }
            }
        )
    with bind_task_context(task.task_id, **owner):
        await semantic.enqueue(msg)
    await tracker.complete(task.task_id, {}, **owner)
    if legacy:
        await tracker.patch_task(task.task_id, old_state, **owner)
        read_auth = tracker.get_task_auth
        reads = 0

        async def temporarily_unavailable(*args, **kwargs):
            nonlocal reads
            reads += 1
            if reads == 1:
                raise OSError("temporary legacy Work read failure")
            return await read_auth(*args, **kwargs)

        monkeypatch.setattr(tracker, "get_task_auth", temporarily_unavailable)
        monkeypatch.setattr("openviking.storage.queuefs.model_requeue.sleep", AsyncMock())
    patches = AsyncMock(wraps=tracker.patch_task)
    monkeypatch.setattr(tracker, "patch_task", patches)
    delivery = await semantic.dequeue_raw()
    if legacy:
        import json

        payload = json.loads(delivery["data"])
        payload["_model_retry_serial"] = True
        delivery["data"] = json.dumps(payload)
    processing = asyncio.create_task(semantic.process_dequeued(delivery))
    try:

        async def drain():
            while not processing.done():
                message = await embedding.dequeue_raw()
                if message:
                    result = await embedding.process_dequeued(message)
                    await embedding.settle_dequeued(message, result)
                else:
                    await asyncio.sleep(0)

        await asyncio.wait_for(drain(), 2)
        result = await processing
        expected = ProcessOutcome.FAILED if mode == "exhausted" else ProcessOutcome.SUCCESS
        assert result.outcome is expected, result
        await semantic.settle_dequeued(delivery, result)
        assert await semantic.size() == await embedding.size() == 0
        assert calls[f"{root}/a/one.md"] == 1
        assert calls[f"{root}/b/two.md"] == (3 if mode == "exhausted" else 2)
        if mode != "exhausted":
            assert calls[f"{root}/b:1"] == 1
            assert calls[f"{root}/b:2"] == 2
        else:
            assert result.retry_settlement
        assert patches.await_count == (1 if legacy else 0)
        assert (await tracker.get(task.task_id, **owner)).status.value == (
            "failed" if mode == "exhausted" else "completed"
        )
        assert not (await tracker.get_task_auth(task.task_id, **owner)).get("semantic_progress")
    finally:
        processing.cancel()
        await asyncio.gather(processing, return_exceptions=True)
        await provider.close()
        agfs.close()
