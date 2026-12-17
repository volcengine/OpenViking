# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

import asyncio
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from openviking.models.model_error import ModelError, ModelErrorKind
from openviking.server.identity import RequestContext, Role
from openviking.service.task_domain import TaskRecord, TaskStatus, finalize_task
from openviking.service.task_work_index import bind_task_context
from openviking.storage.context_update_plan import (
    ContentState,
    FileVectorSource,
    IndexAction,
    IndexSlot,
    SemanticAction,
    SemanticPlan,
    SemanticTreeEntry,
    SemanticTreeSnapshot,
)
from openviking.storage.index_action import FieldPatch
from openviking.storage.queuefs.semantic_executor import SemanticTreeExecutor
from openviking.storage.queuefs.semantic_processor import SemanticProcessor
from openviking.utils import embedding_utils
from openviking.utils.content_hash import content_md5
from openviking.utils.model_aimd import raise_semantic_model_errors
from openviking_cli.session.user_id import UserIdentifier

URI = "viking://resources/demo.md"
BODY = b"# Current document\nThis is the text to index."


def setup_executor(
    monkeypatch,
    *,
    entrypoint="reindex",
    body=BODY,
    uri=URI,
    error=None,
    existing=None,
    context_type="resource",
    inline=False,
):
    ctx = RequestContext(UserIdentifier("acct", "alice"), role=Role.ADMIN)
    fs = SimpleNamespace(
        read_file_bytes=AsyncMock(return_value=body),
        stat_raw=AsyncMock(return_value={"size": len(body)}),
        _vector_config_resolver=SimpleNamespace(
            resolve=AsyncMock(
                return_value=SimpleNamespace(
                    embedding=SimpleNamespace(text_source="summary_first", max_input_tokens=1000),
                )
            )
        ),
    )
    monkeypatch.setattr("openviking.storage.queuefs.semantic_executor.get_viking_fs", lambda: fs)
    monkeypatch.setattr(embedding_utils, "get_viking_fs", lambda: fs)
    messages = []

    async def write(msg):
        messages.append(msg)
        return True

    monkeypatch.setattr(embedding_utils, "queued_embedding_writer", lambda: write)
    tracker = SimpleNamespace(patch_task=AsyncMock())
    monkeypatch.setattr("openviking.service.task_tracker.get_task_tracker", lambda: tracker)
    processor = object.__new__(SemanticProcessor)
    processor._generate_single_file_summary = AsyncMock(
        side_effect=error
        or ModelError(ModelErrorKind.CONTENT_SAFETY, "provider detail sk-secret-not-for-output")
    )
    plan = None
    if entrypoint != "add_resource_file":
        plan = SemanticPlan(
            uri,
            context_type,
            SemanticTreeSnapshot(
                (
                    SemanticTreeEntry(
                        "",
                        "file",
                        ContentState.UNCHANGED,
                        SemanticAction.GENERATE,
                        md5=content_md5(body),
                        index_slots=(
                            IndexSlot(
                                2,
                                "existing-record-id",
                                existing_fields=existing,
                                action=IndexAction.MERGE,
                                field_patch=FieldPatch({"search_tags": ["env=test"]}),
                            ),
                        ),
                    ),
                )
            ),
            file_vector_source=FileVectorSource.SUMMARY_WHEN_AVAILABLE,
        )
    executor = SemanticTreeExecutor(
        processor,
        context_type,
        1,
        ctx,
        semantic_plan=plan,
        write_embedding=write if inline else None,
        file_md5s={uri: content_md5(body)},
    )
    return executor, messages, tracker, fs


@pytest.mark.asyncio
@pytest.mark.parametrize("entrypoint", ["reindex", "add_resource_plan", "add_resource_file"])
@pytest.mark.parametrize(
    "kind",
    [
        ModelErrorKind.CONTENT_SAFETY,
        ModelErrorKind.INPUT_TOO_LARGE,
        ModelErrorKind.TRANSIENT_SERVICE_ERROR,
    ],
)
async def test_summary_model_error_enqueues_raw_content(monkeypatch, entrypoint, kind):
    executor, messages, tracker, fs = setup_executor(
        monkeypatch,
        entrypoint=entrypoint,
        error=ModelError(kind, "provider detail sk-secret-not-for-output"),
    )
    token = raise_semantic_model_errors.set(True)
    try:
        with bind_task_context(
            "t",
            "acct",
            "alice",
            task_type="admin_reindex" if entrypoint == "reindex" else "add_resource",
        ):
            await executor.run_file("viking://resources", URI)
    finally:
        raise_semantic_model_errors.reset(token)
    assert len(messages) == 1
    assert messages[0].message == BODY.decode()
    assert messages[0].context_data["abstract"] == ""
    assert messages[0].context_data["md5"] == content_md5(BODY)
    if entrypoint != "add_resource_file":
        assert messages[0].context_data["_upsert_record_id"] == "existing-record-id"
        assert messages[0].update_fields["search_tags"] == ["env=test"]
        assert executor.get_stats().indexed_records == 1
    fs.read_file_bytes.assert_awaited_once()
    tracker.patch_task.assert_awaited_once()
    patch = tracker.patch_task.await_args.args[1]
    assert patch.meta["semantic_degradations"] == {URI: kind.value}
    assert "sk-secret" not in str(patch.meta)


@pytest.mark.asyncio
@pytest.mark.parametrize("matching_md5", [True, False])
@pytest.mark.parametrize("uri", [URI, "viking://resources/README"])
async def test_fallback_preserves_only_summary_for_current_body(monkeypatch, matching_md5, uri):
    existing = {
        "abstract": "existing generated summary",
        "md5": content_md5(BODY) if matching_md5 else "old",
    }
    executor, messages, _, _ = setup_executor(monkeypatch, existing=existing, uri=uri)
    await executor.run_file("viking://resources", uri)
    assert len(messages) == 1
    assert messages[0].message == BODY.decode()
    assert messages[0].context_data["abstract"] == (existing["abstract"] if matching_md5 else "")


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "body,uri", [(b"", URI), (b" \n ", URI), (b"\xff\x00\x01", URI), (b"fake image", URI + ".png")]
)
async def test_summary_error_without_text_source_fails(monkeypatch, body, uri):
    executor, messages, tracker, _ = setup_executor(monkeypatch, body=body, uri=uri)
    with pytest.raises(ModelError):
        await executor.run_file("viking://resources", uri)
    assert messages == []
    tracker.patch_task.assert_not_awaited()


@pytest.mark.asyncio
@pytest.mark.parametrize("error", [RuntimeError("programming bug"), asyncio.CancelledError()])
async def test_non_model_failure_propagates(monkeypatch, error):
    executor, messages, tracker, _ = setup_executor(monkeypatch, error=error)
    with pytest.raises(type(error)):
        await executor.run_file("viking://resources", URI)
    assert messages == []
    tracker.patch_task.assert_not_awaited()


@pytest.mark.asyncio
async def test_skill_summary_failure_keeps_existing_behavior(monkeypatch):
    executor, messages, tracker, _ = setup_executor(monkeypatch, context_type="skill")
    await executor.run_file("viking://resources", URI)
    assert messages == []
    assert len(executor.get_stats().failures) == 1
    tracker.patch_task.assert_not_awaited()


@pytest.mark.asyncio
async def test_inline_summary_failure_keeps_existing_behavior(monkeypatch):
    executor, messages, tracker, _ = setup_executor(monkeypatch, inline=True)
    with pytest.raises(ModelError):
        await executor.run_file("viking://resources", URI)
    assert messages == []
    tracker.patch_task.assert_not_awaited()


@pytest.mark.parametrize("task_type", ["admin_reindex", "add_resource"])
def test_task_projects_durable_degradation_without_failure(task_type):
    task = TaskRecord(
        "t",
        task_type,
        status=TaskStatus.RUNNING,
        result={"warnings": ["prior warning"]},
        meta={"semantic_degradations": {URI: "content_safety"}},
    )
    assert finalize_task(task, [])
    assert task.status is TaskStatus.COMPLETED
    assert task.result["degraded_records"] == 1
    assert task.result["warnings"][0] == "prior warning"
    assert URI in task.result["warnings"][1]
    assert "content_safety" in task.result["warnings"][1]


@pytest.mark.parametrize("mode", ["semantic_and_vectors", "vectors_only"])
def test_reindex_repairs_missing_summary_after_raw_embedding(mode):
    from openviking.storage.context_update_plan import build_rfv_context_update_plan
    from openviking.storage.resource_rfv import RFVEntry, RFVFormalSnapshot, RFVSnapshot
    from openviking.storage.resource_rnfv import (
        RequestIntent,
        VectorIndexSnapshot,
        VectorRecordSnapshot,
    )

    snapshot = RFVSnapshot(
        RequestIntent(URI, mode),
        RFVFormalSnapshot({"": RFVEntry(URI, "", False, {2: content_md5(BODY)})}),
        VectorIndexSnapshot(
            {
                "id": VectorRecordSnapshot(
                    "id", URI, "", 2, {"md5": content_md5(BODY), "abstract": ""}
                )
            },
            frozenset({"id", "uri", "level", "md5", "abstract"}),
        ),
        source_contents={(URI, 2): BODY},
    )
    _, plan = build_rfv_context_update_plan(
        snapshot=snapshot, context_type="resource", account_id="acct"
    )
    if mode == "semantic_and_vectors":
        assert plan.semantic_plan is not None
        assert plan.semantic_plan.tree.entries[0].semantic_action is SemanticAction.GENERATE
    else:
        assert plan.is_noop()


@pytest.mark.asyncio
async def test_fallback_enqueue_failure_is_not_reported_as_degraded(monkeypatch):
    executor, messages, tracker, _ = setup_executor(monkeypatch)
    writer = AsyncMock(return_value=False)
    monkeypatch.setattr(embedding_utils, "queued_embedding_writer", lambda: writer)
    from openviking_cli.exceptions import OpenVikingError

    with bind_task_context("t", "acct", "alice"):
        with pytest.raises(OpenVikingError, match="did not enqueue"):
            await executor.run_file("viking://resources", URI)
    assert executor.get_stats().indexed_records == 0
    tracker.patch_task.assert_not_awaited()


@pytest.mark.asyncio
async def test_successful_summary_uses_normal_embedding_strategy(monkeypatch):
    executor, messages, tracker, _ = setup_executor(monkeypatch)
    executor._processor._generate_single_file_summary.side_effect = None
    executor._processor._generate_single_file_summary.return_value = {
        "name": "demo.md",
        "summary": "generated summary",
    }
    with bind_task_context("t", "acct", "alice"):
        await executor.run_file("viking://resources", URI)
    assert messages[0].message == "generated summary"
    assert messages[0].context_data["abstract"] == "generated summary"
    tracker.patch_task.assert_not_awaited()


@pytest.mark.asyncio
async def test_fallback_keeps_embedding_token_limit(monkeypatch):
    executor, messages, _, _ = setup_executor(monkeypatch, body=b"content " * 2000)
    await executor.run_file("viking://resources", URI)
    assert messages[0].message.endswith("...(truncated for embedding)")
    assert len(messages[0].message) < 5000


def test_degraded_summary_does_not_hide_failed_embedding_work():
    from openviking.service.task_domain import WorkRecord, WorkState

    task = TaskRecord(
        "t",
        "add_resource",
        status=TaskStatus.RUNNING,
        result={},
        meta={"semantic_degradations": {URI: "content_safety"}},
    )
    work = WorkRecord(
        "embedding", "t", "Embedding", state=WorkState.FAILED, error="embedding unavailable"
    )
    assert finalize_task(task, [work])
    assert task.status is TaskStatus.FAILED
    assert task.result["queue_status"]["Embedding"]["error_count"] == 1
    assert task.error == "embedding unavailable"
