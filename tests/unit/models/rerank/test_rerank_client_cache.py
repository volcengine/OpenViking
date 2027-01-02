# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Tests for sharing rerank clients in RerankClient.from_config."""

from unittest.mock import MagicMock, patch
from uuid import uuid4

from openviking.models.rerank import RerankClient
from openviking_cli.utils.config.rerank_config import RerankConfig


def _jev_config(**overrides) -> RerankConfig:
    values = {
        "provider": "jev",
        "api_key": f"test-key-{uuid4().hex}",
        "model": "jev-latest",
    }
    values.update(overrides)
    return RerankConfig(**values)


class TestRerankClientCache:
    @patch("openviking.models.rerank.jev_rerank.httpx.Client")
    def test_reuses_client_for_equal_configs(self, mock_client_class):
        mock_client_class.side_effect = lambda *args, **kwargs: MagicMock()
        config = _jev_config()

        first = RerankClient.from_config(config)
        second = RerankClient.from_config(_jev_config(api_key=config.api_key, model=config.model))

        assert first is second
        mock_client_class.assert_called_once()

    @patch("openviking.models.rerank.jev_rerank.httpx.Client")
    def test_keeps_client_for_non_client_config_changes(self, mock_client_class):
        mock_client_class.side_effect = lambda *args, **kwargs: MagicMock()
        config = _jev_config()

        first = RerankClient.from_config(config)
        retuned = RerankClient.from_config(
            _jev_config(
                api_key=config.api_key,
                model=config.model,
                threshold=0.5,
                max_input_tokens=512,
            )
        )
        new_timeout = RerankClient.from_config(
            _jev_config(api_key=config.api_key, model=config.model, timeout=60.0)
        )

        assert retuned is first
        assert new_timeout is not first
        assert mock_client_class.call_count == 2

    @patch("openviking.models.rerank.jev_rerank.httpx.Client")
    def test_retrievers_with_equal_configs_share_client(self, mock_client_class):
        from openviking.retrieve.hierarchical_retriever import HierarchicalRetriever

        mock_client_class.side_effect = lambda *args, **kwargs: MagicMock()
        config = _jev_config()

        first = HierarchicalRetriever(storage=MagicMock(), rerank_config=config)
        second = HierarchicalRetriever(
            storage=MagicMock(),
            rerank_config=_jev_config(api_key=config.api_key, model=config.model),
        )

        assert first._rerank_client is second._rerank_client
        mock_client_class.assert_called_once()
