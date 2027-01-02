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
    ("backend", "model", "expected_provider", "expect_reasoning", "inherit_root"),
    [
        ("openai", "deepseek-chat", "deepseek", True, False),
        ("litellm", "deepseek/deepseek-reasoner", "deepseek", True, False),
        ("litellm", "openai/deepseek-reasoner", "deepseek", True, False),
        ("litellm", "deepseek-reasoner", "deepseek", True, True),
        ("openai", "gpt-4o-mini", "openai", False, False),
    ],
)
def test_config_provider_mapping_controls_session_history_reasoning(
    backend, model, expected_provider, expect_reasoning, inherit_root
):
    from vikingbot.config.schema import Config

    from openviking_cli.utils.config.vlm_config import VLMConfig

    cfg = Config()
    if inherit_root:
        cfg.agents.model = ""
        cfg.set_inherits_root_vlm(True)
        cfg.set_root_vlm_config(VLMConfig(provider=backend, model=model, api_key="test-key"))
    else:
        cfg.agents.provider = backend
        cfg.agents.model = model
        cfg.agents.api_key = "test-key"

    assert cfg.get_provider_name() == expected_provider
    session = Session(key=SessionKey(type="cli", channel_id="default", chat_id="deepseek-hist"))
    session.add_message("user", "hello")
    session.add_message("assistant", "hi", reasoning_content="chain of thought")
    history = session.get_history(provider_name=cfg.get_provider_name())
    assert history[1].get("reasoning_content") == ("chain of thought" if expect_reasoning else None)


@pytest.mark.asyncio
async def test_litellm_vlm_adapter_chat_stream_preserves_reasoning_content(monkeypatch):
    import litellm
    from vikingbot.providers.vlm_adapter import VLMProviderAdapter

    from openviking.models.vlm import VLMFactory

    sdk_response = litellm.ModelResponse(
        id="litellm-stream-1",
        model="deepseek/deepseek-reasoner",
        choices=[
            {
                "index": 0,
                "finish_reason": "stop",
                "message": {"role": "assistant", "content": "ok", "reasoning_content": "thought"},
            }
        ],
    )
    monkeypatch.setattr(
        "openviking.models.vlm.backends.litellm_vlm.acompletion",
        AsyncMock(return_value=sdk_response),
    )
    vlm = VLMFactory.create(
        {
            "provider": "litellm",
            "model": "deepseek/deepseek-reasoner",
            "api_key": "test-key",
            "max_retries": 0,
        }
    )
    adapter = VLMProviderAdapter(vlm, default_model="deepseek/deepseek-reasoner")
    events = [
        event async for event in adapter.chat_stream(messages=[{"role": "user", "content": "hi"}])
    ]
    assert len(events) == 1
    assert events[0].type == "response"
    assert events[0].response is not None
    assert events[0].response.reasoning_content == "thought"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("provider", "model", "use_provider_specific_fields"),
    [
        ("openai", "deepseek-reasoner", False),
        ("litellm", "deepseek/deepseek-reasoner", False),
        ("deepseek", "deepseek-reasoner", True),
    ],
)
async def test_subagent_preserves_reasoning_content_end_to_end_across_tool_rounds(
    tmp_path, monkeypatch, provider, model, use_provider_specific_fields
):
    import litellm
    from openai.resources.chat.completions import AsyncCompletions
    from openai.types.chat import ChatCompletion
    from vikingbot.agent.subagent import SubagentManager
    from vikingbot.config.schema import Config
    from vikingbot.providers.vlm_adapter import VLMProviderAdapter

    from openviking.models.vlm import VLMFactory

    recorded_messages: list[list[dict]] = []
    tool_args = json.dumps({"path": str(tmp_path)})

    def _build_response(round_num: int):
        if round_num == 1:
            msg: dict = {
                "role": "assistant",
                "content": "",
                "tool_calls": [
                    {
                        "id": "call_1",
                        "type": "function",
                        "function": {"name": "list_dir", "arguments": tool_args},
                    }
                ],
            }
            if use_provider_specific_fields:
                msg["provider_specific_fields"] = {"reasoning_content": "inspect workspace first"}
            else:
                msg["reasoning_content"] = "inspect workspace first"
            finish = "tool_calls"
        else:
            msg = {"role": "assistant", "content": "done", "reasoning_content": "finished"}
            finish = "stop"
        choice = {"index": 0, "finish_reason": finish, "message": msg}
        if provider == "openai":
            return ChatCompletion.model_validate(
                {
                    "id": f"oai-{round_num}",
                    "object": "chat.completion",
                    "created": 1,
                    "model": model,
                    "choices": [choice],
                }
            )
        return litellm.ModelResponse(id=f"lf-{round_num}", model=model, choices=[choice])

    async def fake_call(*_args, **kwargs):
        recorded_messages.append([dict(m) for m in kwargs["messages"]])
        return _build_response(len(recorded_messages))

    if provider == "openai":
        monkeypatch.setattr(AsyncCompletions, "create", fake_call)
    else:
        monkeypatch.setattr("openviking.models.vlm.backends.litellm_vlm.acompletion", fake_call)

    vlm_cfg = {"provider": provider, "model": model, "api_key": "test-key", "max_retries": 0}
    if provider == "openai":
        vlm_cfg["api_base"] = "https://api.deepseek.com/v1"
    vlm = VLMFactory.create(vlm_cfg)
    cfg = Config()
    cfg.agents.provider, cfg.agents.model = provider, model
    bus = Mock(publish_inbound=AsyncMock())
    manager = SubagentManager(
        provider=VLMProviderAdapter(vlm, default_model=model),
        workspace=tmp_path,
        bus=bus,
        config=cfg,
        model=model,
    )
    try:
        await manager._run_subagent(
            task_id=f"t-{provider}",
            task="inspect workspace",
            label="test",
            session_key=SessionKey(type="cli", channel_id="default", chat_id=f"sub-{provider}"),
        )
    finally:
        vlm.close()

    assert len(recorded_messages) == 2
    assistant_turns = [m for m in recorded_messages[1] if m.get("role") == "assistant"]
    assert len(assistant_turns) == 1
    assert assistant_turns[0].get("reasoning_content") == "inspect workspace first"
    assert any(
        m.get("role") == "tool" and m.get("tool_call_id") == "call_1" for m in recorded_messages[1]
    )
    bus.publish_inbound.assert_awaited_once()
