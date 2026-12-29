# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
import base64
import json

import httpx
import pytest

from openviking.server.identity import RequestContext, Role
from openviking.storage.http_live_context_mount_store import HTTPLiveContextMountStore
from openviking.storage.live_context_mount_store import (
    LiveContextMountRecord,
    SQLiteLiveContextMountStore,
    create_live_context_mount_store,
)
from openviking_cli.exceptions import OpenVikingError
from openviking_cli.session.user_id import UserIdentifier
from openviking_cli.utils.config.storage_config import StorageConfig


def storage(tmp_path, provider):
    params = {"encryption_key": base64.urlsafe_b64encode(bytes(range(32))).decode()}
    if provider == "http":
        params.update(base_url="https://store.example", token="test-token")
    return StorageConfig.model_validate(
        {
            "workspace": str(tmp_path),
            **({"meta_store": {"provider": provider, "params": params}} if provider else {}),
        }
    )


@pytest.mark.parametrize("provider", [None, "sqlite"])
def test_default_mount_store_is_local(tmp_path, provider):
    assert isinstance(create_live_context_mount_store(storage(tmp_path, provider)), SQLiteLiveContextMountStore)
    assert not list(tmp_path.rglob("*.db"))


async def test_http_mount_records_round_trip(tmp_path):
    ctx = RequestContext(user=UserIdentifier("logical", "alice"), role=Role.ROOT)
    store = create_live_context_mount_store(storage(tmp_path, "http"))
    assert isinstance(store, HTTPLiveContextMountStore)
    record = LiveContextMountRecord(
        "viking://resources/测试.md",
        "server",
        "tool",
        "viking://agent/tools/server/tool",
        "v1",
        '{"private":"hello"}',
        '{"title":"secret"}',
        "time",
        None,
    )
    saved = None

    def respond(req):
        nonlocal saved
        assert req.headers["Authorization"] == "Bearer test-token"
        op = req.url.path.removeprefix("/api/v1/inner/live-context-mounts/")
        body = json.loads(req.content)
        assert body["account_id"] == "logical" and "service_name" not in body
        result = None
        if op in ("upsert", "restore-snapshot"):
            saved = body["record"] if op == "upsert" else body["records"][0]
            assert "hello" not in saved["args_json"] and "secret" not in saved["data"]
        elif op == "remove":
            assert body["recursive"] is False
            saved = None
        elif op == "get":
            result = saved
        elif op in ("list", "snapshot"):
            if op == "list":
                assert body["tools_roots"] == ["viking://agent/tools"]
            result = [saved] if saved else []
        else:
            pytest.fail(op)
        return httpx.Response(200, json={"result": result})

    store._client._transport = httpx.MockTransport(respond)
    await store.load()
    try:
        assert await store.get(record.node_uri, ctx) is None
        await store.upsert(record, ctx)
        assert await store.get(record.node_uri, ctx) == record
        assert await store.list(ctx, tools_roots=("viking://agent/tools",)) == [record]
        before = await store.snapshot(ctx)
        await store.remove(record.node_uri, ctx, recursive=False)
        assert await store.snapshot(ctx) == []
        await store.restore_snapshot(before, ["resources"], ctx)
        assert await store.snapshot(ctx) == [record]
    finally:
        await store.close()
    assert not list(tmp_path.rglob("*.db"))


async def test_lost_write_response_requires_reconciliation(tmp_path):
    ctx = RequestContext(user=UserIdentifier("logical", "alice"), role=Role.ROOT)
    store = create_live_context_mount_store(storage(tmp_path, "http"))
    attempts = []

    def lose_response(req):
        attempts.append(req.url.path)
        raise httpx.ReadTimeout("response lost", request=req)

    store._client._transport = httpx.MockTransport(lose_response)
    with pytest.raises(OpenVikingError, match="outcome unknown") as error:
        await store.remove("viking://resources/x.md", ctx, recursive=False)
    assert error.value.details["reconciliation_required"]
    assert error.value.details["node_uri"] == "viking://resources/x.md"
    assert len(attempts) == 1
    assert not list(tmp_path.rglob("*.db"))
