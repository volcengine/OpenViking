# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: Apache-2.0

import json

import pytest

from openviking.server.auth import get_request_context
from openviking.server.identity import RequestContext, Role
from openviking.storage.expr import Eq, Or

USAGE_PATCH = {"tags": ["use_count+=1"], "mode": "append"}


@pytest.fixture
def ctx(service, app, monkeypatch):
    ctx = RequestContext(user=service.user, role=Role.USER)
    monkeypatch.setitem(app.dependency_overrides, get_request_context, lambda: ctx)
    return ctx


async def test_archive_tags_preserve_metadata_without_indexing(client, service, ctx):
    session = service.sessions.session(ctx, session_id="archive-usage")
    await session.ensure_exists()
    archive = f"{session.uri}/history/archive_001"
    overview = f"{archive}/.overview.md"
    metadata = {"overview_tokens": 12, "phase1": {"status": "ready"}, "custom": "keep"}
    for name, content in (
        (".overview.md", "archive body"),
        (".meta.json", json.dumps(metadata)),
    ):
        await service.viking_fs.write_file(f"{archive}/{name}", content, ctx=ctx)
    for count in (1, 2):
        response = await client.post(
            "/api/v1/content/batch_set_tags", json={"uris": [overview, overview], **USAGE_PATCH}
        )
        assert response.status_code == 200, response.text
        assert response.json()["result"]["failed"] == []
        attrs = await client.get("/api/v1/fs/attrs", params={"uri": overview})
        assert attrs.status_code == 200, attrs.text
        assert attrs.json()["result"]["attrs"]["tags"] == [f"use_count={count}"]
    persisted = json.loads(await service.viking_fs.read_file(f"{archive}/.meta.json", ctx=ctx))
    assert persisted == {**metadata, "search_tags": ["use_count=2"]}
    assert await service.viking_fs.read_file(overview, ctx=ctx) == "archive body"
    archive_records = Or([Eq("uri", archive), Eq("uri", overview)])
    assert await service.vikingdb_manager.filter(archive_records, ctx=ctx) == []


async def test_archive_tags_keep_managed_write_and_error_boundaries(client, service, ctx):
    session = service.sessions.session(ctx, session_id="archive-boundaries")
    await session.ensure_exists()
    overview = f"{session.uri}/history/archive_001/.overview.md"
    missing = overview.replace("archive_001", "archive_002")
    corrupt = overview.replace("archive_001", "archive_003")
    foreign = overview.replace(f"/user/{ctx.user.user_id}/", "/user/another-user/")
    managed = f"{session.uri}/messages.jsonl"
    for uri in (overview, corrupt, managed):
        await service.viking_fs.write_file(uri, "original content", ctx=ctx)
    corrupt_meta = corrupt.replace(".overview.md", ".meta.json")
    await service.viking_fs.write_file(corrupt_meta, "{", ctx=ctx)
    response = await client.post(
        "/api/v1/content/batch_set_tags",
        json={"uris": [overview, missing, managed, foreign, corrupt], **USAGE_PATCH},
    )
    assert response.status_code == 200, response.text
    result = response.json()["result"]
    assert [(item["uri"], item["tags_updated"]) for item in result["items"]] == [(overview, True)]
    errors = {item["uri"]: item["error"]["code"] for item in result["failed"]}
    assert set(errors) == {missing, managed, foreign, corrupt}
    assert errors[missing] == "NOT_FOUND"
    assert errors[managed] == "INVALID_ARGUMENT"
    assert errors[foreign] == "PERMISSION_DENIED"
    assert await service.viking_fs.read_file(corrupt_meta, ctx=ctx) == "{"
    assert not await service.viking_fs.exists(
        missing.replace(".overview.md", ".meta.json"), ctx=ctx
    )
    write = await client.post(
        "/api/v1/content/write", json={"uri": overview, "content": "overwritten"}
    )
    assert write.status_code == 400, write.text
    assert await service.viking_fs.read_file(overview, ctx=ctx) == "original content"
