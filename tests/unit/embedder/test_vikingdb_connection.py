"""Regression checks for configured VikingDB clients and wire responses."""

from types import SimpleNamespace

import httpx
import pytest

from openviking.models.embedder.vikingdb_embedders import (
    VikingDBDenseEmbedder,
    VikingDBHybridEmbedder,
    VikingDBSparseEmbedder,
)
from openviking_cli.utils.config.embedding_config import EmbeddingConfig


def test_account_embedding_uses_its_own_sts_token():
    from openviking.config.vector import resolve_effective_embedding

    cluster = EmbeddingConfig.model_validate(
        {
            "max_retries": 0,
            "dense": {
                "provider": "vikingdb",
                "model": "bge-m3",
                "dimension": 4,
                "ak": "cluster-ak",
                "sk": "cluster-sk",
                "session_token": "cluster-token",
                "region": "ap-southeast-1",
            },
        }
    )
    effective = resolve_effective_embedding(
        cluster,
        {
            "dense": {
                "model": "bge-m3",
                "dimension": 4,
                "credentials": [
                    {
                        "provider": "vikingdb",
                        "ak": "account-ak",
                        "sk": "account-sk",
                        "region": "ap-southeast-1",
                        "session_token": "account-token",
                        "host": "api-vikingdb.vikingdb.ap-southeast-1.bytepluses.com",
                    }
                ],
            }
        },
    )
    embedder = provider_embedder(effective.get_embedder())
    request = embedder.client.prepare_request("POST", "/api/vikingdb/embedding", data={})
    assert request.headers["X-Security-Token"] == "account-token"
    assert request.host == "api-vikingdb.vikingdb.ap-southeast-1.bytepluses.com"


def provider_embedder(embedder):
    while hasattr(embedder, "inner"):
        embedder = embedder.inner
    return embedder


def configured_embedder(mode="dense", **overrides):
    model = {
        "provider": "vikingdb",
        "model": "bge-m3",
        "input": "text",
        "dimension": 4,
        "ak": "test-ak",
        "sk": "test-sk",
        "session_token": "test-sts-token",
        "region": "ap-southeast-1",
        "host": "api-vikingdb.vikingdb.ap-southeast-1.bytepluses.com",
        **overrides,
    }
    return provider_embedder(
        EmbeddingConfig.model_validate({"max_retries": 0, mode: model}).get_embedder()
    )


@pytest.mark.parametrize("mode", ["dense", "sparse", "hybrid"])
def test_configuration_builds_vikingdb_client_with_matching_sts_token(mode):
    embedder = configured_embedder(mode)
    request = embedder.client.prepare_request("POST", "/api/vikingdb/embedding", data={})
    assert request.headers["X-Security-Token"] == "test-sts-token"
    assert request.host == "api-vikingdb.vikingdb.ap-southeast-1.bytepluses.com"
    if mode != "sparse":
        assert embedder.embedding_type == "text"


@pytest.mark.parametrize("field", ["dense", "dense_embedding"])
def test_dense_embedder_reads_provider_vector_field(monkeypatch, field):
    embedder = configured_embedder()
    vector = [1.0, 0.0, 0.0, 0.0]
    monkeypatch.setattr(
        embedder.client._client,
        "request",
        lambda **kwargs: SimpleNamespace(
            status_code=200, json=lambda: {"result": {"data": [{field: vector}]}}
        ),
    )
    assert embedder.embed("test document").dense_vector == vector


@pytest.mark.parametrize("field", ["dense", "dense_embedding"])
def test_hybrid_sync_embedder_reads_both_dense_vector_fields(monkeypatch, field):
    embedder = configured_embedder("hybrid")
    vector = [1.0, 0.0, 0.0, 0.0]
    monkeypatch.setattr(
        embedder.client._client,
        "request",
        lambda **kwargs: SimpleNamespace(
            status_code=200,
            json=lambda: {"result": {"data": [{field: vector, "sparse": {}}]}},
        ),
    )
    assert embedder.embed("test document").dense_vector == vector


@pytest.mark.asyncio
@pytest.mark.parametrize("field", ["dense", "dense_embedding"])
async def test_async_embedding_signs_sts_and_reads_provider_vector_field(monkeypatch, field):
    # Omit the host to exercise the resolved endpoint used by asynchronous calls.
    embedder = VikingDBDenseEmbedder(
        "bge-m3",
        ak="test-ak",
        sk="test-sk",
        region="ap-southeast-1",
        dimension=4,
        session_token="test-sts-token",
    )
    vector = [1.0, 0.0, 0.0, 0.0]

    def handler(request):
        assert request.url.host == embedder.client.host
        assert request.headers["X-Security-Token"] == "test-sts-token"
        return httpx.Response(200, json={"result": {"data": [{field: vector}]}})

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        monkeypatch.setattr(
            embedder, "_async_client_cache", SimpleNamespace(get=lambda factory: client)
        )
        assert (await embedder.embed_async("test document")).dense_vector == vector


@pytest.mark.asyncio
@pytest.mark.parametrize("provider", [VikingDBSparseEmbedder, VikingDBHybridEmbedder])
@pytest.mark.parametrize(
    ("items", "expected"),
    [
        ([{"index": 0, "value": 0.8}, {"index": 1, "value": 0.4}], {"0": 0.8, "1": 0.4}),
        ([{"key": 2, "weight": 0.0}], {"2": 0.0}),
        ([{"key": 0, "index": 3, "value": 0.0, "score": 0.5}], {"0": 0.0}),
        ([{"key": None, "index": 4, "value": None, "weight": 0.5}], {"4": 0.5}),
        ([{"index": "", "token": 5, "weight": "", "score": 0.3}], {"5": 0.3}),
        ({"0": 0.8, "1": 0.0}, {"0": 0.8, "1": 0.0}),
    ],
)
async def test_async_sparse_embedding_preserves_zero(monkeypatch, provider, items, expected):
    def handler(request):
        return httpx.Response(200, json={"result": {"data": [{"sparse_embedding": items}]}})

    embedder = provider(model_name="test", ak="test", sk="test")
    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        monkeypatch.setattr(embedder._async_client_cache, "get", lambda factory: client)
        result = await embedder.embed_async("hello")

    assert result.sparse_vector == expected


def test_credential_override_does_not_inherit_another_credentials_sts_token():
    # The second credential changes AK/SK and must not carry the first pair's token.
    embedder = configured_embedder(
        credentials=[
            {"id": "parent"},
            {"id": "other", "ak": "other-ak", "sk": "other-sk"},
        ]
    )
    candidates = [provider_embedder(candidate) for candidate in embedder._embedders]
    assert candidates[0].client.session_token == "test-sts-token"
    assert candidates[1].client.session_token == ""


@pytest.mark.parametrize("token", [None, ""])
def test_explicit_sts_token_clear_does_not_reinherit_parent(token):
    embedder = configured_embedder(credentials=[{"session_token": token}])
    assert embedder.client.session_token == ""


def test_account_embedding_binding_does_not_keep_cluster_session_token():
    from openviking.config.vector import resolve_effective_embedding

    cluster = EmbeddingConfig.model_validate(
        {
            "dense": {
                "provider": "vikingdb",
                "model": "bge-m3",
                "dimension": 1024,
                "ak": "cluster-ak",
                "sk": "cluster-sk",
                "session_token": "cluster-token",
                "region": "ap-southeast-1",
            },
        }
    )
    effective = resolve_effective_embedding(
        cluster,
        {
            "dense": {
                "model": "bge-m3",
                "dimension": 1024,
                "credentials": [
                    {
                        "provider": "vikingdb",
                        "ak": "account-ak",
                        "sk": "account-sk",
                        "region": "ap-southeast-1",
                    }
                ],
            },
        },
    )
    assert effective.dense.session_token is None
    assert effective.dense.credentials[0].session_token is None
