"""Tau2 user simulator requests carry a per-rollout prompt_cache_key."""

from __future__ import annotations

import json
from copy import deepcopy
from types import SimpleNamespace
from unittest.mock import Mock

import pytest

from benchmark.tau2.common.tau2_env import tau2_environment as env_module


@pytest.fixture
def gym(monkeypatch):
    from tau2 import config

    defaults = {"temperature": 0.3, "extra_body": {"custom": 1}}
    monkeypatch.setattr(config, "DEFAULT_LLM_ARGS_USER", defaults)
    monkeypatch.delenv("TAU2_USER_LLM_ARGS", raising=False)
    monkeypatch.delenv("TAU2_USER_LLM", raising=False)
    constructor = Mock(return_value=SimpleNamespace(_get_orchestrator=Mock()))
    monkeypatch.setattr(env_module, "AgentGymEnv", constructor)
    monkeypatch.setattr(env_module, "_install_tau2_litellm_rate_limit_retry", lambda: None)
    monkeypatch.setattr(env_module, "_install_tau2_litellm_unknown_cost_suppression", lambda: None)

    def user_args(domain="airline", task_id="7"):
        env_module._GymTau2BenchEnv(domain, task_id)
        return constructor.call_args.kwargs["user_llm_args"]

    user_args.defaults = defaults
    return user_args


def test_default_args_get_unique_key_without_mutating_defaults(gym):
    original = deepcopy(gym.defaults)

    first, second = gym(), gym()

    key = first["extra_body"]["prompt_cache_key"]
    assert key.startswith("tau2-user:airline:7:") and len(key.rsplit(":", 1)[1]) == 12
    assert key != second["extra_body"]["prompt_cache_key"]
    assert first["extra_body"]["thinking"] == {"type": "enabled"}
    assert first["extra_body"]["custom"] == 1
    assert gym.defaults == original


def test_env_args_keep_extra_body_and_existing_key(gym, monkeypatch):
    monkeypatch.setenv("TAU2_USER_LLM_ARGS", json.dumps({"extra_body": {"thinking": "x"}}))
    assert gym("retail", "3")["extra_body"]["thinking"] == "x"
    assert gym("retail", "3")["extra_body"]["prompt_cache_key"].startswith("tau2-user:retail:3:")

    monkeypatch.setenv("TAU2_USER_LLM_ARGS", json.dumps({"extra_body": {"prompt_cache_key": "k"}}))
    assert gym()["extra_body"] == {"prompt_cache_key": "k"}


def test_non_openai_user_llm_gets_no_key(gym, monkeypatch):
    monkeypatch.setenv("TAU2_USER_LLM", "anthropic/some-model")
    assert "prompt_cache_key" not in gym()["extra_body"]


def test_litellm_openai_route_sends_key_in_request_body(gym):
    import httpx
    from litellm import completion
    from openai import OpenAI

    bodies = []

    def respond(request):
        body = json.loads(request.content)
        bodies.append(body)
        return httpx.Response(
            200,
            json={
                "id": "offline",
                "object": "chat.completion",
                "created": 0,
                "model": body["model"],
                "choices": [
                    {
                        "index": 0,
                        "message": {"role": "assistant", "content": "hi"},
                        "finish_reason": "stop",
                    }
                ],
                "usage": {"prompt_tokens": 1, "completion_tokens": 1, "total_tokens": 2},
            },
        )

    args = gym()
    with httpx.Client(transport=httpx.MockTransport(respond)) as http:
        client = OpenAI(api_key="offline", base_url="https://example.invalid/v1", http_client=http)
        completion(
            model=env_module.DEFAULT_TAU2_USER_LLM,
            messages=[{"role": "user", "content": "hello"}],
            client=client,
            caching=False,
            **args,
        )

    assert bodies[0]["prompt_cache_key"] == args["extra_body"]["prompt_cache_key"]
    assert bodies[0]["thinking"] == {"type": "enabled"}
