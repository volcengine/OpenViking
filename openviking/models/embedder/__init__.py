# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""
OpenViking Embedder Module

Provides three embedder abstractions:
- DenseEmbedderBase: Returns dense vectors
- SparseEmbedderBase: Returns sparse vectors
- HybridEmbedderBase: Returns both dense and sparse vectors

Supported providers:
- OpenAI: Dense only
- Volcengine: Dense, Sparse, Hybrid
- Jina AI: Dense only
- Voyage AI: Dense only
- Cohere: Dense only
- Google Gemini: Dense only
- LiteLLM: Dense only (bridges to OpenRouter, Ollama, vLLM, and many others)
"""

from openviking.models.embedder.base import (
    AllCredentialsFailedError,
    CompositeHybridEmbedder,
    DenseEmbedderBase,
    EmbedderBase,
    EmbedResult,
    FailoverEmbedder,
    HybridEmbedderBase,
    SparseEmbedderBase,
)
from openviking.models.embedder.cohere_embedders import CohereDenseEmbedder
from openviking.models.embedder.dashscope_embedders import DashScopeDenseEmbedder
from openviking.models.embedder.jina_embedders import JinaDenseEmbedder
from openviking.models.embedder.local_embedders import LocalDenseEmbedder

try:
    from openviking.models.embedder.litellm_embedders import LiteLLMDenseEmbedder
except ImportError:
    LiteLLMDenseEmbedder = None  # litellm not installed
from openviking.models.embedder.minimax_embedders import MinimaxDenseEmbedder
from openviking.models.embedder.openai_embedders import OpenAIDenseEmbedder
from openviking.models.embedder.retry_embedder import RetryEmbedder
from openviking.models.embedder.vikingdb_embedders import (
    VikingDBDenseEmbedder,
    VikingDBHybridEmbedder,
    VikingDBSparseEmbedder,
)
from openviking.models.embedder.volcengine_embedders import (
    VolcengineDenseEmbedder,
    VolcengineHybridEmbedder,
    VolcengineSparseEmbedder,
)
from openviking.models.embedder.voyage_embedders import VoyageDenseEmbedder


def __getattr__(name: str):
    """Lazily resolve GeminiDenseEmbedder so importing this package (e.g. via
    `openviking.models.embedder.base`) doesn't pull in google-genai and its
    transitive deps (grpc, protobuf, google-auth) unless Gemini is actually used.
    """
    if name == "GeminiDenseEmbedder":
        try:
            from openviking.models.embedder.gemini_embedders import (
                GeminiDenseEmbedder as _GeminiDenseEmbedder,
            )
        except ImportError:
            _GeminiDenseEmbedder = None  # google-genai not installed
        globals()["GeminiDenseEmbedder"] = _GeminiDenseEmbedder
        return _GeminiDenseEmbedder
    raise AttributeError(f"module {__name__!r} has no attribute {name!r}")


__all__ = [
    # Cohere implementations
    "CohereDenseEmbedder",
    # DashScope implementations
    "DashScopeDenseEmbedder",
    # Base classes
    "EmbedResult",
    "EmbedderBase",
    "DenseEmbedderBase",
    "SparseEmbedderBase",
    "HybridEmbedderBase",
    "CompositeHybridEmbedder",
    "FailoverEmbedder",
    "RetryEmbedder",
    "AllCredentialsFailedError",
    # Google Gemini implementations
    "GeminiDenseEmbedder",
    # Jina AI implementations
    "JinaDenseEmbedder",
    "LocalDenseEmbedder",
    # LiteLLM implementations
    "LiteLLMDenseEmbedder",
    # MiniMax implementations
    "MinimaxDenseEmbedder",
    # OpenAI implementations
    "OpenAIDenseEmbedder",
    # Voyage implementations
    "VoyageDenseEmbedder",
    # Volcengine implementations
    "VolcengineDenseEmbedder",
    "VolcengineSparseEmbedder",
    "VolcengineHybridEmbedder",
    # VikingDB implementations
    "VikingDBDenseEmbedder",
    "VikingDBSparseEmbedder",
    "VikingDBHybridEmbedder",
]
