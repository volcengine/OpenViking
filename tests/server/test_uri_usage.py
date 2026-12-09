# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: Apache-2.0


async def test_usage_batches_reuse_existing_tag_contract_and_preserve_index_fields(
    client, service, app, monkeypatch
):
    from openviking.server.auth import get_request_context
    from openviking.server.identity import RequestContext, Role
    from openviking.storage.vector_ids import vector_record_id

    ctx = RequestContext(user=service.user, role=Role.USER)
    root = f"viking://user/{ctx.user.user_id}/resources/usage"
    uri, unindexed = f"{root}/a.md", f"{root}/unindexed.md"
    for path in (uri, unindexed):
        await service.viking_fs.write_file(path, "content", ctx=ctx)
    record_id = vector_record_id(ctx.account_id, uri, 2)
    await service.vikingdb_manager.upsert(
        {
            "id": record_id,
            "uri": uri,
            "context_type": "resource",
            "level": 2,
            "abstract": "summary",
            "vector": [0.1] * service.vikingdb_manager.vector_dim,
            "search_tags": ["team=search"],
        },
        ctx=ctx,
    )
    monkeypatch.setitem(app.dependency_overrides, get_request_context, lambda: ctx)
    before = (await service.vikingdb_manager.get_strict([record_id], ctx=ctx))[0]
    body = {
        "uris": [uri, uri, unindexed],
        "tags": ["use_count+=1"],
        "mode": "append",
        "recursive": False,
    }
    response = await client.post("/api/v1/content/batch_set_tags", json=body)
    assert response.status_code == 200, response.text
    result = response.json()["result"]
    assert result["failed"] == []
    assert [(item["uri"], item["tags_updated"]) for item in result["items"]] == [
        (uri, True),
        (unindexed, False),
    ]
    after = (await service.vikingdb_manager.get_strict([record_id], ctx=ctx))[0]
    assert after["search_tags"] == ["team=search", "use_count=1"]
    assert {k: v for k, v in after.items() if k != "search_tags"} == {
        k: v for k, v in before.items() if k != "search_tags"
    }
    absent = await client.post("/api/v1/content/increase_use_count", json={"uris": [uri]})
    assert absent.status_code == 404


async def test_usage_tag_batches_keep_existing_write_permissions(client, service, app, monkeypatch):
    from openviking.server.auth import get_request_context
    from openviking.server.identity import RequestContext, Role
    from openviking.storage.acl import AclAction
    from openviking_cli.exceptions import PermissionDeniedError

    ctx = RequestContext(user=service.user, role=Role.USER)
    uri = f"viking://user/{ctx.user.user_id}/resources/usage-readonly/a.md"
    await service.viking_fs.write_file(uri, "content", ctx=ctx)
    access = service.viking_fs._ensure_access

    async def read_only(path, owner, *, action=AclAction.READ, **kwargs):
        if action is AclAction.WRITE:
            raise PermissionDeniedError("fixture resource is read-only")
        return await access(path, owner, action=action, **kwargs)

    monkeypatch.setattr(service.viking_fs, "_ensure_access", read_only)
    monkeypatch.setitem(app.dependency_overrides, get_request_context, lambda: ctx)
    response = await client.post(
        "/api/v1/content/batch_set_tags",
        json={
            "uris": [uri],
            "tags": ["use_count+=1"],
            "mode": "append",
            "recursive": False,
        },
    )
    assert response.status_code == 200, response.text
    result = response.json()["result"]
    assert result["items"] == []
    assert result["failed"][0]["error"]["code"] == "PERMISSION_DENIED"


def test_automatic_scalar_patches_preserve_usage_but_explicit_tag_merges_can_reset():
    from openviking.storage.index_action import FieldPatch
    from openviking.utils.tags import merge_search_tags

    existing = {"context_type": "resource", "search_tags": ["team=old", "use_count=7"]}
    assert FieldPatch({"search_tags": ["team=new"]}).resolve(existing)["search_tags"] == [
        "team=new",
        "use_count=7",
    ]
    assert FieldPatch({"search_tags": []}).resolve(existing)["search_tags"] == ["use_count=7"]
    assert merge_search_tags(existing["search_tags"], ["use_count=0"]) == [
        "team=old",
        "use_count=0",
    ]


async def test_archive_usage_tags_persist_without_indexing_or_changing_content(
    client, service, app, monkeypatch
):
    import json

    from openviking.server.auth import get_request_context
    from openviking.server.identity import RequestContext, Role
    from openviking.storage.expr import Eq, Or

    ctx = RequestContext(user=service.user, role=Role.USER)
    session = service.sessions.session(ctx, session_id="archive-usage")
    await session.ensure_exists()
    archive = f"{session.uri}/history/archive_001"
    overview = f"{archive}/.overview.md"
    await service.viking_fs.write_file(overview, "archive body", ctx=ctx)
    await service.viking_fs.write_file(
        f"{archive}/.done", json.dumps({"enable_working_memory": True}), ctx=ctx
    )
    metadata = {"overview_tokens": 12, "phase1": {"status": "ready"}, "custom": "keep"}
    await service.viking_fs.write_file(f"{archive}/.meta.json", json.dumps(metadata), ctx=ctx)
    context = await session.get_session_context()
    assert context["latest_archive_uri"] == archive
    assert context["latest_archive_overview"] == "archive body"
    monkeypatch.setitem(app.dependency_overrides, get_request_context, lambda: ctx)

    for count in (1, 2):
        response = await client.post(
            "/api/v1/content/batch_set_tags",
            json={"uris": [overview, overview], "tags": ["use_count+=1"], "mode": "append"},
        )
        assert response.status_code == 200, response.text
        result = response.json()["result"]
        assert result["failed"] == []
        assert len(result["items"]) == 1
        assert result["items"][0]["tags_updated"] is True
        attrs = await client.get("/api/v1/fs/attrs", params={"uri": overview})
        assert attrs.status_code == 200, attrs.text
        assert attrs.json()["result"]["attrs"]["tags"] == [f"use_count={count}"]
        assert await service.fs.get_tags_many([overview, archive], ctx) == {
            overview: [f"use_count={count}"],
            archive: [f"use_count={count}"],
        }

    await session._merge_archive_meta(archive, {"overview_tokens": 14})
    persisted = json.loads(await service.viking_fs.read_file(f"{archive}/.meta.json", ctx=ctx))
    assert persisted == {**metadata, "overview_tokens": 14, "search_tags": ["use_count=2"]}
    assert await service.viking_fs.read_file(overview, ctx=ctx) == "archive body"
    assert (
        await service.vikingdb_manager.filter(
            Or([Eq("uri", archive), Eq("uri", overview)]), ctx=ctx
        )
        == []
    )

    for mode, tags, expected in (
        ("replace", ["use_count=7"], ["use_count=7"]),
        ("clear", [], []),
    ):
        response = await client.post(
            "/api/v1/content/batch_set_tags",
            json={"uris": [overview], "tags": tags, "mode": mode},
        )
        assert response.status_code == 200, response.text
        assert response.json()["result"]["failed"] == []
        assert await service.fs.get_tags_many([overview], ctx) == {overview: expected}


async def test_archive_tags_keep_managed_write_and_per_item_failure_boundaries(
    client, service, app, monkeypatch
):
    import json

    from openviking.server.auth import get_request_context
    from openviking.server.identity import RequestContext, Role
    from openviking.storage.acl import AclAction
    from openviking_cli.exceptions import PermissionDeniedError

    ctx = RequestContext(user=service.user, role=Role.USER)
    session = service.sessions.session(ctx, session_id="archive-tag-boundaries")
    await session.ensure_exists()
    archive = f"{session.uri}/history/archive_001"
    overview = f"{archive}/.overview.md"
    managed = f"{session.uri}/messages.jsonl"
    missing = f"{session.uri}/history/archive_002/.overview.md"
    denied = f"{session.uri}/history/archive_003/.overview.md"
    corrupt = f"{session.uri}/history/archive_004/.overview.md"
    foreign = overview.replace(f"/user/{ctx.user.user_id}/", "/user/another-user/")
    for uri in (overview, managed, denied, corrupt):
        await service.viking_fs.write_file(uri, "original content", ctx=ctx)
    await service.viking_fs.write_file(f"{archive}/.meta.json", json.dumps({"keep": True}), ctx=ctx)
    await service.viking_fs.write_file(corrupt.replace(".overview.md", ".meta.json"), "{", ctx=ctx)
    original_access = service.viking_fs._ensure_access

    async def read_only(path, owner, *, action=AclAction.READ, **kwargs):
        if path == denied and action is AclAction.WRITE:
            raise PermissionDeniedError("fixture archive is read-only")
        return await original_access(path, owner, action=action, **kwargs)

    monkeypatch.setattr(service.viking_fs, "_ensure_access", read_only)
    monkeypatch.setitem(app.dependency_overrides, get_request_context, lambda: ctx)
    response = await client.post(
        "/api/v1/content/batch_set_tags",
        json={
            "uris": [overview, missing, managed, foreign, denied, corrupt],
            "tags": ["use_count+=1"],
            "mode": "append",
            "recursive": False,
        },
    )
    assert response.status_code == 200, response.text
    result = response.json()["result"]
    assert [(item["uri"], item["tags_updated"]) for item in result["items"]] == [(overview, True)]
    assert [item["uri"] for item in result["failed"]] == [
        missing,
        managed,
        foreign,
        denied,
        corrupt,
    ]
    errors = {item["uri"]: item["error"]["code"] for item in result["failed"]}
    assert errors[missing] == "NOT_FOUND"
    assert errors[managed] == "INVALID_ARGUMENT"
    assert errors[foreign] == errors[denied] == "PERMISSION_DENIED"
    assert (
        await service.viking_fs.read_file(corrupt.replace(".overview.md", ".meta.json"), ctx=ctx)
        == "{"
    )
    assert not await service.viking_fs.exists(
        missing.replace(".overview.md", ".meta.json"), ctx=ctx
    )
    write = await client.post(
        "/api/v1/content/write", json={"uri": overview, "content": "overwritten"}
    )
    assert write.status_code == 400, write.text
    assert await service.viking_fs.read_file(overview, ctx=ctx) == "original content"
