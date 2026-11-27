from types import SimpleNamespace

import pytest
from vikingbot.providers.vlm_adapter import VLMProviderAdapter

from openviking.models.vlm import FailoverVLM, MultiCredentialVLM, OpenAIVLM, VolcEngineVLM


class FakeCompletions:
    def __init__(self, *, chunks=None, error: Exception | None = None):
        self.chunks = chunks or []
        self.error = error
        self.calls: list[dict] = []

    async def create(self, **kwargs):
        self.calls.append(kwargs)
        if self.error is not None:
            raise self.error

        async def generate():
            for chunk in self.chunks:
                if isinstance(chunk, Exception):
                    raise chunk
                yield chunk

        return generate()


def stream_chunk(
    content: str | None = None,
    *,
    finish_reason: str | None = None,
    usage=None,
):
    choices = []
    if content is not None or finish_reason is not None:
        choices.append(
            SimpleNamespace(
                finish_reason=finish_reason,
                delta=SimpleNamespace(
                    reasoning_content=None,
                    content=content,
                    tool_calls=[],
                ),
            )
        )
    return SimpleNamespace(choices=choices, usage=usage)


def attach_client(vlm, completions: FakeCompletions) -> None:
    vlm.get_async_client = lambda: SimpleNamespace(chat=SimpleNamespace(completions=completions))


def make_adapter(vlm, default_model: str) -> VLMProviderAdapter:
    return VLMProviderAdapter(
        vlm,
        default_model=default_model,
        langfuse_client=SimpleNamespace(enabled=False, _client=None),
    )


@pytest.mark.asyncio
async def test_vlm_adapter_streams_openai_content_deltas():
    usage = SimpleNamespace(
        prompt_tokens=3,
        completion_tokens=2,
        total_tokens=5,
        prompt_tokens_details=None,
        completion_tokens_details=None,
    )
    completions = FakeCompletions(
        chunks=[
            stream_chunk("hel"),
            stream_chunk("lo", finish_reason="stop"),
            stream_chunk(usage=usage),
        ]
    )
    vlm = OpenAIVLM(
        {
            "provider": "openai",
            "model": "gpt-test",
            "api_key": "test-key",
            "temperature": 0.1,
        }
    )
    attach_client(vlm, completions)
    provider = make_adapter(vlm, "gpt-test")

    events = [
        event
        async for event in provider.chat_stream(
            messages=[{"role": "user", "content": "hi"}],
        )
    ]

    assert [event.type for event in events] == [
        "content_delta",
        "content_delta",
        "response",
    ]
    assert [event.content for event in events[:-1]] == ["hel", "lo"]
    assert events[-1].response.content == "hello"
    assert events[-1].response.usage == {
        "prompt_tokens": 3,
        "completion_tokens": 2,
        "total_tokens": 5,
    }
    assert completions.calls[0]["stream"] is True
    assert completions.calls[0]["stream_options"] == {"include_usage": True}
    assert "thinking" not in completions.calls[0]


@pytest.mark.asyncio
async def test_vlm_adapter_streams_with_credential_failover_before_first_delta():
    primary_completions = FakeCompletions(error=RuntimeError("status 429: rate limit"))
    backup_completions = FakeCompletions(chunks=[stream_chunk("backup", finish_reason="stop")])
    primary = VolcEngineVLM(
        {
            "provider": "volcengine",
            "model": "primary-model",
            "api_key": "primary-key",
        }
    )
    backup = VolcEngineVLM(
        {
            "provider": "volcengine",
            "model": "backup-model",
            "api_key": "backup-key",
        }
    )
    attach_client(primary, primary_completions)
    attach_client(backup, backup_completions)
    credentials = MultiCredentialVLM(
        [primary, backup],
        credential_ids=["primary", "backup"],
    )
    provider = make_adapter(credentials, "primary-model")

    events = [
        event
        async for event in provider.chat_stream(
            messages=[{"role": "user", "content": "hi"}],
            model="primary-model",
        )
    ]

    assert [event.type for event in events] == ["content_delta", "response"]
    assert events[0].content == "backup"
    assert events[-1].response.content == "backup"
    assert len(primary_completions.calls) == 1
    assert backup_completions.calls[0]["model"] == "backup-model"
    assert credentials.active_credential_id == "backup"


@pytest.mark.asyncio
async def test_vlm_adapter_streams_with_legacy_primary_backup_failover():
    primary_completions = FakeCompletions(error=RuntimeError("status 401: unauthorized"))
    backup_completions = FakeCompletions(chunks=[stream_chunk("backup", finish_reason="stop")])
    primary = OpenAIVLM({"provider": "openai", "model": "primary-model", "api_key": "primary-key"})
    backup = OpenAIVLM({"provider": "openai", "model": "backup-model", "api_key": "backup-key"})
    attach_client(primary, primary_completions)
    attach_client(backup, backup_completions)
    failover = FailoverVLM(primary, backup)
    provider = make_adapter(failover, "primary-model")

    events = [
        event
        async for event in provider.chat_stream(
            messages=[{"role": "user", "content": "hi"}],
        )
    ]

    assert [event.type for event in events] == ["content_delta", "response"]
    assert events[-1].response.content == "backup"
    assert failover.is_using_backup is True


@pytest.mark.asyncio
async def test_credential_stream_does_not_replay_after_a_visible_delta():
    primary_completions = FakeCompletions(
        chunks=[stream_chunk("partial"), RuntimeError("status 429: rate limit")]
    )
    backup_completions = FakeCompletions(chunks=[stream_chunk("duplicate", finish_reason="stop")])
    primary = OpenAIVLM({"provider": "openai", "model": "primary-model", "api_key": "primary-key"})
    backup = OpenAIVLM({"provider": "openai", "model": "backup-model", "api_key": "backup-key"})
    attach_client(primary, primary_completions)
    attach_client(backup, backup_completions)
    credentials = MultiCredentialVLM(
        [primary, backup],
        credential_ids=["primary", "backup"],
    )
    provider = make_adapter(credentials, "primary-model")

    events = [
        event
        async for event in provider.chat_stream(
            messages=[{"role": "user", "content": "hi"}],
        )
    ]

    assert events[0].type == "content_delta"
    assert events[0].content == "partial"
    assert events[-1].type == "response"
    assert events[-1].response.finish_reason == "error"
    assert backup_completions.calls == []


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "vlm_cls,provider_name,session_id,expected",
    [
        (VolcEngineVLM, "volcengine", "s1", {"prompt_cache_key": "s1"}),
        (OpenAIVLM, "openai", "s1", {"prompt_cache_key": "s1"}),
        (OpenAIVLM, "azure", "s1", None),
        (VolcEngineVLM, "volcengine", None, None),
    ],
)
async def test_vlm_adapter_stream_routes_session_to_prompt_cache_key(
    vlm_cls, provider_name, session_id, expected
):
    completions = FakeCompletions(chunks=[stream_chunk("ok", finish_reason="stop")])
    vlm = vlm_cls({"provider": provider_name, "model": "m", "api_key": "k"})
    attach_client(vlm, completions)
    if provider_name == "azure":
        # Azure is not a native-stream provider; only check the kwargs builder.
        kwargs = make_adapter(vlm, "m")._build_stream_kwargs(
            vlm,
            messages=[{"role": "user", "content": "hi"}],
            tools=None,
            model="m",
            max_tokens=None,
            temperature=0.1,
            prompt_cache_key=session_id,
        )
        assert "prompt_cache_key" not in (kwargs.get("extra_body") or {})
        return

    async for _ in make_adapter(vlm, "m").chat_stream(
        messages=[{"role": "user", "content": "hi"}], session_id=session_id
    ):
        pass
    assert completions.calls[0].get("extra_body") == expected


def test_non_stream_usage_exposes_provider_cache_hits():
    # The agent loop sums usage["cache_read_input_tokens"]; non-stream VLM usage
    # carries hits only in prompt_tokens_details, which used to report 0.
    details = SimpleNamespace(cached_tokens=4698)
    usage = {"prompt_tokens": 5000, "prompt_tokens_details": details}
    assert VLMProviderAdapter._with_cache_read_tokens(usage)["cache_read_input_tokens"] == 4698
    assert VLMProviderAdapter._with_cache_read_tokens({"prompt_tokens": 1}) == {"prompt_tokens": 1}
    assert VLMProviderAdapter._with_cache_read_tokens(None) is None
