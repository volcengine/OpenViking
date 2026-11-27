from __future__ import annotations

import asyncio
import copy
from types import SimpleNamespace
from unittest.mock import AsyncMock

import httpx
import pytest

from benchmark.tau2.train.dag_experience_runtime import Tau2DagExperienceRuntime
from tests.session.train.test_dag_experience_runtime import advice


@pytest.mark.asyncio
@pytest.mark.parametrize("reply_kind", ["tool", "plain"])
@pytest.mark.parametrize("mode", ["advice", "no_match", "unavailable", "cancelled"])
async def test_reply_review_observes_new_tool_facts_before_any_delivery(
    tmp_path, monkeypatch, reply_kind, mode
):
    from vikingbot.agent.context import ContextBuilder
    from vikingbot.agent.tools.registry import ToolRegistry
    from vikingbot.config.schema import SessionKey
    from vikingbot.providers.base import LLMResponse, ToolCallRequest
    from vikingbot.session.manager import SessionManager

    import benchmark.tau2.train.rollout_executor_vikingbot as module

    wrong, revised = "Unverified original draft", "Reply with the newly verified terms"
    reminder = "Use the newly verified terms before replying."
    inspected = []
    sent = []

    class Environment:
        terminated = False

        def list_openai_tools(self):
            return [
                {
                    "type": "function",
                    "function": {
                        "name": name,
                        "description": name,
                        "parameters": {
                            "type": "object",
                            "properties": {"content": {"type": "string"}},
                        },
                    },
                }
                for name in ["get_details", "communicate_with_user", "done"]
            ]

        def call_tool(self, name, args):
            if name == "get_details":
                return "verified-plan=eligible"
            assert name == "communicate_with_user"
            sent.append(args["content"])
            self.terminated = True
            return "Task Terminated"

    environment = Environment()
    context = ContextBuilder(tmp_path)
    context._templates_ensured = True
    context._get_identity = AsyncMock(return_value="Test agent")

    class Provider:
        def __init__(self):
            self.requests = []

        async def chat(self, messages, **kwargs):
            self.requests.append(copy.deepcopy(messages))
            turn = len(self.requests)
            if turn == 1:
                return LLMResponse(
                    content=None, tool_calls=[ToolCallRequest("lookup", "get_details", {}, 0)]
                )
            assert any(m.get("content") == "verified-plan=eligible" for m in messages)
            assert sent == [], "The original draft must not reach the user before replanning"
            if turn == 3:
                assert mode == "advice"
                assert reminder in str(messages)
                assert wrong not in str(messages), "Discarded drafts must not become history"
            assert turn <= 3, "Repeated advice must not cause an unbounded replan loop"
            text = revised if turn == 3 else wrong
            if reply_kind == "plain":
                return LLMResponse(content=text)
            return LLMResponse(
                content=None,
                tool_calls=[
                    ToolCallRequest(f"reply-{turn}", "communicate_with_user", {"content": text}, 0)
                ],
            )

    imports = module._vikingbot_imports()

    class Agent:
        _run_agent_loop = imports["AgentLoop"]._run_agent_loop
        _chat_with_stream_events = imports["AgentLoop"]._chat_with_stream_events

    agent = Agent()
    agent.sessions = SessionManager(tmp_path)
    agent.context = context
    agent.tools = ToolRegistry()
    agent.provider = Provider()
    agent.model = "fake"
    agent.temperature = None
    agent.max_iterations = 8
    agent.sandbox_manager = None
    module._configure_tools(agent, environment, keep_default_tools=True)
    runtime = agent._tau2_dag_runtime

    async def search(state, **kwargs):
        has_facts = any(m.get("content") == "verified-plan=eligible" for m in state)
        if not has_facts:
            return {}
        inspected.append(copy.deepcopy(state))
        assert not state[-1].get("delivered_to_user"), "A proposal is not delivered history"
        if mode == "unavailable":
            raise httpx.ConnectError("Advice temporarily unavailable")
        if mode == "cancelled":
            raise asyncio.CancelledError()
        # Return the SAME advice at the revised proposal: actual runtime deduplication
        # must suppress a second insertion, not repeatedly restart the model.
        return advice(slot="verified_terms", text=reminder) if mode == "advice" else {}

    runtime.client = SimpleNamespace(search_advice=AsyncMock(side_effect=search), close=AsyncMock())
    call = module._run_agent(
        agent=agent,
        system_prompt="Answer accurately using tool results",
        user_prompt="Check the terms and explain them",
        session_key=SessionKey(type="cli", channel_id="test", chat_id="reply-review"),
        sender_id="user",
        keep_default_tools=True,
        should_stop=lambda: environment.terminated,
    )
    if mode == "cancelled":
        with pytest.raises(asyncio.CancelledError):
            await call
        assert sent == []
        return
    result = await call
    assert inspected, "New tool facts must be reviewed before sending any reply"
    assert sent == [revised if mode == "advice" else wrong]
    assert len(agent.provider.requests) == (3 if mode == "advice" else 2)
    assert len(result[6]) == (1 if mode == "advice" else 0)
    assert [r["trigger"] for r in runtime.recalls].count("user_message") == 1
    assert len([t for t in result[2] if t["tool_name"] == "communicate_with_user"]) == 1


@pytest.mark.asyncio
@pytest.mark.parametrize("reply_kind", ["tool", "plain"])
async def test_reply_draft_does_not_consume_identical_previously_delivered_text(reply_kind):
    runtime = Tau2DagExperienceRuntime(review_tools={"communicate_with_user"})
    runtime.record_user_message("Explain the checked facts")
    runtime._next_user_message = 1
    runtime.record_delivered_assistant_message("Same wording")
    runtime.client = SimpleNamespace(search_advice=AsyncMock(return_value={}))
    messages = [{"role": "assistant", "content": "Same wording"}]
    proposal = {"role": "assistant", "content": "Same wording"}
    if reply_kind == "tool":
        proposal["tool_calls"] = [
            {
                "id": "pending",
                "type": "function",
                "function": {
                    "name": "communicate_with_user",
                    "arguments": '{"content":"Same wording"}',
                },
            }
        ]
    messages.append(proposal)
    original = copy.deepcopy(messages)
    assert [note async for note in runtime.recall(messages, before_tools=True)] == []
    runtime.client.search_advice.assert_awaited_once()
    observed = runtime.client.search_advice.await_args.args[0]
    assert observed[0]["delivered_to_user"] is True
    assert observed[-1]["delivered_to_user"] is False
    assert messages == original
