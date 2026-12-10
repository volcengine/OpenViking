# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Fault injection through production embedding and semantic failure paths."""

from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
import pytest_asyncio

from openviking.server.identity import RequestContext, Role
from openviking.service.index_repair_recorder import (
    IndexRepairRecorder,
    bind_index_repair_attempt,
    set_index_repair_recorder,
)
from openviking.service.index_repair_store import RepairRecordingError, RepairStatus
from openviking.service.index_repair_store_sqlite import SQLiteRepairStore
from openviking.storage.collection_schemas import TextEmbeddingHandler
from openviking.storage.queuefs.embedding_msg import EmbeddingMsg
from openviking.storage.queuefs.semantic_executor import SemanticTreeExecutor
from openviking_cli.session.user_id import UserIdentifier
from openviking_cli.utils.config.vlm_config import VLMConfig


@pytest_asyncio.fixture
async def recorder(tmp_path, monkeypatch):
    store = SQLiteRepairStore(params={"path": str(tmp_path / "repair.db")}, service_name="test")
    await store.load()
    recorder = IndexRepairRecorder(store, enabled=True)
    set_index_repair_recorder(recorder)
    fs = SimpleNamespace(
        capture_index_repair_dependencies=AsyncMock(return_value={}),
        capture_index_repair_source=AsyncMock(
            return_value={"source_protocol": "content_fingerprint_v1", "source_kind": "file"}
        ),
    )
    monkeypatch.setattr("openviking.storage.viking_fs._base._instance", fs)
    monkeypatch.setattr("openviking.storage.queuefs.semantic_executor.get_viking_fs", lambda: fs)
    monkeypatch.setattr(
        "openviking.server.dependencies.get_service",
        lambda: SimpleNamespace(
            _vlm_resolver=SimpleNamespace(
                effective_vlm_config=AsyncMock(
                    return_value=VLMConfig(model="test", provider="openai", api_key="test-key")
                )
            ),
            _runtime_config_manager=None,
        ),
    )
    yield recorder
    set_index_repair_recorder(None)
    await store.close()


def embedding_message():
    return EmbeddingMsg(
        message="source body that must not be persisted in the repair snapshot",
        context_data={
            "account_id": "tenant",
            "uri": "viking://resources/a.txt",
            "level": 2,
            "md5": "original-fingerprint",
        },
    )


async def test_embedding_terminal_failure_is_durable_before_return(recorder):
    msg = embedding_message()
    result = await TextEmbeddingHandler._embedding_failed(msg, "injected model failure")
    assert result.outcome.value == "failed"
    item = (await recorder.store.list_items(account_id="tenant"))[0]
    assert item.stage == "embedding"
    assert item.status is RepairStatus.PENDING
    from openviking.service.index_repair_checkpoint import artifact_digest

    assert item.snapshot["embedding_input_md5"] == artifact_digest(msg.message)
    assert "source body" not in str(item.snapshot)
    await TextEmbeddingHandler._embedding_failed(msg, "replayed model failure")
    assert (await recorder.store.list_items())[0].generation == 1


async def test_embedding_cannot_ack_when_durable_store_fails(recorder, monkeypatch):
    monkeypatch.setattr(
        recorder.store, "record_failure", AsyncMock(side_effect=OSError("injected disk failure"))
    )
    with pytest.raises(RepairRecordingError):
        await TextEmbeddingHandler._embedding_failed(embedding_message(), "model unavailable")


async def test_unknown_source_capability_is_recorded_blocked(recorder, monkeypatch):
    monkeypatch.setattr("openviking.storage.viking_fs._base._instance", SimpleNamespace())
    await TextEmbeddingHandler._embedding_failed(embedding_message(), "model unavailable")
    item = (await recorder.store.list_items())[0]
    assert item.status is RepairStatus.BLOCKED
    assert item.reason == "source_unverifiable"


def semantic_executor():
    ctx = RequestContext(user=UserIdentifier(account_id="tenant", user_id="owner"), role=Role.USER)
    processor = SimpleNamespace(
        _vlm_resolver=SimpleNamespace(
            effective_vlm_config=AsyncMock(
                return_value=VLMConfig(model="test", provider="openai", api_key="test-key")
            )
        ),
        _runtime_config_manager=None,
        _generate_single_file_summary=AsyncMock(
            return_value={"name": "a.txt", "summary": "", "outcome": "degraded"}
        ),
        _vectorize_single_file=AsyncMock(),
    )
    executor = SemanticTreeExecutor(
        processor,
        context_type="resource",
        max_concurrent_llm=1,
        ctx=ctx,
        skip_vectorization=True,
        repair_event_id="semantic-delivery",
        source_contents={("viking://resources/a.txt", 2): b"original"},
    )
    executor._on_file_done = AsyncMock()
    return executor


async def test_explicit_semantic_degradation_persists_original_vectorize_false(recorder):
    executor = semantic_executor()
    await executor._file_summary_task("viking://resources", "viking://resources/a.txt")
    item = (await recorder.store.list_items())[0]
    assert item.stage == "semantic_file"
    assert item.snapshot["intent"]["semantic"] is True
    assert item.snapshot["intent"]["vectorize"] is False
    executor._processor._vectorize_single_file.assert_not_awaited()


async def test_semantic_record_failure_escapes_empty_summary_fallback(recorder, monkeypatch):
    executor = semantic_executor()
    monkeypatch.setattr(
        recorder.store, "record_failure", AsyncMock(side_effect=OSError("injected disk failure"))
    )
    with pytest.raises(RepairRecordingError):
        await executor._file_summary_task("viking://resources", "viking://resources/a.txt")
    executor._on_file_done.assert_not_awaited()


async def test_semantic_success_does_not_read_or_write_repair_metadata(recorder):
    executor = semantic_executor()
    executor._processor._generate_single_file_summary.return_value = {
        "name": "a.txt",
        "summary": "valid result",
    }
    await executor._file_summary_task("viking://resources", "viking://resources/a.txt")
    assert recorder.recorded == 0
    assert await recorder.store.list_items() == []


@pytest.mark.parametrize("record_failures", [False, True])
async def test_degraded_inline_ingestion_still_embeds_source(recorder, record_failures):
    recorder.enabled = record_failures
    executor = semantic_executor()
    executor._skip_vectorization = False
    executor._write_embedding = AsyncMock()
    await executor._file_summary_task("viking://resources", "viking://resources/a.txt")
    call = executor._processor._vectorize_single_file.call_args.kwargs
    assert call["file_content"] == b"original"
    assert call["use_summary"] is False
    assert call["write_embedding"] is executor._write_embedding
    executor._on_file_done.assert_awaited_once()
    assert recorder.recorded == int(record_failures)


async def test_automatic_semantic_repair_rejects_degraded_output(recorder):
    executor = semantic_executor()
    executor._write_embedding = AsyncMock()
    executor._repair_validate = AsyncMock()
    with (
        bind_index_repair_attempt(),
        pytest.raises(Exception, match="semantic generation degraded"),
    ):
        await executor._file_summary_task("viking://resources", "viking://resources/a.txt")
    executor._processor._vectorize_single_file.assert_not_awaited()
    executor._on_file_done.assert_not_awaited()
    assert recorder.recorded == 0


async def test_automatic_failure_keeps_original_requirement_generation(recorder):
    msg = embedding_message()
    await TextEmbeddingHandler._embedding_failed(msg, "original")
    item = (await recorder.store.list_items())[0]
    with bind_index_repair_attempt():
        await TextEmbeddingHandler._embedding_failed(embedding_message(), "repair failed")
    assert (await recorder.store.list_items())[0].generation == item.generation


async def test_embedding_failure_retains_original_actor(recorder):
    msg = embedding_message()
    msg.context_data["_repair_actor"] = {
        "user_id": "original-actor",
        "role": "admin",
        "group_ids": ["group-1"],
        "actor_peer_id": "peer-1",
    }
    await TextEmbeddingHandler._embedding_failed(msg, "unavailable")
    item = (await recorder.store.list_items())[0]
    assert item.snapshot["actor"] == msg.context_data["_repair_actor"]


async def test_unsupported_media_retains_classification_and_does_not_retry(recorder):
    executor = semantic_executor()
    executor._processor._generate_single_file_summary.return_value = {
        "name": "a.txt",
        "summary": "unsupported",
        "outcome": "degraded",
        "reason": "media_unsupported",
        "failure_kind": "content_safety",
    }
    await executor._file_summary_task("viking://resources", "viking://resources/a.txt")
    item = (await recorder.store.list_items())[0]
    assert item.status is RepairStatus.BLOCKED
    assert item.reason == "media_unsupported"
    assert item.snapshot["failure_kind"] == "content_safety"
