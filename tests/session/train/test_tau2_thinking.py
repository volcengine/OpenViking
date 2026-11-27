"""Tau2 enables agent and user thinking without changing global defaults."""

from __future__ import annotations

from copy import deepcopy
from types import SimpleNamespace
from unittest.mock import Mock

import pytest

from benchmark.tau2.common.tau2_env import tau2_environment as env_module
from benchmark.tau2.train.rollout_executor_native import (
    NativeTau2RolloutExecutor,
    _resolve_llm_runtime_config,
)


@pytest.mark.parametrize("enabled", [True, False])
@pytest.mark.parametrize(
    "extra_body",
    [None, {"thinking": {"type": "enabled"}, "custom": 1}, {"thinking": {"type": "disabled"}}],
)
def test_tau2_llm_args_set_thinking_without_mutating_input(extra_body, enabled):
    args = {
        "temperature": 0.2,
        "max_tokens": 4096,
        "thinking": {"type": "enabled"},
        "reasoning_effort": "high",
        "extra_body": extra_body,
    }
    original = deepcopy(args)

    result = env_module._tau2_llm_args_with_thinking(args, enabled=enabled)

    assert result == {
        "temperature": 0.2,
        "max_tokens": 4096,
        "extra_body": {
            **(extra_body or {}),
            "thinking": {"type": "enabled" if enabled else "disabled"},
        },
    }
    assert args == original


def test_native_rollout_enables_agent_and_user_thinking_after_option_merge(monkeypatch):
    from tau2 import config

    defaults = {"temperature": 0.0, "extra_body": {"thinking": {"type": "disabled"}}}
    options = {"max_tokens": 4096, "reasoning_effort": "high"}
    original_defaults = deepcopy(defaults)
    original_options = deepcopy(options)
    monkeypatch.setattr(config, "DEFAULT_LLM_ARGS_AGENT", defaults)
    monkeypatch.setattr(config, "DEFAULT_LLM_ARGS_USER", defaults)
    executor = NativeTau2RolloutExecutor(agent_llm_args=options, user_llm_args=options)

    _, agent_args, _, user_args = _resolve_llm_runtime_config(executor)

    for args in (agent_args, user_args):
        assert args == {
            "temperature": 0.0,
            "max_tokens": 4096,
            "extra_body": {"thinking": {"type": "enabled"}},
        }
    assert defaults == original_defaults
    assert options == original_options


def test_gym_user_simulator_enables_thinking_and_preserves_defaults(monkeypatch):
    from tau2 import config

    defaults = {"temperature": 0.3, "extra_body": {"custom": 1, "thinking": {"type": "disabled"}}}
    original = deepcopy(defaults)
    monkeypatch.setattr(config, "DEFAULT_LLM_ARGS_USER", defaults)
    monkeypatch.setenv("TAU2_USER_LLM", "openai/doubao-test-user")
    gym_constructor = Mock(return_value=SimpleNamespace(_get_orchestrator=Mock()))
    monkeypatch.setattr(env_module, "AgentGymEnv", gym_constructor)
    monkeypatch.setattr(env_module, "_install_tau2_litellm_rate_limit_retry", lambda: None)
    monkeypatch.setattr(env_module, "_install_tau2_litellm_unknown_cost_suppression", lambda: None)

    env_module._GymTau2BenchEnv("airline", "offline")

    gym_constructor.call_args.kwargs["user_llm_args"]["extra_body"].pop("prompt_cache_key")
    assert gym_constructor.call_args.kwargs == {
        "defer_user_stop": True,
        "domain": "airline",
        "task_id": "offline",
        "user_llm": "openai/doubao-test-user",
        "user_llm_args": {
            "temperature": 0.3,
            "extra_body": {"custom": 1, "thinking": {"type": "enabled"}},
        },
    }
    assert defaults == original


@pytest.mark.parametrize("entrypoint", ["train", "standalone"])
@pytest.mark.parametrize("thinking", [True, False])
def test_tau2_bot_builders_enable_thinking_before_provider_creation(
    monkeypatch, tmp_path, entrypoint, thinking
):
    from vikingbot.config.schema import AgentsConfig

    from benchmark.tau2.train import rollout_executor_vikingbot as train
    from benchmark.tau2.vikingbot.scripts import vikingbot_tau2_runner as standalone

    config = SimpleNamespace(
        bot_data_path=tmp_path,
        workspace_path=tmp_path,
        agents=AgentsConfig(thinking=thinking),
        tools=SimpleNamespace(web=SimpleNamespace(search=SimpleNamespace(api_key="")), exec=None),
    )

    def make_provider(bot_config):
        assert bot_config.agents.thinking is True
        return "offline-provider"

    imports = {
        "ensure_config": Mock(return_value=config),
        "_make_provider": Mock(side_effect=make_provider),
        "AgentLoop": Mock(return_value=SimpleNamespace()),
        **{
            name: Mock(return_value=None)
            for name in (
                "_init_bot_data",
                "MessageBus",
                "SessionManager",
                "SandboxManager",
                "get_source_workspace_path",
            )
        },
    }
    if entrypoint == "train":
        monkeypatch.setattr(train, "_vikingbot_imports", lambda: imports)
        train._build_agent(None, max_iterations=17)
    else:
        for name, value in imports.items():
            monkeypatch.setattr(standalone, name, value)
        standalone._build_agent(None)

    imports["_make_provider"].assert_called_once_with(config)
    assert imports["AgentLoop"].call_args.kwargs["provider"] == "offline-provider"
    assert AgentsConfig().thinking is True


@pytest.mark.parametrize("role", ["agent", "user"])
def test_tau2_litellm_http_request_enables_thinking_for_each_role(role):
    import json

    import httpx
    from litellm import completion
    from openai import OpenAI

    requests = []

    def respond(request):
        body = json.loads(request.content)
        requests.append(body)
        return httpx.Response(
            200,
            json={
                "id": "offline-response",
                "object": "chat.completion",
                "created": 0,
                "model": body["model"],
                "choices": [
                    {
                        "index": 0,
                        "message": {"role": "assistant", "content": "hello"},
                        "finish_reason": "stop",
                    }
                ],
                "usage": {"prompt_tokens": 1, "completion_tokens": 1, "total_tokens": 2},
            },
        )

    _, agent_args, _, user_args = _resolve_llm_runtime_config(
        NativeTau2RolloutExecutor(
            agent_llm_args={
                "reasoning_effort": "high",
                "extra_body": {"thinking": {"type": "disabled"}},
            },
            user_llm_args={
                "reasoning_effort": "high",
                "extra_body": {"thinking": {"type": "disabled"}},
            },
        )
    )
    with httpx.Client(transport=httpx.MockTransport(respond)) as http:
        client = OpenAI(
            api_key="offline-test-key", base_url="https://example.invalid/v1", http_client=http
        )
        completion(
            model="openai/doubao-seed-2-0-code-preview-260215",
            messages=[{"role": "user", "content": "hello"}],
            client=client,
            caching=False,
            **(agent_args if role == "agent" else user_args),
        )

    assert len(requests) == 1
    assert requests[0]["thinking"] == {"type": "enabled"}
    assert "reasoning_effort" not in requests[0]
