# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Shared namespace restrictions and generation-input checkpoint fences."""

from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from openviking.service.index_repair_fingerprints import generation_contract
from openviking.service.index_repair_policy import require_repair_scope
from openviking.service.index_repair_store import RepairBlocked
from openviking_cli.utils.config.open_viking_config import (
    OpenVikingConfig,
    OpenVikingConfigSingleton,
)
from openviking_cli.utils.config.vlm_config import VLMConfig


@pytest.mark.parametrize(
    "uri,reason",
    [
        ("viking://system/memory/memory_templates/custom/a.md", "namespace_file_only"),
        ("viking://user/owner/privacy/a.md", "namespace_not_indexed"),
        ("viking://resources/.abstract.md", "internal_source"),
        ("viking://_system/index_repair/a", "namespace_not_indexed"),
    ],
)
def test_shared_repair_policy_rejects_nonindexed_and_internal_sources(uri, reason):
    with pytest.raises(RepairBlocked, match=reason):
        require_repair_scope(uri)


@pytest.mark.parametrize("section", ["image", "audio", "video", "code"])
async def test_preprocessing_change_invalidates_generation_contract(monkeypatch, section):
    config = OpenVikingConfig()
    monkeypatch.setattr(OpenVikingConfigSingleton, "_instance", config)
    resolver = SimpleNamespace(
        effective_vlm_config=AsyncMock(
            return_value=VLMConfig(model="test", provider="openai", api_key="private-secret")
        )
    )
    original = await generation_contract(resolver, None, "tenant")
    settings = getattr(config, section)
    if section == "code":
        settings.max_token_limit += 1
    else:
        settings.max_content_length += 1
    assert await generation_contract(resolver, None, "tenant") != original
    assert len(original) == 64
    assert "private-secret" not in original


async def test_collection_change_invalidates_contract_at_equal_model_and_dimension():
    from openviking.config.vector import VectorRuntimeSettings
    from openviking.storage.viking_fs._repair import _RepairMixin
    from openviking_cli.utils.config.embedding_config import EmbeddingConfig, EmbeddingModelConfig
    from openviking_cli.utils.config.vectordb_config import VectorDBBackendConfig

    embedding = EmbeddingConfig(
        dense=EmbeddingModelConfig(model="same-model", provider="openai", api_key="private-secret")
    )
    vectordb = VectorDBBackendConfig(name="original-collection", dimension=3)
    settings = VectorRuntimeSettings(embedding, vectordb, "same-model-profile", False)
    fs = _RepairMixin()
    fs._vector_config_resolver = SimpleNamespace(resolve=AsyncMock(return_value=settings))
    original = await fs.index_repair_vector_contract("tenant")
    vectordb.name = "replacement-collection"
    changed = await fs.index_repair_vector_contract("tenant")
    assert original["embedding_profile"] == changed["embedding_profile"]
    assert original["dimension"] == changed["dimension"]
    assert original["collection_contract"] != changed["collection_contract"]
    assert "private-secret" not in str(original)
