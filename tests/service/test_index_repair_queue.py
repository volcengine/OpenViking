# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Scheduler → native QueueFS → durable Task/Work → real local vector storage."""

import asyncio
import threading
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from openviking.models.embedder.base import EmbedResult
from openviking.service.index_repair_checkpoint import artifact_digest
from openviking.service.index_repair_runtime import IndexRepairRuntime
from openviking.service.index_repair_scheduler import IndexRepairScheduler
from openviking.service.index_repair_store import RepairRequirement, RepairStatus
from openviking.service.task_store import PersistentTaskStore
from openviking.service.task_tracker import TaskStatus, TaskTracker
from openviking.storage.collection_schemas import CollectionSchemas
from openviking.storage.queuefs.queue_manager import QueueManager
from openviking.storage.queuefs.reindex_processor import ReindexProcessor
from openviking.storage.vikingdb_manager import VikingDBManager
from openviking.utils.content_hash import content_md5
from openviking_cli.utils.config.index_repair_config import IndexRepairConfig
from openviking_cli.utils.config.vectordb_config import VectorDBBackendConfig
from openviking_cli.utils.config.vlm_config import VLMConfig
from tests.service.test_index_repair_execution import CONTRACT, execution  # noqa: F401
from tests.service.test_index_repair_native import native_source  # noqa: F401


@pytest.mark.parametrize("stage", ["embedding", "semantic_file", "semantic_directory"])
@pytest.mark.parametrize(
    "scenario",
    [
        "success",
        "outage",
        "source_rebuild",
        "source_changed",
        "source_deleted",
        "contract_changed",
        "superseded",
        "producer_cancelled",
    ],
)
async def test_durable_queue_recovers_with_real_vector_backend(
    native_source,  # noqa: F811
    execution,  # noqa: F811
    monkeypatch,
    tmp_path,
    stage,
    scenario,  # noqa: F811
):
    outage = scenario == "outage"
    fs, ctx = native_source
    parent, file_uri = "viking://resources", "viking://resources/a.txt"
    uri = parent if stage == "semantic_directory" else file_uri
    contract = {**CONTRACT, "dimension": 4}
    execution.embedder.embed_async.return_value = EmbedResult(dense_vector=[0.1, 0.2, 0.3, 0.4])
    config = VectorDBBackendConfig(backend="local", path=str(tmp_path / "vector"), dimension=4)
    queues = QueueManager(fs.agfs, mount_point="/queue")
    backend = VikingDBManager(config, queue_manager=queues)
    settings = SimpleNamespace(
        vectordb=config,
        dedicated_vectordb=False,
        embedding=SimpleNamespace(text_source="content_only", max_input_tokens=8192),
    )
    resolver = SimpleNamespace(resolve=AsyncMock(return_value=settings))
    backend.set_vector_config_resolver(resolver)
    assert await backend.create_collection(
        "context", CollectionSchemas.context_collection("context", 4)
    )
    fs.vector_store = backend
    fs._vector_config_resolver = resolver
    fs.index_repair_vector_contract = AsyncMock(return_value=contract)
    tracker = TaskTracker(PersistentTaskStore(fs.agfs))
    monkeypatch.setattr("openviking.service.task_tracker._instance", tracker)
    monkeypatch.setattr("openviking.storage.viking_fs._base._instance", fs)
    monkeypatch.setattr("openviking.storage.queuefs.queue_manager._instance", queues)
    service = execution.service
    service.viking_fs, service.vikingdb_manager = fs, backend
    service._runtime_config_manager = None
    service._vlm_resolver = SimpleNamespace(
        effective_vlm_config=AsyncMock(
            return_value=VLMConfig(model="test", provider="openai", api_key="test-key")
        ),
        get_vlm=AsyncMock(
            return_value=SimpleNamespace(
                is_available=lambda: True,
                get_completion_async=AsyncMock(return_value="queue repaired summary"),
            )
        ),
    )
    service._config = SimpleNamespace(
        index_repair=IndexRepairConfig(enabled=True, semantic_repair_enabled=True)
    )
    monkeypatch.setattr("openviking.server.dependencies.get_service", lambda: service)
    monkeypatch.setattr("openviking.service.reindex_executor.get_service", lambda: service)
    await fs.write_file_bytes(file_uri, b"original", ctx=ctx)
    if stage == "semantic_directory":
        # Directory-only failure starts after child file semantics succeeded.
        await backend.upsert(
            {**execution.backend.records["existing"], "vector": [0.1, 0.2, 0.3, 0.4]},
            ctx=ctx,
        )
    lease = await fs._async_agfs.pathlock_acquire_tree(fs._uri_to_path(parent, ctx=ctx))
    try:
        snapshot = await fs.capture_index_repair_source(
            uri,
            source_md5=None if uri == parent else content_md5(b"original"),
            ctx=ctx,
            lease_ref=lease,
        )
        if stage == "semantic_file":
            snapshot["semantic_parent"] = {
                "uri": parent,
                "snapshot": await fs.capture_index_repair_source(
                    parent,
                    source_md5=None,
                    ctx=ctx,
                    lease_ref=lease,
                ),
            }
        if stage != "embedding":
            snapshot["semantic_dependencies"] = await fs.capture_index_repair_dependencies(
                parent,
                ctx=ctx,
                exclude_uri=file_uri if stage == "semantic_file" else None,
            )
    finally:
        await fs._async_agfs.pathlock_release(lease)
    snapshot.update(
        source_md5=None if uri == parent else content_md5(b"original"),
        embedding_input_md5=artifact_digest("original"),
        intent={"vectorize": True},
        vector_contract=contract,
        actor={"user_id": ctx.user.user_id, "role": str(ctx.role), "group_ids": []},
    )
    store = service.index_repair_store
    await store.finish_attempt(execution.item, status=None)
    requirement = await store.record_failure(
        RepairRequirement("tenant", "", uri, stage, "2", "queue-outage", snapshot)
    )
    if scenario == "source_rebuild":
        await fs.rm(file_uri, ctx=ctx)
        await fs.write_file_bytes(file_uri, b"original", ctx=ctx)
        if stage == "semantic_directory":
            await backend.upsert(
                {**execution.backend.records["existing"], "vector": [0.1, 0.2, 0.3, 0.4]}, ctx=ctx
            )
    elif scenario == "source_changed":
        await fs.write_file_bytes(file_uri, b"changed", ctx=ctx)
    elif scenario == "source_deleted":
        await fs.rm(file_uri, ctx=ctx)
    elif scenario == "contract_changed":
        fs.index_repair_vector_contract.return_value = {
            **contract,
            "embedding_profile": "different-space",
        }
    elif scenario == "superseded":

        async def newer_failure(*args, **kwargs):
            await store.record_failure(
                RepairRequirement("tenant", "", uri, stage, "2", "new-fault", snapshot)
            )
            return EmbedResult(dense_vector=[0.1, 0.2, 0.3, 0.4])

        execution.embedder.embed_async.side_effect = newer_failure
    elif scenario == "producer_cancelled":
        started, release = threading.Event(), threading.Event()

        async def blocked_embedding(*args, **kwargs):
            started.set()
            if not await asyncio.to_thread(release.wait, 10):
                raise RuntimeError("Test inference was not released")
            return EmbedResult(dense_vector=[0.1, 0.2, 0.3, 0.4])

        execution.embedder.embed_async.side_effect = blocked_embedding
    queue = queues.get_queue(
        queues.REINDEX, dequeue_handler=ReindexProcessor(fs), allow_create=True
    )
    scheduler = IndexRepairScheduler(
        store, service._config.index_repair, IndexRepairRuntime(store).dispatch_and_wait
    )
    queues.start()
    try:
        if outage:
            execution.embedder.embed_async.side_effect = RuntimeError("injected model outage")
            assert await asyncio.wait_for(scheduler.run_once(), timeout=30)
            failed = await store.get(requirement.repair_id, account_id="tenant")
            assert failed.status is RepairStatus.RETRY_WAIT
            assert failed.next_attempt_at >= failed.last_seen_at + 5
            assert not await scheduler.run_once()
            execution.embedder.embed_async.side_effect = None
            clock = store._now

            async def advanced_clock(session):
                return await clock(session) + 60

            monkeypatch.setattr(store, "_now", advanced_clock)
        if scenario == "producer_cancelled":
            producer = asyncio.create_task(scheduler.run_once())
            try:
                assert await asyncio.to_thread(started.wait, 10)
                producer.cancel()
                with pytest.raises(asyncio.CancelledError):
                    await producer
            finally:
                release.set()

            async def settled():
                while (
                    await store.get(requirement.repair_id, account_id="tenant") is not None
                    or await queue.snapshot()
                ):
                    await asyncio.sleep(0.05)

            await asyncio.wait_for(settled(), timeout=15)
        else:
            assert await asyncio.wait_for(scheduler.run_once(), timeout=30)
        current = await store.get(requirement.repair_id, account_id="tenant")
        tasks = await tracker.list_tasks(account_id="tenant", user_id=ctx.user.user_id)
        if scenario in {"source_changed", "source_deleted", "contract_changed", "superseded"}:
            assert current is not None
            if scenario == "superseded":
                assert current.generation == 2
                assert current.status is RepairStatus.PENDING
            else:
                assert current.status is (
                    RepairStatus.OBSOLETE
                    if scenario.startswith("source_")
                    else RepairStatus.BLOCKED
                )
                execution.embedder.embed_async.assert_not_awaited()
            records = await backend.get_incremental_inventory_under_uri(
                parent,
                ctx=ctx,
                recursive=False,
                include_direct_children=True,
            )
            assert set(records) == (
                {"existing"}
                if stage == "semantic_directory" and scenario != "source_deleted"
                else set()
            )
            assert all(task.status is TaskStatus.FAILED for task in tasks)
            assert not await queue.snapshot()
            return
        assert current is None, (
            current.reason if current else "",
            [task.error for task in tasks],
        )
        assert len(tasks) == (2 if outage else 1)
        assert sum(task.status is TaskStatus.COMPLETED for task in tasks) == 1
        assert not await queue.snapshot()
        records = await backend.get_incremental_inventory_under_uri(
            parent,
            ctx=ctx,
            recursive=False,
            include_direct_children=True,
            output_fields=["uri", "level", "account_id"],
        )
        assert len(records) == (1 if stage == "embedding" else 3)
        assert all(record["account_id"] == "tenant" for record in records.values())
        execution.embedder.embed_async.assert_awaited()
    finally:
        await asyncio.to_thread(queues.stop)
        await backend.close()
