# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Focused tests for model status observability."""

from openviking.storage.observers.models_observer import ModelsObserver


class _ConfiguredVLM:
    model = "astron-code-latest"
    provider = "litellm"

    def get_token_usage(self):
        return {"usage_by_model": {}}


class _ConfiguredVLMWithUnavailableUsage(_ConfiguredVLM):
    def get_token_usage(self):
        raise RuntimeError("usage backend unavailable")


class _ConfiguredEmbedding:
    configured_models = (
        ("doubao-embedding-vision-251215", "volcengine"),
        ("doubao-embedding-sparse-250615", "volcengine"),
    )

    def get_token_usage(self):
        return {"usage_by_model": {}}


class _EmbeddingWithUsage(_ConfiguredEmbedding):
    def get_token_usage(self):
        return {
            "usage_by_model": {
                "used-model": {
                    "usage_by_provider": {
                        "runtime-provider": {
                            "call_count": 1,
                            "prompt_tokens": 2,
                            "completion_tokens": 0,
                            "total_tokens": 2,
                            "last_updated": "now",
                        }
                    }
                }
            }
        }


def test_configured_vlm_is_visible_before_usage_is_recorded():
    status = ModelsObserver(vlm_instance=_ConfiguredVLM()).get_status_table()

    assert "VLM Models:" in status
    assert "astron-code-latest" in status
    assert "litellm" in status
    assert "configured" in status


def test_configured_vlm_is_visible_when_usage_lookup_fails():
    status = ModelsObserver(vlm_instance=_ConfiguredVLMWithUnavailableUsage()).get_status_table()

    assert "VLM Models:" in status
    assert "astron-code-latest" in status


def test_embedding_usage_takes_precedence_over_configured_models():
    observer = ModelsObserver(embedding_instance=_EmbeddingWithUsage())

    table = observer.get_status_table()
    json_status = observer.get_status_json()

    assert "used-model" in table
    assert "doubao-embedding-vision-251215" not in table
    assert "doubao-embedding-sparse-250615" not in table
    assert [row["Model"] for row in json_status["embedding"]] == ["used-model"]
