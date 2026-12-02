# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

"""Exercise downstream rate limits through the public retrieval endpoints."""

from unittest.mock import AsyncMock

import httpx
import pytest
import requests

from openviking.storage.viking_vector_index_backend import _SingleAccountBackend
from openviking_cli.utils.config.vectordb_config import VectorDBBackendConfig


@pytest.mark.parametrize(
    "config",
    [
        pytest.param({"backend": "http", "url": "http://vector.invalid"}, id="http"),
        pytest.param(
            {"backend": "vikingdb", "vikingdb": {"host": "http://vector.invalid"}}, id="private"
        ),
        pytest.param(
            {"backend": "volcengine", "volcengine": {"api_key": "key", "host": "vector.invalid"}},
            id="api-key",
        ),
        pytest.param(
            {
                "backend": "volcengine",
                "volcengine": {"ak": "ak", "sk": "sk", "region": "cn-beijing"},
            },
            id="ak-sk",
        ),
    ],
)
async def test_vector_backend_429_reaches_search_client(client, service, monkeypatch, config):
    meta = {
        "CollectionName": "context",
        "Fields": [{"FieldName": "content", "FieldType": "text"}],
        "FullText": [{"Field": "content"}],
    }
    limited_response = httpx.Response(429, text="busy")
    limit_metadata = True

    def provider_request(session, method, url, **kwargs):
        if "/data/search/" in url or limit_metadata:
            return limited_response
        if url.endswith("/ListVikingdbCollection"):
            return httpx.Response(200, json={"data": ["context"]})
        return httpx.Response(200, json={"Result": meta})

    monkeypatch.setattr(requests.Session, "request", provider_request)
    backend = _SingleAccountBackend(
        VectorDBBackendConfig(**config, dimension=service.viking_fs.query_embedder.get_dimension()),
        bound_account_id="default",
    )
    monkeypatch.setattr(
        service.viking_fs.vector_store, "get_account_backend", AsyncMock(return_value=backend)
    )

    async def check(endpoint, **options):
        response = await client.post(
            f"/api/v1/search/{endpoint}", json={"query": "OAuth", **options}
        )
        assert response.status_code == 429, response.text
        error = response.json()["error"]
        assert error["code"] == "RESOURCE_EXHAUSTED"
        assert error["details"]["upstream_status_code"] == 429

    try:
        if "api_key" not in config.get("volcengine", {}):
            # A cold collection lookup must not turn a rate limit into a missing collection.
            await check("find")
        limit_metadata = False
        await check("find")
        await check("search")
        await check("search", mode="context", quotas={"resources": 1})
        if config["backend"] != "http":
            await check("search", search_type="keywords")
    finally:
        await backend.close()
