"""Tau2 done cannot preempt the customer; rollout iteration defaults stay aligned."""

from __future__ import annotations

import asyncio
import json
from types import SimpleNamespace
from unittest.mock import Mock

import pytest

from benchmark.tau2.common.tau2_env import tau2_environment as env_module
from benchmark.tau2.train.rollout_executor import make_tau2_rollout_executor
from benchmark.tau2.train.rollout_executor_vikingbot import (
    VikingBotTau2RolloutExecutor,
    _AsyncRWLock,
    _make_tau2_tool,
)
from openviking.session.train.batch_runner import (
    BatchTrainEvalConfig,
    _train_rollout_cache_key_prefix,
)
from openviking.session.train.domain import DEFAULT_MAX_ROLLOUT_ITERATIONS
from openviking.session.train.run_batch_train_eval import parse_args


@pytest.fixture
def gym_factory(monkeypatch):
    def create():
        return _make_gym(monkeypatch)

    return create


@pytest.fixture
def gym(gym_factory):
    return gym_factory()


def _make_gym(monkeypatch):
    from tau2.data_model.message import AssistantMessage

    calls = []
    raw = SimpleNamespace(
        _orchestrator=SimpleNamespace(
            agent=SimpleNamespace(is_stop=lambda message: False), user_dialogue_closed=False
        ),
        _get_orchestrator=lambda: SimpleNamespace(run=lambda: None),
        transfer_result="Transfer successful",
        replies=iter([("Please add two checked bags.", False), ("###STOP###", True)]),
    )
    done_schema = {
        "type": "function",
        "function": {"name": "done", "description": "Finish", "parameters": {}},
    }
    raw.reset = Mock(
        return_value=(
            "user: Hello",
            {
                "task": SimpleNamespace(evaluation_criteria=[], user_scenario="scenario"),
                "simulation_run": None,
                "policy": "policy",
                "tools": [SimpleNamespace(openai_schema=done_schema)],
            },
        )
    )

    def step(action):
        calls.append(action)
        if action.startswith("{"):
            name = json.loads(action)["name"]
            if name == "done":
                return "tool: stale observation", 0.0, True, False, {}
            if name == "transfer_to_human_agents":
                # A successful transfer is NOT a terminal step in real Tau2 Gym.
                return f"tool: {raw.transfer_result}", 0.0, False, False, {}
            return "tool: updated", 0.0, False, False, {}
        if raw._orchestrator.agent.is_stop(AssistantMessage(role="assistant", content=action)):
            # Gym retains the previous observation when the agent stops; it isn't a user reply.
            return f"tool: {raw.transfer_result}", 0.0, True, False, {}
        response, terminal = next(raw.replies)
        return f"user: {response}", 0.0, terminal, False, {}

    raw.step = Mock(side_effect=step)
    monkeypatch.setattr(env_module, "AgentGymEnv", lambda **kwargs: raw)
    monkeypatch.setattr(env_module, "_install_tau2_litellm_rate_limit_retry", lambda: None)
    monkeypatch.setattr(env_module, "_install_tau2_litellm_unknown_cost_suppression", lambda: None)
    adapter = env_module._GymTau2BenchEnv("airline", "offline")
    adapter.reset()
    return adapter, raw, calls


def test_done_requires_customer_termination_not_just_a_successful_write(gym):
    adapter, raw, calls = gym
    assert "communicate_with_user" in adapter.tool_schemas[0]["function"]["description"]
    assert adapter.tool_call("done", {}).startswith("Error: USER_CONVERSATION_ACTIVE")
    raw.step.assert_not_called()

    assert adapter.tool_call("update_reservation_flights", {}) == "updated"
    assert adapter.tool_call("done", {}).startswith("Error:")
    assert not adapter.terminated
    assert len(calls) == 1

    assert adapter.tool_call("communicate_with_user", {"content": "Flights changed."}) == (
        "Please add two checked bags."
    )
    assert adapter.tool_call("done", {}).startswith("Error:")
    assert not adapter.terminated
    adapter.tool_call("update_reservation_baggages", {})
    assert adapter.tool_call("done", {}).startswith("Error:")
    assert adapter.tool_call("communicate_with_user", {"content": "Bags added."}) == "###STOP###"
    assert adapter.terminated
    assert adapter.tool_call("done", {}) == "Task Terminated"
    assert len(calls) == 4


@pytest.mark.parametrize("marker", ["###STOP###", "###TRANSFER###", "###OUT-OF-SCOPE###"])
def test_done_still_allows_existing_terminal_states(gym, marker):
    adapter, raw, calls = gym
    raw.replies = iter([(marker, True)])
    assert adapter.tool_call("communicate_with_user", {"content": "Result"}) == marker
    assert adapter.tool_call("done", {}) == "Task Terminated"
    assert len(calls) == 1


def test_done_after_human_transfer_does_not_require_another_user_message(gym):
    adapter, _, calls = gym
    assert adapter.tool_call("transfer_to_human_agents", {}) == "Transfer successful"
    assert not adapter.terminated
    assert adapter.tool_call("done", {}) == "Task Terminated"
    assert adapter.terminated
    assert len(calls) == 2


def test_handoff_notice_ends_without_generating_a_user_reply(gym):
    adapter, raw, calls = gym
    raw.replies = iter([])  # Asking the simulator again must fail this test.
    adapter.tool_call("transfer_to_human_agents", {})
    assert adapter.tool_call("communicate_with_user", {"content": "Transferring you now."}) == (
        "Task Terminated"
    )
    assert adapter.terminated
    assert adapter.tool_call("done", {}) == "Task Terminated"
    assert len(calls) == 2


@pytest.mark.parametrize("result", ["Error: Transfer failed", "Transfer unsuccessful", ""])
def test_unsuccessful_transfer_does_not_allow_done(gym, result):
    adapter, raw, calls = gym
    raw.transfer_result = result
    adapter.tool_call("transfer_to_human_agents", {})
    assert not adapter.terminated
    assert adapter.tool_call("done", {}).startswith("Error: USER_CONVERSATION_ACTIVE")
    assert adapter.tool_call("communicate_with_user", {"content": "Let me try again."}) == (
        "Please add two checked bags."
    )
    assert not adapter.terminated
    assert len(calls) == 2


def test_handoff_state_is_isolated_and_reset(gym_factory):
    transferred, _, _ = gym_factory()
    other, _, _ = gym_factory()
    transferred.tool_call("transfer_to_human_agents", {})
    assert other.tool_call("done", {}).startswith("Error: USER_CONVERSATION_ACTIVE")
    assert other.tool_call("communicate_with_user", {"content": "Anything else?"}) == (
        "Please add two checked bags."
    )
    assert transferred.tool_call("done", {}) == "Task Terminated"

    transferred.reset()
    assert not transferred.terminated
    assert transferred.tool_call("done", {}).startswith("Error: USER_CONVERSATION_ACTIVE")
    assert transferred.tool_call("communicate_with_user", {"content": "New conversation."}) == (
        "Please add two checked bags."
    )


@pytest.fixture
def real_gym(monkeypatch):
    from tau2.data_model.message import AssistantMessage
    from tau2.gym.gym_agent import AgentGymEnv
    from tau2.user import user_simulator

    # Keep the real tools, orchestrator and background thread; no model or judge calls.
    generate = Mock(
        side_effect=[AssistantMessage(role="assistant", content="Please transfer me to a human.")]
    )
    monkeypatch.setattr(user_simulator, "generate", generate)
    monkeypatch.setattr(AgentGymEnv, "_get_reward", Mock(return_value=(0.0, "{}")))
    monkeypatch.setattr(env_module, "_install_tau2_litellm_rate_limit_retry", lambda: None)
    monkeypatch.setattr(env_module, "_install_tau2_litellm_unknown_cost_suppression", lambda: None)
    monkeypatch.setenv("TAU2_USER_LLM", "openai/offline")
    adapter = env_module._GymTau2BenchEnv("airline", "39")
    try:
        adapter.reset()
        yield adapter, generate
    finally:
        # Also clean up when a regression fails an assertion before the Gym has stopped.
        thread = adapter.env._orchestrator_thread
        if thread is not None:
            if thread.is_alive() and not adapter.env._simulation_done.is_set():
                adapter.env.step(json.dumps({"name": "done", "arguments": {}}))
            thread.join(timeout=5)
            assert not thread.is_alive()


@pytest.mark.parametrize("final_tool", ["communicate_with_user", "done"])
def test_real_gym_handoff_preserves_trajectory_and_finishes_thread(real_gym, final_tool):
    from inspect import getattr_static

    from tau2.data_model.simulation import TerminationReason

    adapter, generate = real_gym
    agent_class = type(adapter.env._orchestrator.agent)
    class_stop_handler = getattr_static(agent_class, "is_stop")
    notice = "YOU ARE BEING TRANSFERRED TO A HUMAN AGENT. PLEASE HOLD ON."
    assert adapter.tool_call("transfer_to_human_agents", {"summary": "Requested human help."}) == (
        "Transfer successful"
    )
    assert not adapter.terminated
    assert not adapter.env._simulation_done.is_set()
    assert generate.call_count == 1

    arguments = {"content": notice} if final_tool == "communicate_with_user" else {}
    assert adapter.tool_call(final_tool, arguments) == "Task Terminated"
    assert adapter.terminated
    assert adapter.execution_error is None
    assert adapter.env._simulation_done.is_set()
    adapter.env._orchestrator_thread.join(timeout=5)
    assert not adapter.env._orchestrator_thread.is_alive()
    assert generate.call_count == 1  # No post-transfer user generation, even without a marker.
    assert getattr_static(agent_class, "is_stop") is class_stop_handler
    simulation = adapter.env._simulation_run
    assert simulation.termination_reason == TerminationReason.AGENT_STOP
    assert sum(m.role == "assistant" and m.content == notice for m in simulation.messages) == (
        1 if final_tool == "communicate_with_user" else 0
    )
    assert not any(m.role == "user" and m.content == "###TRANSFER###" for m in simulation.messages)


def test_real_gym_transfer_error_does_not_allow_done(real_gym):
    adapter, generate = real_gym
    # Missing the required summary exercises the real toolkit's error response.
    assert adapter.tool_call("transfer_to_human_agents", {}) != "Transfer successful"
    assert adapter.env._orchestrator.trajectory[-1].error is True
    assert not adapter.terminated
    assert adapter.tool_call("done", {}).startswith("Error: USER_CONVERSATION_ACTIVE")
    assert generate.call_count == 1


def test_real_gym_reset_restores_ordinary_done_guard(real_gym):
    from tau2.data_model.message import AssistantMessage

    adapter, generate = real_gym
    old_agent = adapter.env._orchestrator.agent
    adapter.tool_call("transfer_to_human_agents", {"summary": "Requested human help."})
    assert adapter.tool_call("done", {}) == "Task Terminated"
    generate.side_effect = [AssistantMessage(role="assistant", content="Please change my flight.")]
    adapter.reset()
    assert adapter.env._orchestrator.agent is not old_agent
    assert not adapter.terminated
    assert adapter.tool_call("done", {}).startswith("Error: USER_CONVERSATION_ACTIVE")
    assert generate.call_count == 2


@pytest.mark.asyncio
@pytest.mark.parametrize("done_first", [True, False])
async def test_done_cannot_bypass_guard_in_a_parallel_write_batch(gym, done_first):
    adapter, _, calls = gym
    lock = _AsyncRWLock()
    provider = SimpleNamespace(call_tool=adapter.tool_call)

    def tool(name):
        return _make_tau2_tool(
            {"function": {"name": name, "parameters": {"type": "object", "properties": {}}}},
            provider,
            tool_lock=lock,
            is_write_tool=True,
        )

    names = (
        ["done", "update_reservation_flights"]
        if done_first
        else ["update_reservation_flights", "done"]
    )
    results = await asyncio.gather(*(tool(name).execute(None) for name in names))
    assert results[names.index("done")].startswith("Error:")
    assert results[names.index("update_reservation_flights")] == "updated"
    assert not adapter.terminated
    assert len(calls) == 1


def test_all_rollout_entry_defaults_are_100_and_old_30_cache_does_not_match(monkeypatch):
    monkeypatch.setattr(
        "sys.argv", ["run_batch_train_eval", "--dataset", "tau2", "--domain", "airline"]
    )
    config = BatchTrainEvalConfig(dataset="tau2", domain="airline")
    assert DEFAULT_MAX_ROLLOUT_ITERATIONS == 100
    assert parse_args().max_iterations == 100
    assert config.max_iterations == 100
    assert VikingBotTau2RolloutExecutor().max_iterations == 100
    assert make_tau2_rollout_executor(backend="vikingbot").max_iterations == 100
    assert _train_rollout_cache_key_prefix(config) != _train_rollout_cache_key_prefix(
        BatchTrainEvalConfig(dataset="tau2", domain="airline", max_iterations=30)
    )


def test_explicit_iteration_limit_is_preserved(monkeypatch):
    monkeypatch.setattr(
        "sys.argv",
        [
            "run_batch_train_eval",
            "--dataset",
            "tau2",
            "--domain",
            "airline",
            "--max-iterations",
            "17",
        ],
    )
    assert parse_args().max_iterations == 17
    assert (
        BatchTrainEvalConfig(dataset="tau2", domain="airline", max_iterations=17).max_iterations
        == 17
    )
    assert (
        make_tau2_rollout_executor(
            backend="vikingbot", options={"max_iterations": 17}
        ).max_iterations
        == 17
    )


def test_standalone_runner_uses_same_default_without_initializing_real_services(
    monkeypatch, tmp_path
):
    from benchmark.tau2.vikingbot.scripts import vikingbot_tau2_runner as runner

    config = SimpleNamespace(
        bot_data_path=tmp_path,
        workspace_path=tmp_path,
        agents=SimpleNamespace(model="offline", memory_window=20, gen_image_model="offline"),
        tools=SimpleNamespace(web=SimpleNamespace(search=SimpleNamespace(api_key="")), exec=None),
    )
    monkeypatch.setattr(runner, "ensure_config", lambda _: config)
    monkeypatch.setattr(runner, "_init_bot_data", lambda _: None)
    for name in (
        "MessageBus",
        "SessionManager",
        "SandboxManager",
        "_make_provider",
        "get_source_workspace_path",
    ):
        monkeypatch.setattr(runner, name, Mock(return_value=None))
    constructor = Mock(return_value=SimpleNamespace())
    monkeypatch.setattr(runner, "AgentLoop", constructor)

    runner._build_agent(None)

    assert constructor.call_args.kwargs["max_iterations"] == 100
