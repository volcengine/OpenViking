# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

from unittest.mock import AsyncMock

import httpx
import pytest

from openviking.server.auth import get_request_context
from openviking.server.identity import RequestContext, Role
from openviking.storage.vector_ids import vector_record_id
from openviking_cli.session.user_id import UserIdentifier


@pytest.mark.parametrize("raw", [False, True])
@pytest.mark.parametrize("with_meta", [False, True])
async def test_read_index_abstract_preserves_stored_value(
    client, service, monkeypatch, raw, with_meta
):
    ctx = RequestContext(user=service.user, role=Role.ROOT)
    vector_store = service.viking_fs._get_vector_store()
    stored = '摘要\n<!-- MEMORY_FIELDS {"keep":"stored"} -->'
    index_read = AsyncMock()
    live_read = AsyncMock(side_effect=AssertionError("abstract must not execute a live tool"))
    visible_read = AsyncMock(side_effect=AssertionError("abstract must not sanitize the body"))
    monkeypatch.setattr(vector_store, "get_strict", index_read)
    monkeypatch.setattr(service.mcps, "read_live_context", live_read)
    monkeypatch.setattr(service.fs, "_make_content_visible", visible_read)

    # A new body can be stored while the index still contains the previous abstract.
    for uri in (
        "viking://user/test_user/memories/notes/private.md",
        "viking://resources/wiki/report.pdf",
    ):
        await service.viking_fs.write_file(uri, "new file body", ctx=ctx)
        info = await service.viking_fs.stat_raw(uri, ctx=ctx, refresh=True)
        file_meta = {"timestamp_version": info["timestamp_version"]}
        for abstract in (stored, ""):
            index_read.return_value = [{"uri": uri, "level": 2, "abstract": abstract}]
            response = await client.get(
                "/api/v1/content/read",
                params={"uri": uri, "field": "abstract", "raw": raw, "with_meta": with_meta},
            )
            assert response.status_code == 200, response.text
            assert response.json()["result"] == abstract
            assert response.json()["meta"] == (file_meta if with_meta else None)
            args = index_read.await_args
            assert args.args == ([vector_record_id(ctx.account_id, uri, level=2)],)
            assert args.kwargs["ctx"].account_id == ctx.account_id
    live_read.assert_not_awaited()
    visible_read.assert_not_awaited()


async def test_read_index_abstract_errors(client, app, service, monkeypatch):
    ctx = RequestContext(user=service.user, role=Role.ROOT)
    uri = "viking://resources/wiki/page.md"
    await service.viking_fs.write_file(uri, "file body", ctx=ctx)
    index_read = AsyncMock(return_value=[])
    monkeypatch.setattr(service.viking_fs._get_vector_store(), "get_strict", index_read)

    response = await client.get("/api/v1/content/read", params={"uri": uri, "field": "abstract"})
    assert response.status_code == 404, response.text
    assert response.json()["error"]["code"] == "NOT_FOUND"
    assert "not have been indexed yet" in response.json()["error"]["details"]["reason"]

    index_read.reset_mock()
    for target in (
        "viking://resources/wiki",
        "viking://resources/wiki/.abstract.md",
        "viking://resources/wiki/.overview.md",
    ):
        response = await client.get(
            "/api/v1/content/read", params={"uri": target, "field": "abstract"}
        )
        assert response.status_code == 400, response.text
        assert response.json()["error"]["code"] == "INVALID_ARGUMENT"
    for options in (
        {"offset": 1},
        {"limit": 1},
        {"offset": 1, "with_meta": True},
        {"field": "unknown"},
    ):
        response = await client.get(
            "/api/v1/content/read", params={"uri": uri, "field": "abstract"} | options
        )
        assert response.status_code == 400, response.text
        assert response.json()["error"]["code"] == "INVALID_ARGUMENT"
    # Directory authorization may read L0 ACL records, but must not read this L2 abstract.
    l2_id = vector_record_id(ctx.account_id, uri, level=2)
    assert all(l2_id not in call.args[0] for call in index_read.await_args_list)

    index_read.side_effect = RuntimeError("vector storage unavailable")
    transport = httpx.ASGITransport(app=app, raise_app_exceptions=False)
    async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as requester:
        response = await requester.get(
            "/api/v1/content/read", params={"uri": uri, "field": "abstract"}
        )
    assert response.status_code == 500


async def test_read_index_abstract_respects_namespace_permissions(
    client, app, service, monkeypatch
):
    uri = "viking://user/alice/memories/private.md"
    index_read = AsyncMock(return_value=[])
    monkeypatch.setattr(service.viking_fs._get_vector_store(), "get_strict", index_read)
    caller = RequestContext(user=UserIdentifier(service.user.account_id, "bob"), role=Role.USER)
    app.dependency_overrides[get_request_context] = lambda: caller
    response = await client.get("/api/v1/content/read", params={"uri": uri, "field": "abstract"})
    assert response.status_code == 403, response.text
    assert response.json()["error"]["code"] == "PERMISSION_DENIED"
    l2_id = vector_record_id(caller.account_id, uri, level=2)
    assert all(l2_id not in call.args[0] for call in index_read.await_args_list)
