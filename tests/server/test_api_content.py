# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

"""Tests for content endpoints: read, abstract, overview, reindex."""

from functools import partial
from types import SimpleNamespace
from unittest.mock import AsyncMock

import httpx
import pytest
from fastapi.openapi.utils import get_openapi

from openviking.server.auth import get_request_context
from openviking.server.identity import RequestContext, Role
from openviking.server.routers import content as content_router
from openviking.server.routers.content import (
    BatchWriteOperation,
    BatchWriteRequest,
    batch_write,
)
from openviking.service.task_tracker import get_task_tracker
from openviking.storage.vector_ids import vector_record_id
from openviking_cli.exceptions import PermissionDeniedError
from openviking_cli.session.user_id import UserIdentifier
from tests.server.test_api_resources import _wait_task_terminal


async def test_batch_write_forwards_processing_mode_and_operation_metadata(monkeypatch):
    seen = {}

    async def fake_batch_write(**kwargs):
        seen.update(kwargs)
        return {"updated": [kwargs["operations"][0]["uri"]]}

    monkeypatch.setattr(
        content_router,
        "get_service",
        lambda: SimpleNamespace(fs=SimpleNamespace(batch_write=fake_batch_write)),
    )
    ctx = RequestContext(user=UserIdentifier("account-1", "user-1"), role=Role.USER)

    await batch_write(
        BatchWriteRequest(
            root_uri="viking://resources/demo",
            processing_mode="vectors_only",
            use_snapshot=True,
            operations=[
                BatchWriteOperation(
                    uri="viking://resources/demo/a.md",
                    content="updated",
                    resolve_conflicts=True,
                    tags=["team=search"],
                    tag_mode="append",
                    acl={"acl_mode": "restricted", "entries": []},
                )
            ],
        ),
        ctx,
    )

    assert seen["processing_mode"] == "vectors_only"
    assert seen["defer_processing"] is False
    assert seen["use_snapshot"] is True
    operation = seen["operations"][0]
    assert operation["resolve_conflicts"] is True
    assert operation["tags"] == ["team=search"]
    assert operation["tag_mode"] == "append"
    assert operation["acl"]["acl_mode"] == "restricted"
    assert list(operation["acl"]["entries"]) == []


async def test_write_processing_mode_and_deferred_snapshot(client, service, request_context):
    uri = "viking://resources/write-deferred/page.md"
    deferred = await client.post(
        "/api/v1/content/write",
        json={
            "uri": uri,
            "content": "Saved draft",
            "defer_processing": True,
            "use_snapshot": True,
            "wait": True,
        },
    )
    assert deferred.status_code == 200, deferred.text
    result = deferred.json()["result"]
    assert result["semantic_status"] == result["vector_status"] == "deferred"
    versions = await service.fs.file_versions(uri, request_context, limit=10)
    assert len(versions["versions"]) == 1
    oid = versions["versions"][0]["oid"]
    assert await service.viking_fs.show(oid, path=uri, ctx=request_context) == b"Saved draft"

    vector_write = await client.post(
        "/api/v1/content/write",
        json={
            "uri": uri,
            "content": "Indexed draft",
            "processing_mode": "vectors_only",
            "wait": True,
        },
    )
    assert vector_write.status_code == 200, vector_write.text
    result = vector_write.json()["result"]
    assert result["semantic_status"] == "skipped"
    assert result["vector_status"] == "complete"


@pytest.mark.parametrize("raw", [False, True])
@pytest.mark.parametrize("with_meta", [False, True])
async def test_read_content(client, service, monkeypatch, raw, with_meta):
    ctx = RequestContext(user=UserIdentifier.the_default_user(), role=Role.ROOT)
    legacy_uri = "viking://resources/业务 域/章节 一.md"
    encoded_uri = "viking://resources/业务%20域/章节%20一.md"
    text = "ascii\n" * 11000 + '中文🙂"\\\r\n\t\x00\u2028\u2029'
    for uri, content in ((legacy_uri, ""), (encoded_uri, text)):
        await service.viking_fs.write_file(uri, content, ctx=ctx)
        resp = await client.get(
            "/api/v1/content/read",
            params={"uri": encoded_uri, "raw": raw, "with_meta": with_meta},
        )
        assert resp.status_code == 200
        meta = resp.json()["meta"]
        if with_meta:
            assert isinstance(meta["timestamp_version"], int) and meta["timestamp_version"] > 0
        else:
            assert meta is None
        assert resp.json() == {
            "status": "ok",
            "result": content,
            "error": None,
            "telemetry": None,
            "profile": None,
            "meta": meta,
        }
        assert resp.headers["content-type"] == "application/json"
        assert int(resp.headers["content-length"]) == len(resp.content)

    schema = get_openapi(title="Content API", version="1", routes=content_router.router.routes)
    success = schema["paths"]["/api/v1/content/read"]["get"]["responses"]["200"]
    assert success["content"]["application/json"]["schema"]["$ref"].endswith("/ReadResponse")

    resp = await client.get("/api/v1/content/read")
    assert resp.status_code == 400
    assert resp.json()["error"]["code"] == "INVALID_ARGUMENT"

    resp = await client.get(
        "/api/v1/content/read",
        params={"uri": "viking://resources/业务%2520域/章节%2520一.md"},
    )
    assert resp.status_code == 404
    assert resp.json()["error"]["code"] == "NOT_FOUND"

    # Known binary extensions are rejected without storage I/O (raw=False/True);
    # directory URIs keep directory errors and text (.ts) stays readable.
    pdf_uri = "viking://resources/binary-check/report.pdf"
    ts_uri = "viking://resources/binary-check/app.ts"
    dir_uri = "viking://resources/binary-check/subdir"
    await service.viking_fs.write_file_bytes(ts_uri, "中文\n".encode("gbk"), ctx=ctx)
    await service.viking_fs.mkdir(dir_uri, ctx=ctx, exist_ok=True)

    with monkeypatch.context() as mp:
        agfs_stat = AsyncMock(side_effect=AssertionError("must not stat known binary"))
        agfs_read = AsyncMock(side_effect=AssertionError("must not read known binary"))
        mp.setattr(service.viking_fs._async_agfs, "stat", agfs_stat)
        mp.setattr(service.viking_fs._async_agfs, "read", agfs_read)
        resp = await client.get("/api/v1/content/read", params={"uri": pdf_uri, "raw": raw})
        assert resp.status_code == 400
        err = resp.json()["error"]
        assert err["code"] == "INVALID_ARGUMENT"
        assert err["details"] == {"resource": pdf_uri, "expected": "text", "actual": "binary"}
        assert "GET /api/v1/content/download" in err["message"]
        assert f'ov get "{pdf_uri}" "./report.pdf"' in err["message"]
        assert await service.fs.read_visible_many([pdf_uri], ctx=ctx) == {}
        agfs_stat.assert_not_awaited()
        agfs_read.assert_not_awaited()

    dir_resp = await client.get("/api/v1/content/read", params={"uri": dir_uri, "raw": raw})
    assert dir_resp.status_code == 400
    dir_err = dir_resp.json()["error"]
    assert dir_err["code"] == "INVALID_ARGUMENT"
    assert "Directory URI is not readable as a file" in dir_err["message"]
    assert "List it first, then read a file URI." in dir_err["message"]
    assert dir_err["details"] == {"resource": dir_uri, "expected": "file", "actual": "directory"}

    ts_resp = await client.get("/api/v1/content/read", params={"uri": ts_uri, "raw": raw})
    assert ts_resp.status_code == 200 and ts_resp.json()["result"] == "中文\n"
    assert await service.fs.read_visible_many([ts_uri, pdf_uri], ctx=ctx) == {ts_uri: "中文\n"}

    reader = AsyncMock(side_effect=[PermissionDeniedError("denied"), b"legacy content"])
    # Deny both the text and bounded binary read paths without allowing a legacy fallback.
    monkeypatch.setattr(service.viking_fs, "read_file", reader)
    resp = await client.get("/api/v1/content/read", params={"uri": encoded_uri, "raw": raw})
    assert resp.status_code == 403
    assert resp.json()["error"]["code"] == "PERMISSION_DENIED"
    reader.assert_awaited_once()


async def test_read_memory_uses_visible_projection_and_raw_bypasses_it(
    client, service, monkeypatch
):
    ctx = RequestContext(user=service.user, role=Role.ROOT)
    uri = "viking://user/test_user/memories/notes/private.md"
    metadata = '{"example": "stored metadata"}'
    raw_content = f"line one\nline two\n\n<!-- MEMORY_FIELDS\n{metadata}\n-->"
    await service.viking_fs.write_file(uri, raw_content, ctx=ctx)
    live_read = AsyncMock(return_value="live context")
    monkeypatch.setattr(service.mcps, "read_live_context", live_read)

    visible = await client.get(
        "/api/v1/content/read",
        params={"uri": uri, "offset": 1, "limit": 1, "with_meta": True},
    )
    assert visible.status_code == 200
    assert visible.json()["result"] == "line two"

    raw = await client.get(
        "/api/v1/content/read",
        params={"uri": uri, "offset": 4, "limit": 1, "raw": True, "with_meta": True},
    )
    assert raw.status_code == 200
    assert raw.json()["result"] == metadata + "\n"
    assert raw.json()["meta"] == visible.json()["meta"]

    full = await client.get(
        "/api/v1/content/read", params={"uri": uri, "raw": True, "with_meta": True}
    )
    assert full.status_code == 200
    assert full.json()["result"] == raw_content
    assert full.json()["meta"] == raw.json()["meta"]
    assert await service.fs.read(uri, ctx) == raw_content
    assert await service.fs.read_visible(uri, ctx) == "line one\nline two"
    live_read.assert_not_awaited()

    live = await client.get("/api/v1/content/read", params={"uri": uri, "with_meta": True})
    assert live.status_code == 200
    assert live.json()["result"] == "live context"
    assert live.json()["meta"] == {"timestamp_version": None}
    live_read.assert_awaited_once()


@pytest.mark.parametrize("uri", ["viking://temp/generated", "viking://queue/tasks"])
async def test_read_internal_scope_uri_returns_invalid_uri(client, uri: str):
    resp = await client.get("/api/v1/content/read", params={"uri": uri})

    assert resp.status_code == 400
    body = resp.json()
    assert body["status"] == "error"
    assert body["error"]["code"] == "INVALID_URI"
    assert "Must be one of" in body["error"]["message"]
    assert "frozenset" not in body["error"]["message"]


async def test_abstract_content(client_with_resource, service):
    client, uri = client_with_resource
    ctx = RequestContext(user=UserIdentifier.the_default_user(), role=Role.ROOT)
    await service.viking_fs.write_file(f"{uri}/.abstract.md", "---\n", ctx=ctx)

    resp = await client.get("/api/v1/content/abstract", params={"uri": uri})
    assert resp.status_code == 200
    body = resp.json()
    assert body["status"] == "ok"
    assert body["result"] == f"# {uri} [Directory abstract is not ready]"


@pytest.mark.parametrize("abstract", ["  文件摘要\n<!-- keep stored metadata -->\n", "", None])
@pytest.mark.parametrize(
    "uri", ["viking://resources/docs/page.md", "viking://resources/docs/image.png"]
)
async def test_file_abstract_reads_its_own_index(client, service, monkeypatch, abstract, uri):
    ctx = RequestContext(user=service.user, role=Role.ROOT)
    await service.viking_fs.write_file(uri, "file body", ctx=ctx)
    index_read = AsyncMock(return_value=[{"uri": uri, "level": 2, "abstract": abstract}])
    store = service.viking_fs._get_vector_store()
    monkeypatch.setattr(store, "get_strict", index_read)
    directory_read = AsyncMock(side_effect=AssertionError("must not read parent summary"))
    monkeypatch.setattr(service.viking_fs, "_read_directory_summary", directory_read)
    response = await client.get("/api/v1/content/abstract", params={"uri": uri})
    assert response.status_code == 200, response.text
    assert response.json()["result"] == (abstract if abstract is not None else "")
    assert index_read.await_args.args == ([vector_record_id(ctx.account_id, uri, level=2)],)
    assert index_read.await_args.kwargs["ctx"].account_id == ctx.account_id
    directory_read.assert_not_awaited()


@pytest.mark.parametrize("record", [None, {"level": 0}, {"uri": "viking://resources/other.md"}])
async def test_file_abstract_missing_index_does_not_fall_back(client, service, monkeypatch, record):
    uri = "viking://resources/docs/page.md"
    ctx = RequestContext(user=service.user, role=Role.ROOT)
    await service.viking_fs.write_file(uri, "file body", ctx=ctx)
    await service.viking_fs.write_file("viking://resources/docs/.abstract.md", "parent", ctx=ctx)
    records = [] if record is None else [{"uri": uri, "level": 2, "abstract": "wrong"} | record]
    monkeypatch.setattr(
        service.viking_fs._get_vector_store(), "get_strict", AsyncMock(return_value=records)
    )
    response = await client.get("/api/v1/content/abstract", params={"uri": uri})
    assert response.status_code == 404, response.text
    assert response.json()["error"]["code"] == "NOT_FOUND"


async def test_file_abstract_storage_errors_are_not_missing_indexes(app, service, monkeypatch):
    uri = "viking://resources/docs/page.md"
    ctx = RequestContext(user=service.user, role=Role.ROOT)
    await service.viking_fs.write_file(uri, "file body", ctx=ctx)
    store = service.viking_fs._get_vector_store()
    for outcome in (
        RuntimeError("vector storage unavailable"),
        [{"uri": uri, "level": 2, "abstract": 1}],
    ):
        read = AsyncMock()
        if isinstance(outcome, Exception):
            read.side_effect = outcome
        else:
            read.return_value = outcome
        monkeypatch.setattr(store, "get_strict", read)
        transport = httpx.ASGITransport(app=app, raise_app_exceptions=False)
        async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
            response = await client.get("/api/v1/content/abstract", params={"uri": uri})
        assert response.status_code == 500, response.text


async def test_file_abstract_checks_namespace_before_index(client, app, service, monkeypatch):
    uri = "viking://user/alice/memories/private.md"
    read = AsyncMock(return_value=[])
    monkeypatch.setattr(service.viking_fs._get_vector_store(), "get_strict", read)
    caller = RequestContext(user=UserIdentifier(service.user.account_id, "bob"), role=Role.USER)
    app.dependency_overrides[get_request_context] = lambda: caller
    response = await client.get("/api/v1/content/abstract", params={"uri": uri})
    assert response.status_code == 403, response.text
    l2_id = vector_record_id(caller.account_id, uri, level=2)
    assert all(l2_id not in call.args[0] for call in read.await_args_list)


async def test_file_abstract_requires_an_existing_file(client, service, monkeypatch):
    uri = "viking://resources/missing.md"
    read = AsyncMock(return_value=[{"uri": uri, "level": 2, "abstract": "stale index"}])
    monkeypatch.setattr(service.viking_fs._get_vector_store(), "get_strict", read)
    response = await client.get("/api/v1/content/abstract", params={"uri": uri})
    assert response.status_code == 404, response.text
    l2_id = vector_record_id(service.user.account_id, uri, level=2)
    assert all(l2_id not in call.args[0] for call in read.await_args_list)


async def test_file_abstract_isolated_by_account(client, app, service):
    uri = "viking://resources/report.md"
    store = service.viking_fs._get_vector_store()
    contexts = [
        RequestContext(user=service.user, role=Role.ROOT),
        RequestContext(user=UserIdentifier("other-account", "owner"), role=Role.ADMIN),
    ]
    for ctx in contexts:
        await service.initialize_account_directories(ctx)
        await service.viking_fs.write_file(uri, "file body", ctx=ctx)
        backend = await store.get_account_backend(ctx.account_id)
        await store._upsert_many_raw(
            [
                {
                    "id": vector_record_id(ctx.account_id, uri, level=2),
                    "uri": uri,
                    "level": 2,
                    "abstract": ctx.account_id,
                    "vector": [0.1] * backend.vector_dim,
                }
            ],
            ctx=ctx,
        )
    for ctx in contexts:
        app.dependency_overrides[get_request_context] = partial(lambda caller: caller, ctx)
        response = await client.get("/api/v1/content/abstract", params={"uri": uri})
        assert response.status_code == 200, response.text
        assert response.json()["result"] == ctx.account_id


async def test_overview_content(client_with_resource, service):
    client, uri = client_with_resource
    ctx = RequestContext(user=UserIdentifier.the_default_user(), role=Role.ROOT)
    await service.viking_fs.write_file(f"{uri}/.overview.md", "---\n", ctx=ctx)

    resp = await client.get("/api/v1/content/overview", params={"uri": uri})
    assert resp.status_code == 200
    body = resp.json()
    assert body["status"] == "ok"
    assert body["result"] == f"# {uri}\n\n[Directory overview is not ready]"


async def test_listing_a_file_returns_one_entry(client, service):
    ctx = RequestContext(user=UserIdentifier.the_default_user(), role=Role.ROOT)
    file_uri = "viking://resources/directory-type-check/file.md"
    await service.viking_fs.mkdir("viking://resources/directory-type-check", ctx=ctx)
    await service.viking_fs.write_file(file_uri, "file content", ctx=ctx)

    for endpoint, output in (("ls", "original"), ("tree", "agent")):
        response = await client.get(
            f"/api/v1/fs/{endpoint}", params={"uri": file_uri, "output": output}
        )
        assert response.status_code == 200, response.text
        body = response.json()
        (entry,) = body["result"]
        assert entry["uri"] == file_uri
        assert entry["isDir"] is False
        assert entry["name" if endpoint == "ls" else "rel_path"] == "file.md"
        assert body["has_more"] is False

    next_page = await client.get("/api/v1/fs/tree", params={"uri": file_uri, "offset": 1})
    assert next_page.status_code == 200, next_page.text
    assert next_page.json()["result"] == []


async def test_overview_missing_uri_returns_not_found(client):
    resp = await client.get(
        "/api/v1/content/overview",
        params={"uri": "viking://resources/does-not-exist-for-overview"},
    )
    assert resp.status_code == 404
    body = resp.json()
    assert body["status"] == "error"
    assert body["error"]["code"] == "NOT_FOUND"


async def test_directory_index_preserves_summaries_and_tags(client, service):
    """Directory indexing preserves content; Compile tags belong only to the target root."""
    from openviking.storage.expr import PathScope

    ctx = RequestContext(user=service.user, role=Role.ROOT)
    uri = "viking://resources/compile"
    await service.viking_fs.mkdir(f"{uri}/child", ctx=ctx)
    seeded = await client.post(
        "/api/v1/content/ensure_directory_index",
        json={"uri": uri, "fallback_abstract": "Compile output"},
    )
    assert seeded.status_code == 200, seeded.text
    assert seeded.json()["result"]["created_abstract"] is True
    assert seeded.json()["result"]["indexed_levels"] == [0]
    await service.fs.write(f"{uri}/child/note.md", "Content", ctx=ctx, wait=True)
    await service.resources.wait_processed()
    original = await service.viking_fs.read_file(f"{uri}/.abstract.md", ctx=ctx)
    await service.fs.set_tags(uri, ["team=search"], mode="append", recursive=False, ctx=ctx)
    tagging = await service.fs.ensure_compile_target(uri, ctx)
    await get_task_tracker().wait(
        tagging["task_id"], account_id=ctx.account_id, user_id=ctx.user.user_id, timeout=30
    )
    repeated = await client.post(
        "/api/v1/content/ensure_directory_index",
        json={"uri": uri, "fallback_abstract": "Do not replace stored summaries"},
    )
    assert repeated.status_code == 200, repeated.text
    assert repeated.json()["result"]["created_abstract"] is False
    assert await service.viking_fs.read_file(f"{uri}/.abstract.md", ctx=ctx) == original
    assert await service.fs.read(f"{uri}/child/note.md", ctx) == "Content"
    records = await service.vikingdb_manager.filter(
        filter=PathScope("uri", uri), output_fields=["uri", "level", "search_tags"], ctx=ctx
    )
    root_records = [record for record in records if record["uri"] == uri and record["level"] < 2]
    assert any(record["level"] == 0 for record in root_records)
    assert all(
        {"compile_target=true", "team=search"} <= set(record["search_tags"])
        for record in root_records
    )
    assert all(
        "compile_target=true" not in (record.get("search_tags") or [])
        for record in records
        if record not in root_records
    )


async def test_tagged_output_snapshots_writes(client, service):
    ctx = RequestContext(user=service.user, role=Role.ROOT)
    parent = "viking://resources/tagged-output-parent"
    output = f"{parent}/output"
    tagging = await service.fs.ensure_compile_target(output, ctx)
    await get_task_tracker().wait(
        tagging["task_id"], account_id=ctx.account_id, user_id=ctx.user.user_id, timeout=30
    )
    uri = f"{output}/child/note.md"

    await service.fs.write(uri, "tagged output", ctx, wait=True, use_snapshot=True)

    history = await service.fs.file_versions(uri, ctx, limit=10)
    from openviking.storage.expr import Eq

    tagged = await service.vikingdb_manager.filter(
        filter=Eq("search_tags", "compile_target=true"),
        output_fields=["uri", "level", "search_tags"],
        ctx=ctx,
    )
    assert all(record["uri"].startswith(output) for record in tagged), tagged
    assert len(history["versions"]) == 1
    assert await service.viking_fs.show(history["versions"][0]["oid"], path=uri, ctx=ctx) == (
        b"tagged output"
    )


async def test_reindex_request_validation(client_with_resource):
    client, root = client_with_resource
    uri = f"{root}/sample.md"
    for payload, field in (({}, "uri"), ({"uri": uri, "wait": "invalid"}, "wait")):
        response = await client.post("/api/v1/content/reindex", json=payload)
        assert response.status_code == 400, response.text
        error = response.json()["error"]
        assert error["code"] == "INVALID_ARGUMENT"
        [validation] = error["details"]["validation_errors"]
        assert validation["loc"] == ["body", field]

    unsupported = await client.post(
        "/api/v1/content/reindex", json={"uri": uri, "mode": "not_a_mode"}
    )
    assert unsupported.status_code == 400, unsupported.text
    error = unsupported.json()["error"]
    assert error["code"] == "UNSUPPORTED_MODE"
    assert error["details"]["mode"] == "not_a_mode"
    assert "vectors_only" in error["details"]["supported_modes"]


async def test_reindex_uses_request_tenant_for_exists(client_with_resource, app, monkeypatch):
    client, root = client_with_resource
    uri = f"{root}/sample.md"
    foreign = RequestContext(user=UserIdentifier("other-account", "default"), role=Role.ADMIN)
    monkeypatch.setitem(app.dependency_overrides, get_request_context, lambda: foreign)
    payload = {"uri": uri, "mode": "vectors_only", "wait": False}

    unavailable = await client.post("/api/v1/content/reindex", json=payload)
    assert unavailable.status_code == 404, unavailable.text
    assert unavailable.json()["error"]["code"] == "NOT_FOUND"

    owner = RequestContext(user=UserIdentifier.the_default_user(), role=Role.ROOT)
    monkeypatch.setitem(app.dependency_overrides, get_request_context, lambda: owner)
    accepted = await client.post("/api/v1/content/reindex", json=payload)
    assert accepted.status_code == 200, accepted.text
    result = accepted.json()["result"]
    assert result["uri"] == uri
    assert result["status"] == "accepted"
    task = await _wait_task_terminal(client, result["task_id"])
    assert task["status"] == "completed", task
    assert task["resource_id"] == uri


async def test_content_rebuild_endpoint_removed(client):
    response = await client.post(
        "/api/v1/content/rebuild",
        json={"uri": "viking://resources/demo", "mode": "vectors_only"},
    )
    assert response.status_code == 404


async def test_maintenance_reindex_endpoint_removed(client):
    response = await client.post(
        "/api/v1/maintenance/reindex",
        json={"uri": "viking://resources/demo", "wait": True},
    )
    assert response.status_code == 404
