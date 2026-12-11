# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Shared HTTP failures and the Compile client's own pagination contract."""

import json
from contextlib import aclosing

import httpx
import pytest

from openviking.storage.internal_http import InternalServiceError
from openviking.storage.task_service import HTTPTaskService
from openviking.storage.task_service.compile import HTTPCompileStore
from openviking_cli.utils.config.http_store_config import HTTPStoreConfig


@pytest.fixture
async def client():
    clients = []

    def build(handler):
        endpoint = HTTPStoreConfig(base_url="https://task.internal", token="task-token")
        store = HTTPCompileStore(HTTPTaskService(endpoint, transport=httpx.MockTransport(handler)))
        clients.append(store)
        return store

    yield build
    for store in clients:
        await store.close()


async def test_compile_scan_follows_keyset_pages_across_accounts(client):
    record = {"execution_context": {"owner_user_id": "owner"}}
    first = [("a", f"config{i:03}", record) for i in range(128)]
    last = [("b", "config000", record)]
    pages = {None: first, ("a", "config127", "owner"): last}
    requests = []

    def handle(request):
        assert request.headers["authorization"] == "Bearer task-token"
        assert "x-api-key" not in request.headers
        assert request.url.path == "/api/v1/inner/tasks/compile/configs/list"
        body = json.loads(request.content)
        requests.append(body)
        cursor = tuple(body["after_key"]) if body["after_key"] is not None else None
        return httpx.Response(200, json={"result": pages[cursor]})

    store = client(handle)
    await store.load()
    async with aclosing(store.list_configs(auto_update=True)) as scan:
        assert [await anext(scan) for _ in range(128)] == first
        assert len(requests) == 1
        assert [row async for row in scan] == last
    assert len(requests) == 2


@pytest.mark.parametrize("failure", ["invalid_service_token", "transport_error"])
async def test_service_failure_does_not_retry_or_leak_tokens(client, failure):
    calls = []

    def handle(request):
        calls.append(request.url.path)
        if failure == "transport_error":
            raise httpx.ReadTimeout("task-token")
        return httpx.Response(
            401, json={"error": {"code": "invalid_service_token", "message": "task-token"}}
        )

    store = client(handle)
    with pytest.raises(InternalServiceError) as caught:
        await store.delete_config("a", "u")
    assert (caught.value.code, caught.value.outcome_unknown) == (
        failure,
        failure == "transport_error",
    )
    assert "task-token" not in str(caught.value)
    assert calls == ["/api/v1/inner/tasks/compile/configs/cleanup"]
