# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""VikingDB scores must remain attached to their input documents."""

from unittest.mock import Mock, patch

import pytest

from openviking.models.rerank.volcengine_rerank import RerankClient


@pytest.fixture
def client():
    return RerankClient(ak="test-ak", sk="test-sk")


def rerank(client, data, documents=None):
    response = Mock(status_code=200)
    response.json.return_value = {"result": {"data": data}}
    with patch.object(client, "_client") as transport:
        transport.do_req.return_value = response
        return client.rerank_batch("query", documents or ["doc A", "doc B", "doc C"])


@pytest.mark.parametrize("order", [(0, 1, 2), (1, 0, 2), (2, 1, 0)])
def test_response_order_does_not_change_document_scores(client, order):
    expected = [0.2, 0.9, 0.6]
    data = [{"id": index, "score": expected[index]} for index in order]
    assert rerank(client, data) == expected


def test_numeric_string_ids_preserve_document_scores(client):
    assert rerank(
        client, [{"id": "2", "score": 0.6}, {"id": "0", "score": 0.2}, {"id": "1", "score": 0.9}]
    ) == [0.2, 0.9, 0.6]


@pytest.mark.parametrize("bad_id", [None, -1, 3, 0.5, True, "not-an-id"])
def test_invalid_document_id_fails_batch(client, bad_id):
    assert (
        rerank(
            client, [{"id": bad_id, "score": 0.2}, {"id": 1, "score": 0.9}, {"id": 2, "score": 0.6}]
        )
        is None
    )


def test_missing_document_id_fails_batch(client):
    assert (
        rerank(client, [{"score": 0.2}, {"id": 1, "score": 0.9}, {"id": 2, "score": 0.6}]) is None
    )


def test_duplicate_id_cannot_hide_a_missing_document(client):
    assert (
        rerank(client, [{"id": 0, "score": 0.2}, {"id": 0, "score": 0.9}, {"id": 2, "score": 0.6}])
        is None
    )


def test_incomplete_response_fails_batch(client):
    assert rerank(client, [{"id": 0, "score": 0.2}, {"id": 2, "score": 0.6}]) is None


@pytest.mark.parametrize("score", [float("nan"), float("inf"), -float("inf"), None])
def test_invalid_score_fails_batch(client, score):
    assert (
        rerank(
            client, [{"id": 0, "score": score}, {"id": 1, "score": 0.9}, {"id": 2, "score": 0.6}]
        )
        is None
    )


@pytest.mark.parametrize("data", [None, {}, ["bad-item", {}, {}]])
def test_malformed_results_fail_batch(client, data):
    assert rerank(client, data) is None


def test_empty_input_does_not_call_provider(client):
    with patch.object(client, "_client") as transport:
        assert client.rerank_batch("query", []) == []
    transport.do_req.assert_not_called()


def test_from_config_passes_region_for_byteplus():
    from openviking_cli.utils.config.rerank_config import RerankConfig

    config = RerankConfig(
        ak="test-ak",
        sk="test-sk",
        host="api-vikingdb.vikingdb.ap-southeast-1.bytepluses.com",
        region="ap-southeast-1",
    )
    client = RerankClient.from_config(config)

    assert client.region == "ap-southeast-1"
    assert client._client.region == "ap-southeast-1"
    assert client._client.host == "api-vikingdb.vikingdb.ap-southeast-1.bytepluses.com"


def test_from_config_resolves_default_host_from_region():
    from openviking_cli.utils.config.rerank_config import RerankConfig

    config = RerankConfig(ak="test-ak", sk="test-sk")
    client = RerankClient.from_config(config)

    assert client.region == "cn-beijing"
    assert client._client.host == "api-vikingdb.vikingdb.cn-beijing.volces.com"


@pytest.fixture
def knowledge_client():
    from openviking_cli.utils.config.rerank_config import RerankConfig

    config = RerankConfig(provider="vikingdb_knowledge", ak="test-ak", sk="test-sk")
    client = RerankClient.from_config(config)
    assert client is not None
    return client


def test_knowledge_base_rerank_preserves_input_order(knowledge_client):
    client = knowledge_client
    response = Mock(status_code=200)
    response.json.return_value = {"code": 0, "data": {"scores": [0.2, 0.9], "token_usage": 12}}
    with patch.object(client._client, "do_req", return_value=response) as send:
        assert client.rerank_batch("question", ["A", "B"]) == [0.2, 0.9]
    send.assert_called_once_with(
        "POST",
        "/api/knowledge/service/rerank",
        req_body={
            "rerank_model": "doubao-seed-rerank",
            "datas": [{"query": "question", "content": doc} for doc in ["A", "B"]],
        },
    )
    method, path = send.call_args.args
    signed = client._client.prepare_request(method, path, data=send.call_args.kwargs["req_body"])
    assert signed.host == "api-knowledgebase.mlp.cn-beijing.volces.com"
    assert "/cn-beijing/air/request" in signed.headers["Authorization"]


@pytest.mark.parametrize("scores", [[0.5], [0.1, float("nan")], [True, 0.5]])
def test_knowledge_base_rejects_invalid_scores(knowledge_client, scores):
    client = knowledge_client
    response = Mock(status_code=200)
    response.json.return_value = {"code": 0, "data": {"scores": scores}}
    with patch.object(client._client, "do_req", return_value=response):
        assert client.rerank_batch("question", ["A", "B"]) is None
