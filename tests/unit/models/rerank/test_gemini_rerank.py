# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Tests for the Gemini Decisions API rerank client."""

from unittest.mock import patch

import httpx
import pytest

from openviking.models.rerank import GeminiRerankClient, RerankClient
from openviking_cli.utils.config.rerank_config import RerankConfig

DECISIONS_URL = "https://generativelanguage.googleapis.com/v1beta/decisions"


def _response(payload: dict, status: int = 200):
    request = httpx.Request("POST", DECISIONS_URL)
    return httpx.Response(status, json=payload, request=request)


def _decision_payload(scores: list[float]) -> dict:
    return {
        "answers": {
            f"relevance_{index}": {
                "type": "noul",
                "noul": score,
                "confidence": max(score, 1 - score),
            }
            for index, score in enumerate(scores)
        },
        "usage": {"total_input_tokens": 120, "total_output_tokens": 0, "total_tokens": 120},
    }


@patch("openviking.models.rerank.gemini_rerank.httpx.Client")
def test_scores_each_candidate_with_one_noul_question(mock_client_class):
    post = mock_client_class.return_value.post
    post.return_value = _response(_decision_payload([0.92, 0.03, 0.41]))

    client = GeminiRerankClient(api_key="test-key")
    scores = client.rerank_batch("What is UCW?", ["doc A", "doc B", "doc C"])

    assert scores == [0.92, 0.03, 0.41]
    assert mock_client_class.call_args.kwargs["headers"]["x-goog-api-key"] == "test-key"
    url, body = post.call_args.args[0], post.call_args.kwargs["json"]
    assert url == DECISIONS_URL
    assert body["model"] == "gemini-decision-1"
    assert "What is UCW?" in body["input"]
    assert list(body["questions"]) == ["relevance_0", "relevance_1", "relevance_2"]
    for document, question in zip(
        ["doc A", "doc B", "doc C"], body["questions"].values(), strict=True
    ):
        assert question["type"] == "noul"
        assert document in question["instructions"]
        assert set(question["criteria"]) == {"true_description", "false_description"}


@patch("openviking.models.rerank.gemini_rerank.httpx.Client")
def test_scores_follow_question_keys_not_response_order(mock_client_class):
    payload = _decision_payload([0.8, 0.1])
    payload["answers"] = dict(reversed(list(payload["answers"].items())))
    mock_client_class.return_value.post.return_value = _response(payload)

    assert GeminiRerankClient(api_key="k").rerank_batch("q", ["a", "b"]) == [0.8, 0.1]


@patch("openviking.models.rerank.gemini_rerank.httpx.Client")
def test_empty_documents_skip_the_api(mock_client_class):
    assert GeminiRerankClient(api_key="k").rerank_batch("q", []) == []
    mock_client_class.return_value.post.assert_not_called()


@pytest.mark.parametrize(
    "payload",
    [
        {"answers": {}, "prompt_feedback": {"block_reason": "safety"}},
        {"answers": {"relevance_0": {"type": "noul", "noul": 0.9}}},
        {
            "answers": {
                "relevance_0": {"type": "noul", "noul": 1.5},
                "relevance_1": {"type": "noul", "noul": 0.2},
            }
        },
    ],
    ids=["blocked-input", "missing-answer", "out-of-range"],
)
@patch("openviking.models.rerank.gemini_rerank.httpx.Client")
def test_unusable_answers_fall_back_to_vector_scores(mock_client_class, payload):
    mock_client_class.return_value.post.return_value = _response(payload)

    assert GeminiRerankClient(api_key="k").rerank_batch("q", ["a", "b"]) is None


@patch("openviking.models.rerank.gemini_rerank.httpx.Client")
def test_http_error_falls_back_to_vector_scores(mock_client_class):
    mock_client_class.return_value.post.return_value = _response({"error": {"code": 429}}, 429)

    assert GeminiRerankClient(api_key="k").rerank_batch("q", ["a"]) is None


@patch("openviking.models.rerank.gemini_rerank.httpx.Client")
def test_records_reported_token_usage(mock_client_class):
    mock_client_class.return_value.post.return_value = _response(_decision_payload([0.5]))
    client = GeminiRerankClient(api_key="k")

    with patch.object(client, "update_token_usage") as update:
        client.rerank_batch("q", ["a"])

    assert update.call_args.kwargs["provider"] == "gemini"
    assert update.call_args.kwargs["model_name"] == "gemini-decision-1"
    assert update.call_args.kwargs["prompt_tokens"] == 120
    assert update.call_args.kwargs["completion_tokens"] == 0


@patch("openviking.models.rerank.gemini_rerank.httpx.Client")
def test_factory_builds_gemini_client_from_config(mock_client_class):
    config = RerankConfig(
        provider="gemini",
        api_key="k",
        api_base="https://proxy.example.com/v1beta/",
        model="gemini-decision-2",
        timeout=5,
    )

    client = RerankClient.from_config(config)

    assert isinstance(client, GeminiRerankClient)
    assert client.api_url == "https://proxy.example.com/v1beta/decisions"
    assert client.model_name == "gemini-decision-2"
    assert mock_client_class.call_args.kwargs["timeout"] == 5


def test_config_detects_gemini_from_api_base():
    config = RerankConfig(api_key="k", api_base="https://generativelanguage.googleapis.com/v1beta")

    assert config._effective_provider() == "gemini"
    assert config.is_available()


def test_config_requires_api_key_for_gemini():
    with pytest.raises(ValueError, match="Gemini rerank provider requires 'api_key'"):
        RerankConfig(provider="gemini")
