# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: Apache-2.0

"""Tests for content write endpoint."""

import json
from unittest.mock import patch

import pytest


async def test_write_timestamp_cas_from_read(client, service):
    from openviking.server.identity import RequestContext, Role

    uri = "viking://resources/timestamp-cas/a.md"
    ctx = RequestContext(user=service.user, role=Role.ROOT)
    await service.viking_fs.write_file(uri, "old", ctx=ctx)
    version = (
        await client.get("/api/v1/content/read", params={"uri": uri, "with_meta": True})
    ).json()["meta"]["timestamp_version"]
    assert type(version) is int
    operation = {
        "uri": uri,
        "content": "new",
        "expected_timestamp_version": version + 1,
    }
    stale = await client.post("/api/v1/content/write", json={**operation, "defer_processing": True})
    details = {
        "resource": uri,
        "conflict_type": "timestamp_version_mismatch",
        "expected_timestamp_version": version + 1,
        "actual_timestamp_version": version,
    }
    assert stale.status_code == 409 and stale.json()["error"]["details"] == details
    assert await service.viking_fs.read_file(uri, ctx=ctx) == "old"

    operation["expected_timestamp_version"] = version
    matched = await client.post(
        "/api/v1/content/write", json={**operation, "defer_processing": True}
    )
    assert matched.status_code == 200
    assert await service.viking_fs.read_file(uri, ctx=ctx) == "new"


async def _first_file_uri(client, root_uri: str) -> str:
    resp = await client.get(
        "/api/v1/fs/ls",
        params={"uri": root_uri, "simple": True, "recursive": True, "output": "original"},
    )
    assert resp.status_code == 200
    children = resp.json().get("result", [])
    assert children
    return children[0]


async def test_write_rejects_directory_uri(client_with_resource):
    client, uri = client_with_resource
    resp = await client.post(
        "/api/v1/content/write",
        json={"uri": uri, "content": "new content"},
    )
    assert resp.status_code == 400
    body = resp.json()
    assert body["status"] == "error"
    assert body["error"]["code"] == "INVALID_ARGUMENT"


async def test_write_allows_existing_semantic_sidecar_but_rejects_relations(
    client_with_resource, service
):
    from openviking.server.identity import RequestContext, Role
    from openviking.storage.vector_ids import vector_record_id

    client, uri = client_with_resource

    overview_resp = await client.post(
        "/api/v1/content/write",
        json={"uri": f"{uri}/.overview.md", "content": "new content", "wait": True},
    )
    assert overview_resp.status_code == 200
    assert overview_resp.json()["result"]["vector_status"] == "complete"
    ctx = RequestContext(user=service.user, role=Role.ROOT)
    records = await service.vikingdb_manager.get_strict(
        [vector_record_id(ctx.account_id, uri, level=1)], ctx=ctx
    )
    assert "new content" in records[0]["abstract"]

    malformed_resp = await client.post(
        "/api/v1/content/write",
        json={"uri": f"{uri}/.overview.md", "content": "---\n"},
    )
    assert malformed_resp.status_code == 400
    assert malformed_resp.json()["error"]["code"] == "INVALID_ARGUMENT"

    relations_resp = await client.post(
        "/api/v1/content/write",
        json={"uri": f"{uri}/.relations.json", "content": "new content"},
    )
    assert relations_resp.status_code == 400
    body = relations_resp.json()
    assert body["status"] == "error"
    assert body["error"]["code"] == "INVALID_ARGUMENT"


@pytest.mark.parametrize(
    ("title", "replacement", "expected_anchor"),
    [
        ("# Original", "Resolved content.", "Resolved content."),
        ("# Original", "Resolved content.\n\nContinued.", "Resolved content.\n\nContinued."),
        ("# Updated", "Resolved content.", "Resolved content."),
        ("# Original", "", "# Original"),
        ("", "", None),
        ("", " \n\t", None),
    ],
    ids=["reliable-anchor", "multiline-anchor", "approximate-anchor", "deleted", "empty", "blank"],
)
async def test_write_replaces_resource_and_preserves_manual_conflict_resolution(
    client_with_resource, title, replacement, expected_anchor
):
    """An explicit resolution stores the edit, retains conflict history, and refreshes tags."""
    client, uri = client_with_resource
    file_uri = await _first_file_uri(client, uri)
    conflict = {"state": "unfixed", "match_text": "Conflicting content"}
    original = (
        "# Original\n\nConflicting content\n\nAdditional context.\n\n<!-- CONFLICTS_CONTENT\n"
        + json.dumps(conflict)
        + "\n-->"
    )
    seeded = await client.post(
        "/api/v1/content/write",
        json={
            "uri": file_uri,
            "content": original,
            "tags": ["has_conflict=true", "conflict_num=1", "team=search"],
            "wait": True,
        },
    )
    assert seeded.status_code == 200, seeded.text
    edited = (
        replacement
        if expected_anchor is None
        else f"{title}\n\n{replacement}\n\nAdditional context.\n\n"
    )
    write_resp = await client.post(
        "/api/v1/content/write",
        headers={"X-OpenViking-User": "alice"},
        json={
            "uri": file_uri,
            "content": edited,
            "mode": "replace",
            "wait": True,
            "resolve_conflicts": True,
        },
    )
    assert write_resp.status_code == 200, write_resp.text
    body = write_resp.json()
    assert body["result"]["uri"] == file_uri and body["result"]["mode"] == "replace"
    read_resp = await client.get("/api/v1/content/read", params={"uri": file_uri})
    stored = read_resp.json()["result"]
    assert stored.startswith(edited)
    attrs = await client.get("/api/v1/fs/attrs", params={"uri": file_uri})
    assert {"has_conflict=false", "conflict_num=0", "team=search"} <= set(
        attrs.json()["result"]["attrs"]["tags"]
    )
    if expected_anchor is None:
        assert stored == edited
        return
    resolution = json.loads(stored.split("<!-- CONFLICTS_CONTENT", 1)[1].split("-->", 1)[0])
    assert resolution["state"] == "fixed" and resolution["fix_time"] > 0
    assert resolution["match_text"] == expected_anchor
    assert resolution["match_text"] in edited
    assert resolution["fix_plan"] == ("用户手动解决内容冲突，修正后的内容如正文所示")
    assert resolution["resolution_basis"] == "人工修复"
    assert resolution["resolved_by"] == "alice"
    assert set(resolution) == set(conflict) | {
        "fix_time",
        "fix_plan",
        "resolution_basis",
        "resolved_by",
    }


@pytest.mark.parametrize(("wait", "defer_processing"), [(True, False), (False, True), (True, True)])
async def test_single_write_bypasses_tasks_and_queues(
    client, service, monkeypatch, wait, defer_processing
):
    from unittest.mock import AsyncMock, Mock

    from openviking.server.identity import RequestContext, Role
    from openviking.service.task.tracker import TaskTracker
    from openviking.storage.queuefs.queue_manager import QueueManager

    create_task = AsyncMock(side_effect=AssertionError("unexpected task registration"))
    get_queue = Mock(side_effect=AssertionError("unexpected queue access"))
    monkeypatch.setattr(TaskTracker, "create", create_task)
    monkeypatch.setattr(QueueManager, "get_queue", get_queue)
    parent_refresh = AsyncMock()
    monkeypatch.setattr(
        "openviking.storage.content_write.enqueue_directory_refresh", parent_refresh
    )
    ensure_parents = AsyncMock()
    monkeypatch.setattr(
        "openviking.storage.content_write.ensure_resource_parent_directories", ensure_parents
    )
    uri = "viking://resources/inline/example.md"
    content = "An inline write about a blue telescope."
    response = await client.post(
        "/api/v1/content/write",
        json={
            "uri": uri,
            "content": content,
            "wait": wait,
            "defer_processing": defer_processing,
        },
    )
    assert response.status_code == 200, response.text
    result = response.json()["result"]
    assert "task_id" not in result
    assert result.get("queue_status") is None
    assert (
        result["semantic_status"]
        == result["vector_status"]
        == ("deferred" if defer_processing else "complete")
    )
    ctx = RequestContext(user=service.user, role=Role.ROOT)
    assert await service.viking_fs.read_file(uri, ctx=ctx) == content
    record = await service.vikingdb_manager.fetch_by_uri(uri, ctx=ctx)
    if defer_processing:
        assert not record
        parent_refresh.assert_not_awaited()
        ensure_parents.assert_not_awaited()
    else:
        assert record["abstract"]
        parent = uri.rsplit("/", 1)[0]
        parent_refresh.assert_awaited_once()
        assert parent_refresh.await_args.args == (parent, 1)
        ensure_parents.assert_awaited_once()
    create_task.assert_not_awaited()
    get_queue.assert_not_called()


async def test_inline_write_observes_worker_breaker(client, service, monkeypatch):
    from openviking.models.model_error import ModelError, ModelErrorKind
    from openviking.utils.circuit_breaker import CircuitBreakerOpen

    manager = service._queue_manager
    worker = manager.get_queue(manager.SEMANTIC)._dequeue_handler
    embedding = manager.get_queue(manager.EMBEDDING)._dequeue_handler
    assert worker.inline_embedding_writer == embedding.write_embedding

    checked = []

    def unavailable():
        checked.append(True)
        raise CircuitBreakerOpen("provider unavailable")

    breaker = worker._account_breaker(service.user.account_id)
    monkeypatch.setattr(breaker, "check", unavailable)
    response = await client.post(
        "/api/v1/content/write",
        json={
            "uri": "viking://resources/inline/shared.md",
            "content": "shared state",
            "wait": True,
        },
    )
    assert response.status_code == 503, response.text
    assert response.json()["error"]["code"] == "UNAVAILABLE"
    assert checked == [True]

    def quota_exhausted():
        checked.append("quota")
        raise CircuitBreakerOpen("quota open") from ModelError(
            ModelErrorKind.QUOTA_EXHAUSTED,
            "AccountQuotaExceeded",
            provider="volcengine",
            status_code=429,
        )

    monkeypatch.setattr(breaker, "check", quota_exhausted)
    quota_response = await client.post(
        "/api/v1/content/write",
        json={
            "uri": "viking://resources/inline/shared.md",
            "content": "shared state",
            "wait": True,
        },
    )
    assert quota_response.status_code == 429, quota_response.text
    assert quota_response.json()["error"]["code"] == "RESOURCE_EXHAUSTED"
    assert checked == [True, "quota"]


async def test_inline_index_failure_preserves_content_and_allows_retry(
    client, service, monkeypatch
):
    from openviking.models.model_error import ModelError, ModelErrorKind
    from openviking.server.identity import RequestContext, Role
    from openviking.storage import collection_schemas
    from openviking.storage.queuefs.semantic_processor import SemanticProcessor

    async def fail_index(*args, **kwargs):
        raise OSError("index unavailable")

    async def fail_embed_auth(*args, **kwargs):
        raise ModelError(
            ModelErrorKind.AUTHENTICATION_ERROR,
            "Volcengine embedding failed: Error code: 401 - {'error': {'code': 'AuthenticationError', "
            "'message': \"The API key doesn't exist.\"}}",
            provider="volcengine",
            status_code=401,
            code="AuthenticationError",
        )

    uri = "viking://resources/inline/retry.md"
    request = {"uri": uri, "content": "An entry about telescopes.", "wait": True}
    with monkeypatch.context() as patch:
        patch.setattr(SemanticProcessor, "_vectorize_single_file", fail_index)
        response = await client.post("/api/v1/content/write", json=request)
    assert response.status_code == 500
    with monkeypatch.context() as patch:
        patch.setattr(collection_schemas, "embed_compat", fail_embed_auth)
        auth_response = await client.post("/api/v1/content/write", json=request)
    assert auth_response.status_code == 401, auth_response.text
    auth_error = auth_response.json()["error"]
    assert auth_error["code"] == "UNAUTHENTICATED"
    assert auth_error["details"]["errors"][0]["code"] == "UNAUTHENTICATED"
    ctx = RequestContext(user=service.user, role=Role.ROOT)
    assert await service.viking_fs.read_file(uri, ctx=ctx) == request["content"]
    response = await client.post("/api/v1/content/write", json=request)
    assert response.status_code == 200, response.text
    record = await service.vikingdb_manager.fetch_by_uri(uri, ctx=ctx)
    assert record and record["abstract"]


async def test_write_without_wait_is_immediately_readable(client_with_resource):
    client, uri = client_with_resource
    file_uri = await _first_file_uri(client, uri)
    original = (await client.get("/api/v1/content/read", params={"uri": file_uri})).json()["result"]

    write_resp = await client.post(
        "/api/v1/content/write",
        json={
            "uri": file_uri,
            "content": "\nImmediate append.",
            "mode": "append",
            "wait": False,
        },
    )
    assert write_resp.status_code == 200
    body = write_resp.json()
    assert body["result"]["semantic_status"] == "queued"
    assert body["result"]["vector_status"] == "queued"
    task_id = body["result"]["task_id"]

    read_resp = await client.get("/api/v1/content/read", params={"uri": file_uri})
    assert read_resp.status_code == 200
    assert read_resp.json()["result"] == original + "\nImmediate append."

    wait_resp = await client.post("/api/v1/system/wait", json={})
    assert wait_resp.status_code == 200
    task_resp = await client.get(f"/api/v1/tasks/{task_id}")
    assert task_resp.status_code == 200
    assert task_resp.json()["result"]["status"] == "completed"


@pytest.mark.asyncio
async def test_write_missing_uri_validation(client):
    resp = await client.post("/api/v1/content/write", json={"content": "missing uri"})
    assert resp.status_code == 400


@pytest.mark.asyncio
async def test_write_rejects_removed_semantic_flags(client_with_resource):
    client, uri = client_with_resource
    file_uri = await _first_file_uri(client, uri)

    resp = await client.post(
        "/api/v1/content/write",
        json={
            "uri": file_uri,
            "content": "updated",
            "regenerate_semantics": False,
            "revectorize": False,
        },
    )

    assert resp.status_code == 400


async def test_write_rejects_duplicate_create_and_updates_persisted_tags(client, service):
    uri = "viking://resources/write-contract/page.md"

    for options, text, tags, expected_ext_meta in (
        (
            {"mode": "create", "tags": ["Team=Search"], "metadata": {"doc_id": "d1", "v": 1}},
            "first version",
            {"Team=Search"},
            {"doc_id": "d1", "v": 1},
        ),
        (
            {
                "mode": "replace",
                "tags": ["env=prod"],
                "tag_mode": "append",
                "metadata": {"v": 2, "owner": "infra"},
                "metadata_mode": "merge",
            },
            "replacement",
            {"env=prod", "Team=Search"},
            {"doc_id": "d1", "v": 2, "owner": "infra"},
        ),
        (
            {"mode": "replace"},
            "plain replace",
            {"env=prod", "Team=Search"},
            {"doc_id": "d1", "v": 2, "owner": "infra"},
        ),
        (
            {"mode": "append", "tag_mode": "clear", "metadata_mode": "clear"},
            "\naddition",
            set(),
            {},
        ),
    ):
        written = await client.post(
            "/api/v1/content/write",
            json={"uri": uri, "content": text, "wait": True, **options},
        )
        assert written.status_code == 200, written.text
        assert written.json()["result"]["mode"] == options["mode"]
        if options["mode"] == "create":
            fs = service.viking_fs
            with patch.object(fs, "stat_raw", wraps=fs.stat_raw) as stat:
                duplicate = await client.post(
                    "/api/v1/content/write", json={"uri": uri, "mode": "create", "content": "other"}
                )
            assert any(c.args == (uri,) and c.kwargs.get("refresh") for c in stat.await_args_list)
            assert duplicate.status_code == 409, duplicate.text
            assert duplicate.json()["error"]["code"] == "ALREADY_EXISTS"
        result = await client.get("/api/v1/content/read", params={"uri": uri})
        assert result.status_code == 200, result.text
        assert result.json()["result"] == (
            "plain replace\naddition" if options["mode"] == "append" else text
        )
        attrs = await client.get("/api/v1/fs/attrs", params={"uri": uri})
        assert attrs.status_code == 200, attrs.text
        assert set(attrs.json()["result"]["attrs"]["tags"]) == tags
        meta = attrs.json()["result"]["attrs"]["metadata"]
        assert meta["__file_info"]["created_by"] == "default"
        assert meta["__file_info"]["updated_by"] == "default"
        assert meta["__file_info"]["size"] == len(result.json()["result"].encode("utf-8"))
        assert {k: v for k, v in meta.items() if not k.startswith("__")} == expected_ext_meta


async def test_api_create_mode_invalid_extension_400(client):
    """Test create mode with .exe extension should return 400."""
    resp = await client.post(
        "/api/v1/content/write",
        json={
            "uri": "viking://user/default/memories/test.exe",
            "content": "malicious content",
            "mode": "create",
            "wait": True,
        },
    )
    assert resp.status_code == 400
    body = resp.json()
    assert body["status"] == "error"
    assert "extension" in body["error"]["message"].lower()


async def test_api_create_mode_empty_content_success(client):
    """Test create mode with empty content should succeed."""
    resp = await client.post(
        "/api/v1/content/write",
        json={
            "uri": "viking://user/default/memories/empty.md",
            "content": "",
            "mode": "create",
            "wait": True,
        },
    )
    assert resp.status_code == 200
    body = resp.json()
    assert body["status"] == "ok"
    assert body["result"]["mode"] == "create"


async def test_set_tags_omitted_tags_is_noop(client_with_resource):
    client, root = client_with_resource
    file_uri = await _first_file_uri(client, root)
    tags = {"team=search", "env=prod"}
    seeded = await client.post(
        "/api/v1/fs/attrs/set_tags", json={"uri": file_uri, "tags": ["team=search"]}
    )
    assert seeded.status_code == 200, seeded.text

    appended = await client.post(
        "/api/v1/fs/attrs/set_tags",
        json={"uri": root, "tags": ["env=prod"], "mode": "append", "recursive": True},
    )
    assert appended.status_code == 200, appended.text
    attrs = await client.get("/api/v1/fs/attrs", params={"uri": file_uri})
    assert set(attrs.json()["result"]["attrs"]["tags"]) == tags

    omitted = await client.post("/api/v1/fs/attrs/set_tags", json={"uri": file_uri})
    assert omitted.status_code == 200, omitted.text
    assert omitted.json()["result"]["tags_updated"] is False
    attrs = await client.get("/api/v1/fs/attrs", params={"uri": file_uri})
    assert set(attrs.json()["result"]["attrs"]["tags"]) == tags

    cleared = await client.post(
        "/api/v1/fs/attrs/set_tags", json={"uri": file_uri, "mode": "clear"}
    )
    assert cleared.status_code == 200, cleared.text
    assert cleared.json()["result"]["tags_updated"] is True
    attrs = await client.get("/api/v1/fs/attrs", params={"uri": file_uri})
    assert attrs.json()["result"]["attrs"]["tags"] == []


async def test_set_tags_rejects_wait_and_timeout_fields(client_with_resource):
    client, uri = client_with_resource
    file_uri = await _first_file_uri(client, uri)
    resp = await client.post(
        "/api/v1/fs/attrs/set_tags",
        json={
            "uri": file_uri,
            "tags": ["team=search"],
            "wait": True,
            "timeout": 3,
        },
    )
    assert resp.status_code == 400
    body = resp.json()
    assert body["status"] == "error"


async def test_tag_updates_preserve_content_and_isolate_batch_failures(
    client, service, app, monkeypatch
):
    from openviking.server.auth import get_request_context
    from openviking.server.identity import RequestContext, Role
    from openviking.storage.vector_ids import vector_record_id
    from openviking.utils.time_utils import get_current_timestamp
    from openviking_cli.session.user_id import UserIdentifier

    ctx = RequestContext(user=service.user, role=Role.USER)
    foreign_ctx = RequestContext(user=UserIdentifier(ctx.account_id, "other_user"), role=Role.USER)
    root = f"viking://user/{ctx.user.user_id}/resources/tag-contract"
    file_uri = f"{root}/a.md"
    unindexed = f"{root}/unindexed.md"
    missing = f"{root}/missing.md"
    foreign = "viking://user/other_user/resources/tag-contract/private.md"
    for uri, owner in [(file_uri, ctx), (unindexed, ctx), (foreign, foreign_ctx)]:
        await service.viking_fs.write_file(uri, "original content", ctx=owner)
    timestamp = get_current_timestamp()
    record_ids = []
    for uri, level, owner in [
        (file_uri, 2, ctx),
        (root, 0, ctx),
        (root, 1, ctx),
        (foreign, 2, foreign_ctx),
    ]:
        record_id = vector_record_id(ctx.account_id, uri, level)
        record_ids.append(record_id)
        await service.vikingdb_manager.upsert(
            {
                "id": record_id,
                "uri": uri,
                "context_type": "resource",
                "level": level,
                "abstract": "original summary",
                "metadata": {
                    "__file_info": {
                        "size": 16,
                        "created_by": "orig_user",
                        "updated_by": "orig_user",
                    },
                    "__source": {"kind": "feishu", "uri": "https://feishu.cn/docx/1"},
                },
                "created_at": timestamp,
                "updated_at": timestamp,
                "vector": [0.1] * service.vikingdb_manager.vector_dim,
                "search_tags": ["team=search", "used_count=5", "last_used_at=123"]
                + (["default", "bad="] if uri == file_uri else []),
            },
            ctx=owner,
        )
    root_ctx = RequestContext(user=service.user, role=Role.ROOT)
    before = await service.vikingdb_manager.get_strict(record_ids, ctx=root_ctx)
    monkeypatch.setitem(app.dependency_overrides, get_request_context, lambda: ctx)
    attrs = await client.get("/api/v1/fs/attrs", params={"uri": file_uri})
    assert attrs.status_code == 200, attrs.text
    assert set(attrs.json()["result"]["attrs"]["tags"]) == {
        "team=search",
        "used_count=5",
        "last_used_at=123",
    }

    response = await client.post(
        "/api/v1/fs/attrs/set_tags",
        json={"uri": file_uri, "tags": ["project-a", "team=search"]},
    )
    assert response.status_code == 200, response.text
    assert response.json()["result"]["tags"] == ["team=search"]

    response = await client.post(
        "/api/v1/content/set_tags",
        json={
            "uri": file_uri,
            "tags": ["used_count=0", "used_count+=1", "used_count+=1", "last_used_at=123"],
            "mode": "append",
        },
    )
    assert response.status_code == 200, response.text
    assert response.json()["result"]["success_count"] == 1

    response = await client.post(
        "/api/v1/content/batch_set_tags",
        json={
            "uris": [file_uri, foreign, root, missing, file_uri + "/", unindexed, "invalid"],
            "tags": ["used_count+=1"],
            "mode": "append",
        },
    )
    assert response.status_code == 200, response.text
    result = response.json()["result"]
    assert [item["uri"] for item in result["items"]] == [file_uri, root, unindexed]
    assert [item["success_count"] for item in result["items"]] == [1, 2, 0]
    assert result["items"][-1]["tags_updated"] is False
    assert [(item["uri"], item["error"]["code"]) for item in result["failed"]] == [
        (foreign, "PERMISSION_DENIED"),
        (missing, "NOT_FOUND"),
        ("invalid", "INVALID_URI"),
    ]
    after = await service.vikingdb_manager.get_strict(record_ids, ctx=root_ctx)
    for record, original in zip(after, before, strict=True):
        if record["uri"] == foreign:
            assert record == original
        else:
            count = 3 if record["uri"] == file_uri else 6
            assert set(record["search_tags"]) == {
                "team=search",
                f"used_count={count}",
                "last_used_at=123",
            }
            assert {key: value for key, value in record.items() if key != "search_tags"} == {
                key: value for key, value in original.items() if key != "search_tags"
            }
    for uri, count in [(file_uri, 3), (root, 6)]:
        attrs = await client.get("/api/v1/fs/attrs", params={"uri": uri})
        assert attrs.status_code == 200, attrs.text
        assert set(attrs.json()["result"]["attrs"]["tags"]) == {
            "team=search",
            f"used_count={count}",
            "last_used_at=123",
        }

    rejected = await client.post(
        "/api/v1/content/set_tags",
        json={"uri": file_uri, "tags": ["used_count+=NaN"], "mode": "append"},
    )
    assert rejected.status_code == 400, rejected.text
    assert rejected.json()["error"]["code"] == "INVALID_ARGUMENT"
    assert await service.vikingdb_manager.get_strict(record_ids, ctx=root_ctx) == after

    # PATCH /api/v1/fs/attrs/metadata: reserved-key 400, merge/null-delete, batch isolation & clear.
    bad_resp = await client.patch(
        "/api/v1/fs/attrs/metadata", json={"uri": file_uri, "metadata": {"__file_info": {}}}
    )
    assert bad_resp.status_code == 400 and bad_resp.json()["error"]["code"] == "INVALID_ARGUMENT"

    internal_expected = {
        "__file_info": {"size": 16, "created_by": "orig_user", "updated_by": "orig_user"},
        "__source": {"kind": "feishu", "uri": "https://feishu.cn/docx/1"},
    }
    assert (
        await client.patch(
            "/api/v1/fs/attrs/metadata",
            json={"uri": file_uri, "metadata": {"doc_id": "biz-1", "extra": {"a": 1, "b": 2}}},
        )
    ).status_code == 200
    assert (
        await client.patch(
            "/api/v1/fs/attrs/metadata",
            json={"uri": file_uri, "metadata": {"extra": {"b": None}}},
        )
    ).status_code == 200
    expected_file_meta = {**internal_expected, "doc_id": "biz-1", "extra": {"a": 1}}
    assert (await client.get("/api/v1/fs/attrs", params={"uri": file_uri})).json()["result"][
        "attrs"
    ]["metadata"] == expected_file_meta
    for ep in ("/api/v1/fs/ls", "/api/v1/fs/tree"):
        listed = (
            await client.get(ep, params={"uri": root, "extra_fields": ["tags", "metadata"]})
        ).json()["result"]
        by_uri = {entry["uri"]: entry for entry in listed}
        assert by_uri[file_uri]["metadata"] == expected_file_meta
        assert "team=search" in by_uri[file_uri]["tags"]
    glob_matches = (
        await client.post(
            "/api/v1/search/glob",
            json={"pattern": "*.md", "uri": root, "extra_fields": ["tags", "metadata"]},
        )
    ).json()["result"]["matches"]
    glob_by_uri = {m["uri"]: m for m in glob_matches}
    assert glob_by_uri[file_uri]["metadata"] == expected_file_meta
    assert "team=search" in glob_by_uri[file_uri]["tags"]

    batch_res = (
        await client.patch(
            "/api/v1/fs/attrs/metadata",
            json={
                "uri": [file_uri, foreign, root, missing, unindexed, "invalid"],
                "metadata": {"dept": "infra"},
                "mode": "replace",
            },
        )
    ).json()["result"]
    assert [item["uri"] for item in batch_res["items"]] == [file_uri, root, unindexed]
    assert [(item["uri"], item["error"]["code"]) for item in batch_res["failed"]] == [
        (foreign, "PERMISSION_DENIED"),
        (missing, "NOT_FOUND"),
        ("invalid", "INVALID_URI"),
    ]
    assert (
        await client.patch(
            "/api/v1/fs/attrs/metadata",
            json={"uri": file_uri, "metadata": {"big": "x" * 20_000}, "mode": "replace"},
        )
    ).status_code == 200
    iso_res = (
        await client.patch(
            "/api/v1/fs/attrs/metadata",
            json={"uri": [file_uri, root], "metadata": {"more": "y" * 20_000}, "mode": "merge"},
        )
    ).json()["result"]
    assert [item["uri"] for item in iso_res["items"]] == [root]
    assert [(item["uri"], item["error"]["code"]) for item in iso_res["failed"]] == [
        (file_uri, "INVALID_ARGUMENT")
    ]
    assert (
        await client.patch(
            "/api/v1/fs/attrs/metadata",
            json={"uri": root, "mode": "clear", "recursive": True},
        )
    ).status_code == 200
    for target in (file_uri, root):
        assert (await client.get("/api/v1/fs/attrs", params={"uri": target})).json()["result"][
            "attrs"
        ]["metadata"] == internal_expected
    for uri, owner in [(file_uri, ctx), (unindexed, ctx), (foreign, foreign_ctx)]:
        assert await service.viking_fs.read_file(uri, ctx=owner) == "original content"
