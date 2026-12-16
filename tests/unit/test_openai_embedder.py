# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Tests for OpenAI Embedder"""

import json
from unittest.mock import MagicMock, patch

import httpx
import pytest

from openviking.models.embedder import OpenAIDenseEmbedder
from openviking.models.model_error import ModelError, ModelErrorKind
from openviking.observability.events import register_event_subscriber, unregister_event_subscriber
from openviking_cli.utils.config.embedding_config import EmbeddingConfig


@pytest.mark.parametrize("account_provider", [None, "openai", "azure"])
def test_messages_format_is_scoped_to_provider_binding(account_provider):
    """Independent account bindings must not inherit the cluster's wire protocol."""
    from openviking.config.vector import resolve_effective_embedding

    cluster = EmbeddingConfig.model_validate(
        {
            "dense": {
                "provider": "openai",
                "model": "test-embedding",
                "api_base": "https://example.com/v1",
                "dimension": 3,
                "request_format": "messages",
            }
        }
    )
    account = {"max_retries": 0}
    if account_provider is not None:
        account["dense"] = {
            "model": "account-embedding",
            "dimension": 3,
            "credentials": [
                {
                    "provider": account_provider,
                    "api_key": "test-key",
                    "api_base": "https://account.example.com/v1",
                }
            ],
        }

    effective = resolve_effective_embedding(cluster, account)

    assert effective.dense.request_format == ("input" if account_provider else "messages")
    assert effective.max_retries == 0
    assert cluster.dense.request_format == "messages"


@pytest.mark.parametrize("request_format", ["input", "messages"])
@pytest.mark.parametrize("input_mode", ["text", "multimodal"])
@pytest.mark.parametrize("asynchronous", [False, True])
async def test_embedding_request_format(
    mock_openai_transport, request_format, input_mode, asynchronous
):
    """The public config selects the wire body without changing sample content."""
    requests = []

    def handler(request):
        requests.append(request)
        return httpx.Response(
            200,
            json={
                "object": "list",
                "model": "test-embedding",
                "data": [{"object": "embedding", "index": 0, "embedding": [0.1, 0.2, 0.3]}],
                "usage": {"prompt_tokens": 2, "total_tokens": 2},
            },
        )

    mock_openai_transport(handler)
    config = EmbeddingConfig.model_validate(
        {
            "dense": {
                "provider": "openai",
                "model": "test-embedding",
                "api_base": "https://example.com/v1",
                "api_key": "test-key",
                "request_format": request_format,
                "input": input_mode,
                "dimension": 2,
                "encoding_format": "float",
                "query_param": "input_type=query",
                "extra_headers": {"X-Test": "embedding"},
                "extra_body": {"add_special_tokens": True, "add_generation_prompt": False},
                "credentials": [{"id": "primary"}, {"id": "backup"}],
            }
        }
    )
    embedder = config.get_embedder()
    text = [
        {"type": "text", "text": "find this"},
        {"type": "image_url", "image_url": {"url": "data:image/png;base64,eA=="}},
    ]
    try:
        result = (
            await embedder.embed_async(text, is_query=True)
            if asynchronous
            else embedder.embed(text, is_query=True)
        )
        assert result.dense_vector == [0.1, 0.2]
        assert len(requests) == 1
        request = requests[0]
        body = json.loads(request.content)
        content = text if input_mode == "multimodal" else [{"type": "text", "text": "find this"}]
        if request_format == "messages":
            assert body.pop("messages") == [{"role": "user", "content": content}]
        else:
            assert body.pop("input") == (text if input_mode == "multimodal" else "find this")
        assert request.url.path == "/v1/embeddings"
        assert request.headers["authorization"] == "Bearer test-key"
        assert request.headers["x-test"] == "embedding"
        assert body == {
            "model": "test-embedding",
            "encoding_format": "float",
            "input_type": "query",
            "add_special_tokens": True,
            "add_generation_prompt": False,
        }
        if request_format == "messages":
            with pytest.raises(ModelError, match="does not support text batches"):
                if asynchronous:
                    await embedder.embed_async(["first", "second"])
                else:
                    embedder.embed(["first", "second"])
            assert len(requests) == 1
    finally:
        embedder.close()


def test_messages_dimension_detection_and_batch_rejection(mock_openai_transport):
    """Dimension probing also uses messages; text batches cannot become one sample."""
    bodies = []

    def handler(request):
        bodies.append(json.loads(request.content))
        return httpx.Response(200, json={"data": [{"embedding": [0.1, 0.2, 0.3]}]})

    mock_openai_transport(handler)
    embedder = EmbeddingConfig.model_validate(
        {
            "dense": {
                "provider": "openai",
                "model": "test-embedding",
                "api_base": "https://example.com/v1",
                "request_format": "messages",
            }
        }
    ).get_embedder()
    try:
        assert embedder.get_dimension() == 3
        assert bodies == [
            {
                "model": "test-embedding",
                "encoding_format": "float",
                "messages": [{"role": "user", "content": [{"type": "text", "text": "test"}]}],
            }
        ]
        with pytest.raises(ModelError, match="does not support text batches"):
            embedder.embed(["first", "second"])
        assert len(bodies) == 1
    finally:
        embedder.close()


@pytest.mark.parametrize("asynchronous", [False, True])
async def test_messages_preserves_api_error(mock_openai_transport, asynchronous):
    mock_openai_transport(
        lambda request: httpx.Response(
            400, json={"error": {"message": "invalid content", "type": "invalid_request_error"}}
        )
    )
    embedder = EmbeddingConfig.model_validate(
        {
            "dense": {
                "provider": "openai",
                "model": "test-embedding",
                "api_base": "https://example.com/v1",
                "dimension": 3,
                "request_format": "messages",
            }
        }
    ).get_embedder()
    try:
        with pytest.raises(ModelError, match="invalid content") as error:
            if asynchronous:
                await embedder.embed_async("test")
            else:
                embedder.embed("test")
        assert error.value.kind == ModelErrorKind.INVALID_REQUEST
        assert error.value.status_code == 400
    finally:
        embedder.close()


@pytest.mark.parametrize(
    "channel, overrides, message",
    [
        ("dense", {"provider": "azure", "api_key": "test-key"}, "requires provider='openai'"),
        ("dense", {"encoding_format": "base64"}, "only supports encoding_format='float'"),
        ("sparse", {}, "only supports dense embeddings"),
        ("hybrid", {}, "only supports dense embeddings"),
    ],
)
@pytest.mark.parametrize("credentials", [[], [{"id": "primary"}]])
def test_messages_rejects_unsupported_config(channel, overrides, message, credentials):
    with pytest.raises(ValueError, match=message):
        EmbeddingConfig.model_validate(
            {
                channel: {
                    "provider": "openai",
                    "model": "test-embedding",
                    "api_base": "https://example.com/v1",
                    "request_format": "messages",
                    "credentials": credentials,
                    **overrides,
                }
            }
        )


def test_messages_reserved_fields_cannot_override_request(mock_openai_transport):
    mock_openai_transport(lambda request: pytest.fail("invalid body must not be sent"))
    embedder = EmbeddingConfig.model_validate(
        {
            "dense": {
                "provider": "openai",
                "model": "test-embedding",
                "api_base": "https://example.com/v1",
                "dimension": 3,
                "request_format": "messages",
                "query_param": "messages=override",
                "credentials": [{"id": "primary"}, {"id": "backup"}],
            }
        }
    ).get_embedder()
    try:
        with pytest.raises(ModelError, match="reserves"):
            embedder.embed("test", is_query=True)
    finally:
        embedder.close()


class TestOpenAIDenseEmbedder:
    """Test cases for OpenAIDenseEmbedder"""

    @patch("openviking.models.embedder.openai_embedders.openai.OpenAI")
    def test_embed_does_not_send_dimensions(self, mock_openai_class):
        """OpenAI embed should omit dimensions param"""
        mock_client = MagicMock()
        mock_openai_class.return_value = mock_client

        mock_embedding = MagicMock()
        mock_embedding.embedding = [0.1] * 1536

        mock_response = MagicMock()
        mock_response.data = [mock_embedding]
        mock_client.embeddings.create.return_value = mock_response

        embedder = OpenAIDenseEmbedder(
            model_name="text-embedding-3-small",
            api_key="test-api-key",
            dimension=1024,
        )

        embedder.embed("Hello world")

        call_kwargs = mock_client.embeddings.create.call_args[1]
        assert "dimensions" not in call_kwargs

    @patch("openviking.models.embedder.openai_embedders.openai.OpenAI")
    def test_embed_with_input_type_none(self, mock_openai_class):
        """OpenAI embed should not include extra_body when input_type is None"""
        mock_client = MagicMock()
        mock_openai_class.return_value = mock_client

        mock_embedding = MagicMock()
        mock_embedding.embedding = [0.1] * 1536

        mock_response = MagicMock()
        mock_response.data = [mock_embedding]
        mock_client.embeddings.create.return_value = mock_response

        embedder = OpenAIDenseEmbedder(
            model_name="text-embedding-3-small",
            api_key="test-api-key",
        )

        embedder.embed("Hello world")

        call_kwargs = mock_client.embeddings.create.call_args[1]
        assert "extra_body" not in call_kwargs

    @patch("openviking.models.embedder.openai_embedders.openai.OpenAI")
    def test_default_input_type_embed_downgrades_multimodal_parts(self, mock_openai_class):
        """Direct embed(parts) should also apply the text-only input guard."""
        mock_client = MagicMock()
        mock_openai_class.return_value = mock_client

        mock_embedding = MagicMock()
        mock_embedding.embedding = [0.1] * 1536

        mock_response = MagicMock()
        mock_response.data = [mock_embedding]
        mock_client.embeddings.create.return_value = mock_response

        embedder = OpenAIDenseEmbedder(
            model_name="text-embedding-3-small",
            api_key="test-api-key",
            dimension=1536,
        )
        parts = [
            {"type": "text", "text": "find this"},
            {"type": "image_url", "image_url": {"url": "data:image/png;base64,xxx"}},
        ]

        embedder.embed(parts)

        call_kwargs = mock_client.embeddings.create.call_args[1]
        assert call_kwargs["input"] == "find this"

    @patch("openviking.models.embedder.openai_embedders.openai.OpenAI")
    def test_embed_preserves_openai_batch_text_input(self, mock_openai_class):
        """OpenAI batches keep item boundaries and truncate each oversized item."""
        mock_client = MagicMock()
        mock_openai_class.return_value = mock_client

        mock_embedding = MagicMock()
        mock_embedding.embedding = [0.1] * 1536

        mock_response = MagicMock()
        mock_response.data = [mock_embedding]
        mock_client.embeddings.create.return_value = mock_response

        embedder = OpenAIDenseEmbedder(
            model_name="text-embedding-3-small",
            api_key="test-api-key",
            config={"max_input_tokens": 1},
        )

        embedder.embed(["first text", "x"])

        call_kwargs = mock_client.embeddings.create.call_args[1]
        assert call_kwargs["input"] == ["firs\n...(truncated for embedding)", "x"]

    @patch("openviking.models.embedder.openai_embedders.openai.OpenAI")
    def test_multimodal_input_type_passes_content_parts(self, mock_openai_class):
        """OpenAI-compatible multimodal mode should pass content parts to embeddings.create."""
        mock_client = MagicMock()
        mock_openai_class.return_value = mock_client

        mock_embedding = MagicMock()
        mock_embedding.embedding = [0.1] * 1536

        mock_response = MagicMock()
        mock_response.data = [mock_embedding]
        mock_client.embeddings.create.return_value = mock_response

        embedder = OpenAIDenseEmbedder(
            model_name="custom-multimodal-embedding",
            api_key="test-api-key",
            api_base="https://example.com/v1",
            dimension=1536,
            input_type="multimodal",
        )
        parts = [
            {"type": "text", "text": "find this"},
            {"type": "image_url", "image_url": {"url": "data:image/png;base64,xxx"}},
        ]

        assert embedder.supports_multimodal is True
        assert embedder.prepare_embedding_input(parts) == parts

        embedder.embed(parts)

        call_kwargs = mock_client.embeddings.create.call_args[1]
        assert call_kwargs["input"] == parts

    @patch("openviking.models.embedder.openai_embedders.openai.OpenAI")
    def test_embed_with_context_query(self, mock_openai_class):
        """OpenAI embed should include extra_body with input_type='query' when is_query=True"""
        mock_client = MagicMock()
        mock_openai_class.return_value = mock_client

        mock_embedding = MagicMock()
        mock_embedding.embedding = [0.1] * 1536

        mock_response = MagicMock()
        mock_response.data = [mock_embedding]
        mock_client.embeddings.create.return_value = mock_response

        embedder = OpenAIDenseEmbedder(
            model_name="text-embedding-3-small",
            api_key="test-api-key",
            query_param="query",
        )

        embedder.embed("Hello world", is_query=True)

        call_kwargs = mock_client.embeddings.create.call_args[1]
        assert "extra_body" in call_kwargs
        assert call_kwargs["extra_body"] == {"input_type": "query"}

    @patch("openviking.models.embedder.openai_embedders.openai.OpenAI")
    def test_embed_with_context_document(self, mock_openai_class):
        """OpenAI embed should include extra_body with input_type='passage' when is_query=False"""
        mock_client = MagicMock()
        mock_openai_class.return_value = mock_client

        mock_embedding = MagicMock()
        mock_embedding.embedding = [0.1] * 1536

        mock_response = MagicMock()
        mock_response.data = [mock_embedding]
        mock_client.embeddings.create.return_value = mock_response

        embedder = OpenAIDenseEmbedder(
            model_name="text-embedding-3-small",
            api_key="test-api-key",
            document_param="passage",
        )

        embedder.embed("Hello world", is_query=False)

        call_kwargs = mock_client.embeddings.create.call_args[1]
        assert "extra_body" in call_kwargs
        assert call_kwargs["extra_body"] == {"input_type": "passage"}

    @patch("openviking.models.embedder.openai_embedders.openai.OpenAI")
    def test_returns_vector_and_records_call_when_usage_is_missing(self, mock_openai_class):
        """A provider response can return a vector with unknown token usage."""
        mock_client = MagicMock()
        mock_openai_class.return_value = mock_client

        mock_embedding = MagicMock()
        mock_embedding.embedding = [0.1] * 1536

        mock_response = MagicMock()
        mock_response.data = [mock_embedding]
        mock_response.usage = None
        mock_client.embeddings.create.return_value = mock_response

        embedder = OpenAIDenseEmbedder(
            model_name="text-embedding-3-small",
            api_key="test-api-key",
            dimension=1536,
        )
        events = []
        register_event_subscriber("openai-embedding", events.append)
        try:
            result = embedder.embed("Hello world")
        finally:
            unregister_event_subscriber("openai-embedding")

        assert result.dense_vector == mock_embedding.embedding
        (call,) = [event.payload for event in events if event.event_name == "embedding.call"]
        assert (call["error_code"], call["prompt_tokens"], call["completion_tokens"]) == (
            "OK",
            None,
            None,
        )

    @patch("openviking.models.embedder.openai_embedders.openai.OpenAI")
    def test_telemetry_skipped_when_module_missing(self, mock_openai_class):
        """_update_telemetry_token_usage should silently no-op when telemetry module is not available"""
        mock_client = MagicMock()
        mock_openai_class.return_value = mock_client

        mock_embedding = MagicMock()
        mock_embedding.embedding = [0.1] * 1536

        mock_usage = MagicMock()
        mock_usage.prompt_tokens = 10
        mock_usage.total_tokens = 10

        mock_response = MagicMock()
        mock_response.data = [mock_embedding]
        mock_response.usage = mock_usage
        mock_client.embeddings.create.return_value = mock_response

        embedder = OpenAIDenseEmbedder(
            model_name="text-embedding-3-small",
            api_key="test-api-key",
            dimension=1536,
        )

        with patch("importlib.import_module", side_effect=ImportError("no telemetry")):
            result = embedder.embed("Hello world")

        assert result.dense_vector is not None

    @patch("openviking.models.embedder.openai_embedders.openai.OpenAI")
    def test_telemetry_called_when_module_available(self, mock_openai_class):
        """_update_telemetry_token_usage should call telemetry when module is available"""
        mock_client = MagicMock()
        mock_openai_class.return_value = mock_client

        mock_embedding = MagicMock()
        mock_embedding.embedding = [0.1] * 1536

        mock_usage = MagicMock()
        mock_usage.prompt_tokens = 8
        mock_usage.total_tokens = 8

        mock_response = MagicMock()
        mock_response.data = [mock_embedding]
        mock_response.usage = mock_usage
        mock_client.embeddings.create.return_value = mock_response

        embedder = OpenAIDenseEmbedder(
            model_name="text-embedding-3-small",
            api_key="test-api-key",
            dimension=1536,
        )

        mock_telemetry = MagicMock()

        with patch(
            "openviking.models.embedder.openai_embedders.get_current_telemetry",
            return_value=mock_telemetry,
        ):
            result = embedder.embed("Hello world")

        assert result.dense_vector is not None
        mock_telemetry.add_token_usage_by_source.assert_called_once_with("embedding", 8, 0)
