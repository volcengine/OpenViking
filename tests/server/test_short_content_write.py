import asyncio
import threading
from unittest.mock import AsyncMock

import pytest

from openviking.server.identity import RequestContext, Role
from openviking.storage import short_content_write as short
from openviking.storage.vector_ids import vector_record_id
from openviking.utils.content_hash import content_md5
from openviking_cli.utils.config import get_openviking_config

URI = "viking://resources/short-lock/example.md"


@pytest.fixture
def enabled(service, monkeypatch):
    monkeypatch.setattr(get_openviking_config().semantic, "short_lock_content_replace", True)
    monkeypatch.setattr(short, "enqueue_directory_refresh", AsyncMock())


async def write(client, content, wait=True, **extra):
    response = await client.post(
        "/api/v1/content/write",
        json={
            "uri": URI,
            "content": content,
            "wait": wait,
            **extra,
        },
    )
    assert response.status_code == 200, response.text
    return response.json()["result"]


@pytest.mark.parametrize("first_wait", [True, False])
async def test_model_wait_does_not_lock_next_write(
    enabled, client, service, monkeypatch, first_wait
):
    entered = threading.Event()
    resume = threading.Event()
    index = service._queue_manager.semantic_processor

    async def summary(uri, *, ctx, file_content):
        if file_content == b"first":
            entered.set()
            assert await asyncio.to_thread(resume.wait, 10)
        return {"name": "example.md", "summary": file_content.decode()}

    monkeypatch.setattr(index, "_generate_single_file_summary", summary)
    first = asyncio.create_task(write(client, "first", first_wait))
    try:
        assert await asyncio.to_thread(entered.wait, 8)
        second = await write(client, "second")
        assert second["vector_status"] == "complete"
    finally:
        resume.set()
        result = await first
    if first_wait:
        assert result["vector_status"] == "skipped"
    else:
        from openviking.service.task.tracker import get_task_tracker

        task = await asyncio.wait_for(
            get_task_tracker().wait(result["task_id"], account_id="default", user_id="default"), 10
        )
        assert task.result["vector_status"] == "skipped"
    ctx = RequestContext(user=service.user, role=Role.ROOT)
    (row,) = await service.vikingdb_manager.get_strict(
        [vector_record_id(ctx.account_id, URI, 2)], ctx=ctx
    )
    assert (row["md5"], row["abstract"]) == (content_md5(b"second"), "second")


async def test_repeat_and_empty_replace(enabled, client, service, monkeypatch):
    index = service._queue_manager.semantic_processor
    summary = AsyncMock(return_value={"name": "example.md", "summary": "hello"})
    monkeypatch.setattr(index, "_generate_single_file_summary", summary)
    writer = AsyncMock(wraps=index.inline_embedding_writer)
    monkeypatch.setattr(index, "_write_embedding", writer)
    await write(client, "hello")
    result = await write(client, "hello", mode="create")
    assert result["vector_status"] == "skipped"
    summary.assert_awaited_once()
    writer.assert_awaited_once()
    await write(client, "")
    ctx = RequestContext(user=service.user, role=Role.ROOT)
    assert not await service.vikingdb_manager.fetch_by_uri(URI, ctx=ctx)


async def test_resubmit_after_dispatch_failure(enabled, client, service, monkeypatch):
    manager = service._queue_manager
    queue = manager.get_queue(manager.CONTENT_WRITE)
    with monkeypatch.context() as patch:
        patch.setattr(queue, "enqueue", AsyncMock(side_effect=OSError("队列不可写")))
        response = await client.post("/api/v1/content/write", json={"uri": URI, "content": "saved"})
        assert response.status_code >= 500
    ctx = RequestContext(user=service.user, role=Role.ROOT)
    assert await service.viking_fs.read_file_bytes(URI, ctx=ctx) == b"saved"
    assert not await service.vikingdb_manager.fetch_by_uri(URI, ctx=ctx)
    result = await write(client, "saved")
    assert result["vector_status"] == "complete"


async def test_old_model_cannot_overwrite_new_profile(enabled, client, service, monkeypatch):
    profile = ["M1"]
    entered, resume = asyncio.Event(), asyncio.Event()

    async def profiles(*args):
        return profile[0], profile[0]

    async def summary(uri, *, ctx, file_content):
        label = profile[0]
        if label == "M1":
            entered.set()
            await resume.wait()
        return {"summary": label, "name": "example.md"}

    monkeypatch.setattr(short, "_profiles", profiles)
    monkeypatch.setattr(
        service._queue_manager.semantic_processor, "_generate_single_file_summary", summary
    )
    first = asyncio.create_task(write(client, "same"))
    try:
        await asyncio.wait_for(entered.wait(), 5)
        profile[0] = "M2"
        assert (await write(client, "same"))["vector_status"] == "complete"
    finally:
        resume.set()
        result = await first
    assert result["vector_status"] == "skipped"
    ctx = RequestContext(user=service.user, role=Role.ROOT)
    (row,) = await service.vikingdb_manager.get_strict(
        [vector_record_id(ctx.account_id, URI, 2)], ctx=ctx
    )
    assert row["abstract"] == "M2"


async def test_slow_store_conflict_is_bounded(enabled, client, service, monkeypatch):
    entered, resume = asyncio.Event(), asyncio.Event()
    original = service.vikingdb_manager.upsert

    async def slow(data, **kwargs):
        if data.get("uri") == URI:
            entered.set()
            await resume.wait()
        return await original(data, **kwargs)

    monkeypatch.setattr(service.vikingdb_manager, "upsert", slow)
    first = asyncio.create_task(write(client, "one", processing_mode="vectors_only"))
    try:
        await asyncio.wait_for(entered.wait(), 5)
        response = await asyncio.wait_for(
            client.post(
                "/api/v1/content/write", json={"uri": URI, "content": "two", "wait": False}
            ),
            3,
        )
        assert response.status_code == 409, response.text
    finally:
        resume.set()
        await first
    stale = await client.post(
        "/api/v1/content/write",
        json={"uri": URI, "content": "three", "expected_timestamp_version": 0},
    )
    assert stale.status_code == 409
    assert stale.json()["error"]["details"]["conflict_type"] == "timestamp_version_mismatch"


async def test_stale_source_and_stale_empty_delete(enabled, client, service, monkeypatch):
    index = service._queue_manager.semantic_processor
    ctx = RequestContext(user=service.user, role=Role.ROOT)
    await write(client, "B", processing_mode="vectors_only")
    model = AsyncMock(side_effect=AssertionError("过期输入不应调用模型"))
    monkeypatch.setattr(index, "_generate_single_file_summary", model)
    for old, captured in [(b"A", None), (b"", b"")]:
        outcome = await short.refresh_text(
            service.viking_fs,
            service.vikingdb_manager,
            index,
            URI,
            ctx,
            {"processing_mode": "semantic_and_vectors", "md5": content_md5(old)},
            captured,
        )
        assert outcome == {"semantic_status": "skipped", "vector_status": "skipped"}
    assert (await write(client, "A", processing_mode="vectors_only"))["vector_status"] == "complete"
    (row,) = await service.vikingdb_manager.get_strict(
        [vector_record_id(ctx.account_id, URI, 2)], ctx=ctx
    )
    assert row["md5"] == content_md5(b"A")
    model.assert_not_awaited()


async def test_tag_update_during_vector_commit(enabled, client, service, monkeypatch):
    await write(client, "original")
    entered, resume = asyncio.Event(), asyncio.Event()
    store = service.vikingdb_manager
    upsert = store.upsert

    async def delayed(data, **kwargs):
        if data.get("uri") == URI:
            entered.set()
            await resume.wait()
        return await upsert(data, **kwargs)

    monkeypatch.setattr(store, "upsert", delayed)
    pending = asyncio.create_task(write(client, "replacement", processing_mode="vectors_only"))
    try:
        await asyncio.wait_for(entered.wait(), 5)
        tag = asyncio.create_task(
            client.post("/api/v1/fs/attrs/set_tags", json={"uri": URI, "tags": ["team=short-lock"]})
        )
        # 标签请求若在实际向量提交前写回，正文更新就可能覆盖它。
        with pytest.raises(asyncio.TimeoutError):
            await asyncio.wait_for(asyncio.shield(tag), 0.1)
    finally:
        resume.set()
        await pending
    response = await tag
    assert response.status_code == 200, response.text
    ctx = RequestContext(user=service.user, role=Role.ROOT)
    (row,) = await store.get_strict([vector_record_id(ctx.account_id, URI, 2)], ctx=ctx)
    assert row["md5"] == content_md5(b"replacement")
    assert row["search_tags"] == ["team=short-lock"]


@pytest.mark.parametrize("short_enabled", [False, True])
async def test_hot_document_burst(enabled, client, service, monkeypatch, short_enabled):
    from openviking.service.task.tracker import get_task_tracker

    monkeypatch.setattr(
        get_openviking_config().semantic, "short_lock_content_replace", short_enabled
    )
    entered, resume = asyncio.Event(), asyncio.Event()
    index = service._queue_manager.semantic_processor

    async def slow(uri, *, ctx, file_content, **kwargs):
        if file_content == b"hold":
            entered.set()
            await resume.wait()
        return {"name": "example.md", "summary": file_content.decode()}

    monkeypatch.setattr(index, "_generate_single_file_summary", slow)
    first = asyncio.create_task(write(client, "hold"))
    try:
        await asyncio.wait_for(entered.wait(), 5)
        results = await asyncio.gather(
            *(
                client.post(
                    "/api/v1/content/write",
                    json={
                        "uri": URI,
                        "content": f"body-{i}",
                        "wait": False,
                        "processing_mode": "vectors_only",
                    },
                )
                for i in range(8)
            )
        )
        assert [r.status_code for r in results] == [200 if short_enabled else 409] * 8
    finally:
        resume.set()
        await first
    if short_enabled:
        tasks = await asyncio.gather(
            *(
                get_task_tracker().wait(
                    r.json()["result"]["task_id"],
                    account_id="default",
                    user_id="default",
                    timeout=20,
                )
                for r in results
            )
        )
        assert all(task.status.value == "completed" for task in tasks)
        ctx = RequestContext(user=service.user, role=Role.ROOT)
        raw = await service.viking_fs.read_file_bytes(URI, ctx=ctx)
        (row,) = await service.vikingdb_manager.get_strict(
            [vector_record_id(ctx.account_id, URI, 2)], ctx=ctx
        )
        assert row["md5"] == content_md5(raw)
