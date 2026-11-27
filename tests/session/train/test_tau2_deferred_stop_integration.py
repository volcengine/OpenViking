"""Exercise #6703 against the real Gym without model calls or external services."""

from __future__ import annotations

import asyncio
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest
from tau2.data_model.message import UserMessage
from tau2.gym.gym_agent import AgentGymEnv
from tau2.user.user_simulator import UserSimulator

from benchmark.tau2.common.tau2_env import tau2_environment as env_module
from benchmark.tau2.common.tau2_env.tau2_tool_provider import Tau2BenchToolProvider
from benchmark.tau2.train import rollout_executor_vikingbot as executor
from openviking.message import ToolPart
from openviking.session.train import Case, ExecutionContext, Rubric


@pytest.mark.parametrize("ending", ["done", "max_steps", "agent_error"])
@pytest.mark.parametrize(
    "reply",
    ["###STOP###", "Yes, please proceed. ###STOP###", "###TRANSFER###", "###OUT-OF-SCOPE###"],
)
def test_real_provider_defers_stop_and_preserves_authorized_actions(monkeypatch, ending, reply):
    replies = iter(["Create Important Meeting for user_1.", reply])
    generate = Mock(
        side_effect=lambda message, state: (UserMessage(role="user", content=next(replies)), state)
    )
    monkeypatch.setattr(UserSimulator, "generate_next_message", generate)
    monkeypatch.setattr(AgentGymEnv, "_get_reward", lambda self: (0.0, "{}"))
    monkeypatch.setattr(env_module, "_install_tau2_litellm_rate_limit_retry", lambda: None)
    monkeypatch.setattr(env_module, "_install_tau2_litellm_unknown_cost_suppression", lambda: None)
    provider = Tau2BenchToolProvider("mock", "create_task_1")
    try:
        provider.reset()
        raw = provider.env.env
        assert raw.defer_user_stop
        assert provider.call_tool("done", {}).startswith("Error: USER_CONVERSATION_ACTIVE")
        assert provider.call_tool("communicate_with_user", {"content": "May I create it?"}) == reply
        assert generate.call_count == 2
        if "###STOP###" not in reply:
            assert provider.env.terminated
            assert provider.call_tool("create_task", {}) == "Task Terminated"
            assert raw._simulation_run.termination_reason == "user_stop"
            return

        assert raw._orchestrator.user_dialogue_closed
        assert not provider.env.terminated
        denied = provider.call_tool("communicate_with_user", {"content": "Please confirm again."})
        assert denied.startswith("Error: User dialogue is closed.")
        assert generate.call_count == 2
        result = provider.call_tool(
            "create_task", {"user_id": "user_1", "title": "Important Meeting"}
        )
        assert "Important Meeting" in result
        assert any(
            t.title == "Important Meeting"
            for t in raw._orchestrator.environment.tools.db.tasks.values()
        )
        if ending == "done":
            assert provider.call_tool("done", {})
        else:
            provider.close(termination_reason=ending)
        assert provider.env.terminated
        assert raw._simulation_run.termination_reason == (
            "agent_stop" if ending == "done" else ending
        )
        assert sum(m.role == "user" for m in raw._simulation_run.messages) == 2
    finally:
        provider.close(termination_reason="agent_error")
    assert not raw._orchestrator_thread.is_alive()


@pytest.mark.parametrize("result", [None, "", "Task Terminated", "Error: order not found"])
def test_tool_record_is_always_an_assistant_action(result):
    messages = executor._build_rollout_messages(
        system_prompt="policy",
        user_prompt="request",
        final_content=None,
        tools_used=[
            {"tool_name": "get_order_details", "args": {"order_id": "one"}, "result": result}
        ],
    )
    assert messages[-1].role == "assistant"
    assert isinstance(messages[-1].parts[0], ToolPart)


@pytest.mark.parametrize("result", ["Error: User dialogue is closed.", "Task Terminated"])
def test_rejected_communication_is_not_exported_as_customer_dialogue(result):
    messages = executor._build_rollout_messages(
        system_prompt="policy",
        user_prompt="request",
        final_content=None,
        tools_used=[
            {
                "tool_name": "communicate_with_user",
                "args": {"content": "Please confirm again."},
                "result": result,
            }
        ],
    )
    assert len(messages) == 3
    action = messages[-1]
    assert action.role == "assistant"
    assert isinstance(action.parts[0], ToolPart)
    assert action.parts[0].tool_output == result
    assert action.parts[0].tool_input == {"content": "Please confirm again."}


@pytest.mark.parametrize(
    "result,terminated,expected",
    [("", True, "Task Terminated"), ("", False, ""), ("Error: failed", True, "Error: failed")],
)
def test_empty_terminal_reply_is_normalized_without_hiding_errors(result, terminated, expected):
    env = env_module.Tau2BenchEnv.__new__(env_module.Tau2BenchEnv)
    env._impl = SimpleNamespace(terminated=terminated, tool_call=lambda *args: result)
    assert env.tool_call("done", {}) == expected


def test_provider_can_close_after_reset_failure(monkeypatch):
    raw = SimpleNamespace(reset=Mock(side_effect=RuntimeError("reset failed")), close=Mock())
    monkeypatch.setattr(
        "benchmark.tau2.common.tau2_env.tau2_tool_provider.Tau2BenchEnv", lambda *args: raw
    )
    provider = Tau2BenchToolProvider("mock", "task")
    with pytest.raises(RuntimeError, match="reset failed"):
        provider.reset()
    provider.close(termination_reason="agent_error")
    raw.close.assert_called_once_with(termination_reason="agent_error")


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "phase", ["reset", "build", "run", "cancel", "reported_error", "success", "max_steps"]
)
async def test_executor_closes_before_evaluation_on_all_exit_paths(monkeypatch, phase):
    events = []
    raw = SimpleNamespace(terminated=False, execution_error=None)
    raw._get_reward = Mock(side_effect=lambda: (events.append("reward") or 1.0, {}))
    provider = SimpleNamespace(env=raw, policy="policy", user_query="request")
    provider.reset = Mock(side_effect=RuntimeError("reset failed") if phase == "reset" else None)
    provider.close = Mock(side_effect=lambda **kwargs: events.append("close"))
    monkeypatch.setattr(executor, "_tool_provider_cls", lambda: lambda *args, **kwargs: provider)
    agent = SimpleNamespace(_tau2_dag_runtime=None)
    monkeypatch.setattr(
        executor,
        "_build_agent",
        Mock(
            return_value=agent,
            side_effect=RuntimeError("build failed") if phase == "build" else None,
        ),
    )
    monkeypatch.setattr(executor, "_configure_tools", lambda *args, **kwargs: None)
    monkeypatch.setattr(
        executor,
        "_vikingbot_imports",
        lambda: {"SessionKey": lambda **kwargs: SimpleNamespace(**kwargs)},
    )
    failure = (
        {"source": "vikingbot_llm", "type": "AgentLLMError", "message": "failed"}
        if phase == "reported_error"
        else None
    )
    run = AsyncMock(
        return_value=(None, None, [], {}, 2 if phase == "max_steps" else 1, None, [], failure)
    )
    if phase == "run":
        run.side_effect = RuntimeError("run failed")
    elif phase == "cancel":
        run.side_effect = asyncio.CancelledError()
    monkeypatch.setattr(executor, "_run_agent", run)
    case = Case(
        name="offline",
        task_signature="offline",
        input={"domain": "airline", "task_id": "39", "task_no": 0, "data_split": "airline_train"},
        rubric=Rubric(name="r", description="r", criteria=[]),
    )
    context = ExecutionContext(policy_snapshot_id="offline")
    runner = executor.VikingBotTau2RolloutExecutor(max_iterations=2, log_timings=False)
    if phase in {"reset", "build", "run", "cancel"}:
        with pytest.raises(asyncio.CancelledError if phase == "cancel" else RuntimeError):
            await runner._execute_one_async(case, context)
    else:
        rollout = await runner._execute_one_async(case, context)
        assert rollout.metadata["execution_error"] == failure
    reason = (
        "agent_stop"
        if phase == "success"
        else "max_steps"
        if phase == "max_steps"
        else "agent_error"
    )
    provider.close.assert_called_once_with(termination_reason=reason)
    assert events == (["close", "reward"] if phase in {"success", "max_steps"} else ["close"])


def test_user_model_arguments_override_default_thinking(monkeypatch):
    observed = {}

    def gym(**kwargs):
        observed.update(kwargs)
        return SimpleNamespace(_get_orchestrator=lambda: None)

    monkeypatch.setattr(env_module, "AgentGymEnv", gym)
    monkeypatch.setattr(env_module, "_install_tau2_litellm_rate_limit_retry", lambda: None)
    monkeypatch.setattr(env_module, "_install_tau2_litellm_unknown_cost_suppression", lambda: None)
    monkeypatch.setenv(
        "TAU2_USER_LLM_ARGS",
        '{"temperature": 0.2, "extra_body": {"thinking": {"type": "disabled"}}}',
    )
    env_module._GymTau2BenchEnv("airline", "39")
    assert observed["defer_user_stop"] is True
    assert observed["user_llm_args"] == {
        "temperature": 0.2,
        "extra_body": {"thinking": {"type": "disabled"}},
    }


def test_user_model_arguments_require_an_object(monkeypatch):
    monkeypatch.setattr(env_module, "_install_tau2_litellm_rate_limit_retry", lambda: None)
    monkeypatch.setattr(env_module, "_install_tau2_litellm_unknown_cost_suppression", lambda: None)
    monkeypatch.setenv("TAU2_USER_LLM_ARGS", "[]")
    with pytest.raises(ValueError, match="JSON object"):
        env_module._GymTau2BenchEnv("airline", "39")


@pytest.mark.asyncio
async def test_standalone_loop_stops_on_done_without_automatic_memory_writes():
    from benchmark.tau2.vikingbot.scripts import vikingbot_tau2_runner as runner

    agent = SimpleNamespace(
        context=SimpleNamespace(build_messages=AsyncMock(return_value=[])),
        _run_agent_loop=AsyncMock(return_value=(None, None, [], {}, 1)),
    )
    result = await runner._run_agent(agent, "policy", "request", None, None, False, None)
    assert result == (None, None, [], {}, 1, None)
    options = agent._run_agent_loop.await_args.kwargs
    assert options["stop_tool_names"] == ["done"]
    assert options["inject_write_experience"] is False


@pytest.mark.parametrize("phase", ["reset", "build", "run", "success", "max_steps"])
def test_standalone_runner_closes_provider_before_scoring(monkeypatch, tmp_path, phase):
    from benchmark.tau2.vikingbot.scripts import vikingbot_tau2_runner as runner

    events = []
    reward = Mock(side_effect=lambda: (events.append("reward") or 1.0, {}))
    provider = SimpleNamespace(
        user_query="request",
        policy="policy",
        ground_truth="ground truth",
        env=SimpleNamespace(env=SimpleNamespace(_get_reward=reward)),
        reset=Mock(side_effect=RuntimeError("reset failed") if phase == "reset" else None),
        close=Mock(side_effect=lambda **kwargs: events.append("close")),
        list_openai_tools=lambda: [],
    )
    agent = SimpleNamespace(
        max_iterations=2,
        tools=SimpleNamespace(tool_names=[], unregister=Mock(), register=Mock()),
    )
    monkeypatch.setattr(runner, "load_task_id", lambda *args: ("airline", "39"))
    monkeypatch.setattr(runner, "Tau2BenchToolProvider", lambda *args: provider)
    monkeypatch.setattr(
        runner,
        "_build_agent",
        Mock(
            return_value=agent,
            side_effect=RuntimeError("build failed") if phase == "build" else None,
        ),
    )
    monkeypatch.setattr(
        runner,
        "_run_agent",
        AsyncMock(
            return_value=(None, None, [], {}, 2 if phase == "max_steps" else 1, None),
            side_effect=RuntimeError("run failed") if phase == "run" else None,
        ),
    )
    monkeypatch.setattr(
        runner.sys,
        "argv",
        [
            "runner",
            "--data-split",
            "airline_train",
            "--task-no",
            "0",
            "--output",
            str(tmp_path / "out.json"),
        ],
    )
    if phase in {"reset", "build", "run"}:
        with pytest.raises(RuntimeError, match=f"{phase} failed"):
            runner.main()
    else:
        runner.main()
    reason = (
        "agent_stop"
        if phase == "success"
        else "max_steps"
        if phase == "max_steps"
        else "agent_error"
    )
    provider.close.assert_called_once_with(termination_reason=reason)
    assert events == (["close", "reward"] if phase in {"success", "max_steps"} else ["close"])
