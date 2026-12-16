# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Messages-based embedding requests for OpenAI-compatible endpoints."""

from typing import Any, Dict, List

from openai.types import CreateEmbeddingResponse

from openviking.models.embedder.base import EmbeddingInput
from openviking.models.embedder.openai_embedders import OpenAIDenseEmbedder
from openviking.models.model_error import ModelError, ModelErrorKind


class OpenAIMessagesDenseEmbedder(OpenAIDenseEmbedder):
    """Embed one text or multimodal sample using a user message and float vectors."""

    def _prepare_embedding_input(
        self, text: EmbeddingInput | List[str]
    ) -> EmbeddingInput | List[str]:
        if isinstance(text, list) and all(isinstance(item, str) for item in text):
            raise ModelError(
                ModelErrorKind.INVALID_REQUEST,
                "messages request format does not support text batches",
                provider=self.provider,
            )
        return super()._prepare_embedding_input(text)

    def _build_kwargs(
        self, text_input: EmbeddingInput | List[str], is_query: bool = False
    ) -> Dict[str, Any]:
        kwargs = super()._build_kwargs(text_input, is_query=is_query)
        extra_body = kwargs.pop("extra_body", {})
        reserved = {"model", "input", "messages", "encoding_format", "dimensions"}
        if reserved.intersection(extra_body):
            raise ModelError(
                ModelErrorKind.INVALID_REQUEST,
                "messages request format reserves model/input/messages/encoding_format/dimensions",
                provider=self.provider,
            )
        if self.encoding_format not in (None, "float"):
            raise ModelError(
                ModelErrorKind.INVALID_REQUEST,
                "messages request format only supports encoding_format='float'",
                provider=self.provider,
            )
        content = kwargs.pop("input")
        if isinstance(content, str):
            content = [{"type": "text", "text": content}]
        kwargs["messages"] = [{"role": "user", "content": content}]
        kwargs["encoding_format"] = "float"
        kwargs.update(extra_body)
        return kwargs

    def _create_embedding(self, kwargs: Dict[str, Any]):
        return self.client.post("/embeddings", body=kwargs, cast_to=CreateEmbeddingResponse)

    async def _create_embedding_async(self, client, kwargs: Dict[str, Any]):
        return await client.post("/embeddings", body=kwargs, cast_to=CreateEmbeddingResponse)
