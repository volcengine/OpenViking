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
