import pytest
from vikingbot.integrations.langfuse import LangfuseClient


class _FakeGeneration:
    def __init__(self, metadata=None):
        self.metadata = metadata or {}
        self.trace_id = "trace-123"
        self.id = "obs-123"

    def update(self, **kwargs):
        if "metadata" in kwargs:
            self.metadata = kwargs["metadata"]


class _FakeClient:
    def __init__(self):
        self.flush_calls = 0
        self.events = []
        self.scores = []

    def flush(self):
        self.flush_calls += 1

    def create_event(self, **kwargs):
        self.events.append(kwargs)

    def create_score(self, **kwargs):
        self.scores.append(kwargs)


def test_langfuse_client_creates_event_and_score_for_outcome():
    client = LangfuseClient.__new__(LangfuseClient)
    client.enabled = True
    client._client = _FakeClient()
    client._observations_by_response_id = {}
    client._metadata_by_response_id = {}
    client._trace_context_by_response_id = {}

    generation = _FakeGeneration(metadata={"response_id": "resp-123"})
    client.register_generation("resp-123", generation, metadata={"response_id": "resp-123"})
    client.update_generation_metadata("resp-123", {"finish_reason": "stop"})
    client.update_response_outcome(
        "resp-123",
        "positive_feedback",
        {"response_id": "resp-123", "outcome_label": "positive_feedback"},
    )

    assert client._trace_context_by_response_id["resp-123"]["trace_id"] == "trace-123"
    assert client._trace_context_by_response_id["resp-123"]["observation_id"] == "obs-123"
    assert client._client.events[0]["name"] == "response_outcome_evaluated"
    assert client._client.events[0]["trace_context"] == {"trace_id": "trace-123"}
    assert client._client.events[0]["metadata"]["response_id"] == "resp-123"
    assert client._client.events[0]["metadata"]["finish_reason"] == "stop"
    assert client._client.events[0]["metadata"]["outcome_label"] == "positive_feedback"
    assert client._client.scores[0]["name"] == "response_outcome_label"
    assert client._client.scores[0]["value"] == "positive_feedback"
    assert client._client.scores[0]["trace_id"] == "trace-123"
    assert client._client.scores[0]["observation_id"] == "obs-123"
    assert client._client.scores[0]["metadata"]["response_id"] == "resp-123"
    assert client._client.flush_calls == 1


def test_langfuse_client_capture_content_false_disables_real_sdk_media_upload(monkeypatch):
    import os
    from uuid import uuid4

    langfuse = pytest.importorskip("langfuse")
    from langfuse._client.resource_manager import LangfuseResourceManager

    unique_pk = f"pk-lf-content-free-{uuid4().hex}"
    monkeypatch.delenv("LANGFUSE_MEDIA_UPLOAD_ENABLED", raising=False)
    monkeypatch.setattr(langfuse.Langfuse, "auth_check", lambda self: True)

    client = LangfuseClient(
        enabled=True,
        secret_key="sk-lf-content-free-test",
        public_key=unique_pk,
        base_url="http://127.0.0.1:9",
        capture_content=False,
    )
    try:
        assert client.enabled is True
        assert client._client is not None
        resources = client._client._resources
        assert resources._media_upload_enabled is False
        assert resources._media_upload_consumers == []
        assert resources._media_manager._enabled is False
        assert "LANGFUSE_MEDIA_UPLOAD_ENABLED" not in os.environ
    finally:
        if client._client is not None:
            client._client.shutdown()
        LangfuseResourceManager._instances.pop(unique_pk, None)


@pytest.mark.asyncio
async def test_langfuse_client_and_vlm_adapter_omit_content_when_capture_content_false():
    from contextlib import contextmanager

    from vikingbot.config.schema import LangfuseConfig
    from vikingbot.providers.vlm_adapter import VLMProviderAdapter

    from openviking.models.vlm.base import VLMResponse

    assert LangfuseConfig().capture_content is True
    assert LangfuseConfig(capture_content=False).capture_content is False

    recorded: list[tuple[str, dict]] = []

    class _RecordingObs:
        def __init__(self, label: str):
            self._label = label
            self.trace_id = "trace-cf"
            self.id = "obs-cf"
            self.metadata = {}

        def update(self, **kwargs):
            recorded.append((f"{self._label}.update", kwargs))

        def end(self):
            recorded.append((f"{self._label}.end", {}))

    class _RecordingSdkClient:
        @contextmanager
        def start_as_current_observation(self, **kwargs):
            recorded.append(("generation.start", kwargs))
            yield _RecordingObs("generation")

        def start_observation(self, **kwargs):
            recorded.append(("adapter.start", kwargs))
            return _RecordingObs("adapter")

        @contextmanager
        def start_as_current_span(self, **kwargs):
            recorded.append(("span.start", kwargs))
            yield _RecordingObs("span")

        def create_event(self, **kwargs):
            recorded.append(("event", kwargs))

        def create_score(self, **kwargs):
            recorded.append(("score", kwargs))

        def flush(self):
            pass

    lf = LangfuseClient.__new__(LangfuseClient)
    lf.enabled = True
    lf.capture_content = False
    lf._client = _RecordingSdkClient()
    lf._observations_by_response_id = {}
    lf._metadata_by_response_id = {}
    lf._trace_context_by_response_id = {}

    with lf.generation(
        name="gen", model="gpt-4o-mini", prompt=[{"role": "user", "content": "secret prompt"}]
    ) as gen:
        lf.register_generation("resp-cf", gen, metadata={"response_id": "resp-cf"})
        lf.update_generation(
            gen, output="secret answer", usage={"prompt_tokens": 3, "completion_tokens": 4}
        )

    with lf.tool_call(name="read_file", input={"path": "/secret"}) as span:
        lf.end_tool_call(span, output="secret file text", success=True)

    lf.update_response_outcome("resp-cf", "positive", {"raw_reply": "secret reply"})

    class _StubVLM:
        provider = "openai"
        thinking = False

        def __init__(self, fail: bool = False):
            self._fail = fail

        async def get_completion_async(self, **_kwargs):
            if self._fail:
                raise RuntimeError("secret upstream error body")
            return VLMResponse(
                content="secret llm output",
                finish_reason="stop",
                usage={"prompt_tokens": 5, "completion_tokens": 6, "total_tokens": 11},
            )

    ok_adapter = VLMProviderAdapter(
        _StubVLM(fail=False), default_model="gpt-4o-mini", langfuse_client=lf
    )
    await ok_adapter.chat(messages=[{"role": "user", "content": "secret chat prompt"}])

    err_adapter = VLMProviderAdapter(
        _StubVLM(fail=True), default_model="gpt-4o-mini", langfuse_client=lf
    )
    await err_adapter.chat(messages=[{"role": "user", "content": "secret err prompt"}])

    serialized = str(recorded)
    assert "secret" not in serialized
    by_kind = {}
    for kind, payload in recorded:
        by_kind.setdefault(kind, []).append(payload)

    assert "input" not in by_kind["generation.start"][0]
    assert "output" not in by_kind["generation.update"][0]
    assert by_kind["generation.update"][0]["usage_details"] == {"input": 3, "output": 4}
    assert "input" not in by_kind["span.start"][0]
    assert "output" not in by_kind["span.update"][0]
    assert by_kind["span.update"][0]["metadata"]["success"] is True
    assert "response_outcome_evaluated" not in by_kind["event"][0]["metadata"]
    assert "metadata" not in by_kind["score"][0]
    assert all("input" not in call for call in by_kind["adapter.start"])
    assert "output" not in by_kind["adapter.update"][0]
    assert by_kind["adapter.update"][0]["usage_details"] == {"input": 5, "output": 6}
    assert "output" not in by_kind["adapter.update"][1]
    assert by_kind["adapter.update"][1]["metadata"]["error_type"] == "RuntimeError"
    assert "error" not in by_kind["adapter.update"][1]["metadata"]
