# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Tests for the VolcEngine Ark runtime import guidance."""

import sys

import pytest

from openviking.models.vlm.backends.volcengine_vlm import VolcEngineVLM


def _volcengine_vlm() -> VolcEngineVLM:
    return VolcEngineVLM(
        {
            "api_key": "test-key",
            "api_base": "https://ark.example.test/api/v3",
            "model": "test-model",
        }
    )


@pytest.mark.parametrize("client_getter", ["get_client", "get_async_client"])
def test_missing_ark_runtime_recommends_distribution_package(monkeypatch, client_getter):
    monkeypatch.setitem(sys.modules, "volcenginesdkarkruntime", None)

    with pytest.raises(ImportError) as exc_info:
        getattr(_volcengine_vlm(), client_getter)()

    message = str(exc_info.value)
    assert "pip install volcengine-ark-runtime" in message
    assert "pip install volcenginesdkarkruntime" not in message
