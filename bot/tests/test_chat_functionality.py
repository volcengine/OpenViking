# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""CLI response delivery and provider-compatible conversation history."""

import json
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest
from vikingbot.bus.events import OutboundMessage
from vikingbot.bus.queue import MessageBus
from vikingbot.channels.chat import ChatChannel, ChatChannelConfig
from vikingbot.channels.single_turn import SingleTurnChannel, SingleTurnChannelConfig
from vikingbot.config.schema import SessionKey
from vikingbot.session.manager import Session


@pytest.mark.parametrize(
    "channel_cls, config_cls, options",
    [
        pytest.param(
            SingleTurnChannel, SingleTurnChannelConfig, {"message": "hello"}, id="single-turn"
        ),
        pytest.param(ChatChannel, ChatChannelConfig, {"logs": False}, id="interactive"),
    ],
)
async def test_cli_channel_receives_response(tmp_path, channel_cls, config_cls, options):
    channel = channel_cls(
        config_cls(),
        MessageBus(),
        workspace_path=tmp_path,
        session_id="test-session",
        markdown=True,
        **options,
    )
    channel._running = True
    await channel.send(
        OutboundMessage(
            session_key=SessionKey(type="cli", channel_id="default", chat_id="test-session"),
            content="test response",
        )
    )
    assert channel._last_response == "test response"
    assert channel._response_received.is_set()


async def test_single_turn_eval_writes_json_without_markdown_or_wrapping(tmp_path, capsys):
    channel = SingleTurnChannel(
        SingleTurnChannelConfig(), MessageBus(), workspace_path=tmp_path, message="q", eval=True
    )
    text = '**bold** "quoted" ' * 20
    await channel.send(
        OutboundMessage(
            session_key=SessionKey(type="cli", channel_id="default", chat_id="test"),
            content=text,
            token_usage={"total_tokens": 7},
        )
    )
    await channel.start()
    result = json.loads(capsys.readouterr().out)
    assert result["text"] == text
    assert result["token_usage"] == {"total_tokens": 7}


def test_chat_switches_logs_before_loading_config_and_isolates_eval_sessions(tmp_path, monkeypatch):
    from vikingbot.cli import commands

    config = SimpleNamespace(bot_data_path=tmp_path / "bot", sandbox=SimpleNamespace(backend="srt"))
    configure_logs = Mock()
    prepare_agent = Mock(return_value=AsyncMock())
    monkeypatch.setattr(commands, "_configure_chat_logging", configure_logs)
    monkeypatch.setattr(commands, "_redirect_openviking_logs_to_stderr", lambda: None)
    monkeypatch.setattr(commands, "validate_openviking_auth", lambda _: None)
    monkeypatch.setattr(commands, "_init_bot_data", lambda _: None)
    monkeypatch.setattr(commands, "prepare_cron", Mock(return_value=None))
    monkeypatch.setattr(commands, "prepare_agent_channel", Mock(return_value=AsyncMock()))
    monkeypatch.setattr(commands, "prepare_agent_loop", prepare_agent)

    def load_config(_):
        # Config warnings must already be directed to the current question's log.
        configure_logs.assert_called_with(log_file, False)
        return config

    monkeypatch.setattr(commands, "ensure_config", load_config)
    for question, flags in [("first", ["-e"]), ("second", ["-e"]), ("normal", [])]:
        log_file = tmp_path / f"{question}.log"
        monkeypatch.setenv("VIKINGBOT_LOG_FILE", str(log_file))
        monkeypatch.setenv("VIKINGBOT_EVAL_SESSION_DIR", str(tmp_path / question))
        cleanup = prepare_agent.return_value.sandbox_manager.cleanup_all
        cleanup.reset_mock()
        commands.app(args=["chat", "-m", question, *flags], standalone_mode=False)
        assert cleanup.await_count == int(bool(flags))
        sessions = prepare_agent.call_args.args[2]
        expected = tmp_path / question if flags else config.bot_data_path
        assert sessions.sessions_dir == expected / "sessions"
        assert sessions.workspace == expected / "workspace"


@pytest.mark.parametrize("backend", ["srt", "direct", "opensandbox"])
def test_eval_worker_stops_srt_even_if_mcp_cleanup_fails(tmp_path, monkeypatch, backend):
    from vikingbot.cli import commands

    config = SimpleNamespace(
        bot_data_path=tmp_path / "bot", sandbox=SimpleNamespace(backend=backend)
    )
    agent = AsyncMock()
    agent.close_mcp.side_effect = RuntimeError("MCP cleanup failed")
    monkeypatch.setattr(commands, "_configure_chat_logging", Mock())
    monkeypatch.setattr(commands, "_redirect_openviking_logs_to_stderr", Mock())
    monkeypatch.setattr(commands, "ensure_config", Mock(return_value=config))
    monkeypatch.setattr(commands, "validate_openviking_auth", Mock())
    monkeypatch.setattr(commands, "_init_bot_data", Mock())
    monkeypatch.setattr(commands, "prepare_agent_channel", Mock(return_value=AsyncMock()))
    monkeypatch.setattr(commands, "prepare_agent_loop", Mock(return_value=agent))
    monkeypatch.setenv("VIKINGBOT_LOG_FILE", str(tmp_path / "test.log"))
    monkeypatch.setenv("VIKINGBOT_EVAL_SESSION_DIR", str(tmp_path / "question"))

    with pytest.raises(RuntimeError, match="MCP cleanup failed"):
        commands.app(args=["chat", "-e", "-m", "test"], standalone_mode=False)
    assert agent.sandbox_manager.cleanup_all.await_count == int(backend == "srt")


@pytest.mark.parametrize("provider", ["deepseek", "openai"])
def test_history_includes_reasoning_only_for_deepseek(provider):
    session = Session(key=SessionKey(type="cli", channel_id="default", chat_id="test-session"))
    session.add_message("user", "hello")
    session.add_message("assistant", "hi", reasoning_content="internal reasoning")
    assistant = {"role": "assistant", "content": "hi"}
    if provider == "deepseek":
        assistant["reasoning_content"] = "internal reasoning"
    assert session.get_history(provider_name=provider) == [
        {"role": "user", "content": "hello"},
        assistant,
    ]


@pytest.mark.parametrize(
    ("backend", "model", "expected_provider", "expect_reasoning"),
    [
        ("openai", "deepseek-chat", "deepseek", True),
        ("openai", "deepseek-reasoner", "deepseek", True),
        ("litellm", "deepseek/deepseek-reasoner", "deepseek", True),
        ("litellm", "openai/deepseek-reasoner", "deepseek", True),
        ("deepseek", "deepseek-reasoner", "deepseek", True),
        ("openai", "gpt-4o-mini", "openai", False),
    ],
)
def test_config_provider_mapping_controls_session_history_reasoning(
    backend, model, expected_provider, expect_reasoning
):
    from vikingbot.config.schema import Config

    cfg = Config()
    cfg.agents.provider = backend
    cfg.agents.model = model
    cfg.agents.api_key = "test-key"

    assert cfg.get_provider_name(model) == expected_provider
    assert cfg.get_provider_name() == expected_provider

    session = Session(key=SessionKey(type="cli", channel_id="default", chat_id="deepseek-hist"))
    session.add_message("user", "hello")
    session.add_message("assistant", "hi", reasoning_content="chain of thought")
    history = session.get_history(provider_name=cfg.get_provider_name())
    if expect_reasoning:
        assert history[1]["reasoning_content"] == "chain of thought"
    else:
        assert "reasoning_content" not in history[1]


def test_config_provider_mapping_inherits_root_vlm_deepseek_model():
    from vikingbot.config.schema import Config

    from openviking_cli.utils.config.vlm_config import VLMConfig

    cfg = Config()
    cfg.agents.model = ""
    cfg.set_inherits_root_vlm(True)
    cfg._root_vlm_config = VLMConfig(
        provider="litellm",
        model="deepseek-reasoner",
        api_key="test-key",
    )

    assert cfg.get_provider_name() == "deepseek"


@pytest.mark.asyncio
async def test_vlm_adapter_preserves_reasoning_content_for_openai_backend(monkeypatch):
    from openai.resources.chat.completions import AsyncCompletions
    from openai.types.chat import ChatCompletion
    from vikingbot.providers.vlm_adapter import VLMProviderAdapter

    from openviking.models.vlm import VLMFactory

    sdk_response = ChatCompletion.model_validate(
        {
            "id": "chatcmpl-deepseek-1",
            "object": "chat.completion",
            "created": 1,
            "model": "deepseek-reasoner",
            "choices": [
                {
                    "index": 0,
                    "finish_reason": "stop",
                    "message": {
                        "role": "assistant",
                        "content": "final answer",
                        "reasoning_content": "step 1 -> step 2",
                    },
                }
            ],
            "usage": {"prompt_tokens": 10, "completion_tokens": 20, "total_tokens": 30},
        }
    )

    async def fake_create(self, **kwargs):
        return sdk_response

    monkeypatch.setattr(AsyncCompletions, "create", fake_create)
    vlm = VLMFactory.create(
        {
            "provider": "openai",
            "model": "deepseek-reasoner",
            "api_key": "test-key",
            "api_base": "https://api.deepseek.com/v1",
            "max_retries": 0,
        }
    )
    adapter = VLMProviderAdapter(vlm, default_model="deepseek-reasoner")
    try:
        response = await adapter.chat(
            messages=[{"role": "user", "content": "solve this"}],
            tools=[
                {
                    "type": "function",
                    "function": {
                        "name": "ping",
                        "description": "ping",
                        "parameters": {"type": "object", "properties": {}},
                    },
                }
            ],
        )
        assert response.content == "final answer"
        assert response.reasoning_content == "step 1 -> step 2"
    finally:
        vlm.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("provider", "model", "message_payload", "expected_reasoning"),
    [
        (
            "litellm",
            "deepseek/deepseek-reasoner",
            {
                "role": "assistant",
                "content": "litellm answer",
                "reasoning_content": "litellm thought",
            },
            "litellm thought",
        ),
        (
            "deepseek",
            "deepseek-reasoner",
            {
                "role": "assistant",
                "content": "deepseek answer",
                "provider_specific_fields": {"reasoning_content": "psf thought"},
            },
            "psf thought",
        ),
    ],
)
async def test_vlm_adapter_preserves_reasoning_content_for_litellm_chat_and_stream(
    monkeypatch, provider, model, message_payload, expected_reasoning
):
    import litellm
    from vikingbot.providers.vlm_adapter import VLMProviderAdapter

    from openviking.models.vlm import VLMFactory

    sdk_response = litellm.ModelResponse(
        id="litellm-deepseek-1",
        model="deepseek/deepseek-reasoner",
        choices=[
            {
                "index": 0,
                "finish_reason": "stop",
                "message": message_payload,
            }
        ],
        usage={"prompt_tokens": 12, "completion_tokens": 18, "total_tokens": 30},
    )

    async def fake_acompletion(**kwargs):
        return sdk_response

    monkeypatch.setattr(
        "openviking.models.vlm.backends.litellm_vlm.acompletion",
        fake_acompletion,
    )
    vlm = VLMFactory.create(
        {
            "provider": provider,
            "model": model,
            "api_key": "test-key",
            "max_retries": 0,
        }
    )
    adapter = VLMProviderAdapter(vlm, default_model=model)
    tools = [
        {
            "type": "function",
            "function": {
                "name": "ping",
                "description": "ping",
                "parameters": {"type": "object", "properties": {}},
            },
        }
    ]

    chat_response = await adapter.chat(
        messages=[{"role": "user", "content": "hi"}],
        tools=tools,
    )
    assert chat_response.reasoning_content == expected_reasoning

    stream_events = [
        event
        async for event in adapter.chat_stream(
            messages=[{"role": "user", "content": "hi"}],
            tools=tools,
        )
    ]
    assert len(stream_events) == 1
    assert stream_events[0].type == "response"
    assert stream_events[0].response is not None
    assert stream_events[0].response.reasoning_content == expected_reasoning


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("provider", "model"),
    [
        ("openai", "deepseek-reasoner"),
        ("litellm", "deepseek/deepseek-reasoner"),
        ("deepseek", "deepseek-reasoner"),
    ],
)
async def test_subagent_preserves_reasoning_content_end_to_end_across_tool_rounds(
    tmp_path, monkeypatch, provider, model
):
    from unittest.mock import AsyncMock, MagicMock

    import litellm
    from openai.resources.chat.completions import AsyncCompletions
    from openai.types.chat import ChatCompletion
    from vikingbot.agent.subagent import SubagentManager
    from vikingbot.config.schema import Config
    from vikingbot.providers.vlm_adapter import VLMProviderAdapter

    from openviking.models.vlm import VLMFactory

    recorded_messages: list[list[dict]] = []
    tool_args = json.dumps({"path": str(tmp_path)})

    def _build_round_response(round_num: int):
        if round_num == 1:
            message = {
                "role": "assistant",
                "content": "",
                "reasoning_content": "need to inspect workspace first",
                "tool_calls": [
                    {
                        "id": "call_1",
                        "type": "function",
                        "function": {"name": "list_dir", "arguments": tool_args},
                    }
                ],
            }
            finish_reason = "tool_calls"
        else:
            message = {
                "role": "assistant",
                "content": "workspace inspected",
                "reasoning_content": "finished reading directory",
            }
            finish_reason = "stop"

        if provider == "openai":
            return ChatCompletion.model_validate(
                {
                    "id": f"chatcmpl-round-{round_num}",
                    "object": "chat.completion",
                    "created": 1,
                    "model": model,
                    "choices": [
                        {
                            "index": 0,
                            "finish_reason": finish_reason,
                            "message": message,
                        }
                    ],
                }
            )
        return litellm.ModelResponse(
            id=f"litellm-round-{round_num}",
            model=model,
            choices=[
                {
                    "index": 0,
                    "finish_reason": finish_reason,
                    "message": message,
                }
            ],
        )

    if provider == "openai":

        async def fake_openai_create(self, **kwargs):
            recorded_messages.append([dict(m) for m in kwargs["messages"]])
            return _build_round_response(len(recorded_messages))

        monkeypatch.setattr(AsyncCompletions, "create", fake_openai_create)
    else:

        async def fake_litellm_acompletion(**kwargs):
            recorded_messages.append([dict(m) for m in kwargs["messages"]])
            return _build_round_response(len(recorded_messages))

        monkeypatch.setattr(
            "openviking.models.vlm.backends.litellm_vlm.acompletion",
            fake_litellm_acompletion,
        )

    vlm_config = {
        "provider": provider,
        "model": model,
        "api_key": "test-key",
        "max_retries": 0,
    }
    if provider == "openai":
        vlm_config["api_base"] = "https://api.deepseek.com/v1"

    vlm = VLMFactory.create(vlm_config)
    adapter = VLMProviderAdapter(vlm, default_model=model)
    cfg = Config()
    cfg.agents.provider = provider
    cfg.agents.model = model
    bus = MagicMock()
    bus.publish_inbound = AsyncMock()
    manager = SubagentManager(
        provider=adapter,
        workspace=tmp_path,
        bus=bus,
        config=cfg,
        model=model,
    )
    session_key = SessionKey(type="cli", channel_id="default", chat_id=f"subagent-{provider}")
    try:
        await manager._run_subagent(
            task_id=f"t-{provider}",
            task="inspect workspace",
            label="test",
            session_key=session_key,
        )
    finally:
        vlm.close()

    assert len(recorded_messages) == 2
    assistant_turns = [m for m in recorded_messages[1] if m.get("role") == "assistant"]
    assert len(assistant_turns) == 1
    assert assistant_turns[0].get("reasoning_content") == "need to inspect workspace first"
    assert assistant_turns[0]["tool_calls"][0]["function"]["name"] == "list_dir"
    assert any(
        m.get("role") == "tool" and m.get("tool_call_id") == "call_1" for m in recorded_messages[1]
    )
    bus.publish_inbound.assert_awaited_once()
