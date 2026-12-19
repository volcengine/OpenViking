# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Regression tests for subagent prompt skill loading."""

import asyncio
import json
from pathlib import Path
from types import SimpleNamespace

import pytest
from vikingbot.agent.subagent import SubagentManager
from vikingbot.agent.tools.base import Tool
from vikingbot.agent.tools.spawn import WaitSubagentsTool
from vikingbot.bus.queue import MessageBus
from vikingbot.config.schema import Config, OpenVikingConfig, SessionKey
from vikingbot.providers.base import LLMProvider, LLMResponse, ToolCallRequest

from openviking.models.model_error import ModelErrorKind


def _write_skill(workspace: Path, name: str, content: str) -> None:
    skill_dir = workspace / "skills" / name
    skill_dir.mkdir(parents=True)
    (skill_dir / "SKILL.md").write_text(content, encoding="utf-8")


def test_subagent_prompt_loads_local_skills(tmp_path):
    _write_skill(
        tmp_path,
        "always-skill",
        """---
description: Always active instructions
always: true
---
# Always Skill

Always-loaded instruction.
""",
    )
    _write_skill(
        tmp_path,
        "normal-skill",
        """---
description: Normal on-demand instructions
---
# Normal Skill

Read this only when needed.
""",
    )

    manager = SubagentManager(
        provider=SimpleNamespace(get_default_model=lambda: "fake-model"),
        workspace=tmp_path,
        bus=MessageBus(),
        config=SimpleNamespace(),
    )

    prompt = manager._build_subagent_prompt("inspect local files")

    assert "# Active Skills" in prompt
    assert "### Skill: always-skill" in prompt
    assert "Always-loaded instruction." in prompt
    assert "# Skills" in prompt
    assert "<name>normal-skill</name>" in prompt
    assert "<description>Normal on-demand instructions</description>" in prompt
    assert "<location>skills/normal-skill/SKILL.md</location>" in prompt


@pytest.mark.asyncio
async def test_subagent_prompt_loads_skills_from_session_workspace(tmp_path):
    source_workspace = tmp_path / "source"
    session_workspace = tmp_path / "sandboxes" / "session"
    _write_skill(
        source_workspace,
        "global-skill",
        """---
description: Global instructions
always: true
---
# Global Skill

Global-loaded instruction.
""",
    )
    _write_skill(
        session_workspace,
        "session-skill",
        """---
description: Session instructions
always: true
---
# Session Skill

Session-loaded instruction.
""",
    )

    class FakeSandboxManager:
        def __init__(self):
            self.created_for = []

        async def get_sandbox(self, session_key):
            self.created_for.append(session_key)
            return SimpleNamespace()

        def get_workspace_path(self, session_key):
            return session_workspace

    sandbox_manager = FakeSandboxManager()
    manager = SubagentManager(
        provider=SimpleNamespace(get_default_model=lambda: "fake-model"),
        workspace=source_workspace,
        bus=MessageBus(),
        config=SimpleNamespace(),
        sandbox_manager=sandbox_manager,
    )
    session_key = SimpleNamespace()

    prompt_workspace = await manager._get_session_workspace(session_key)
    prompt = manager._build_subagent_prompt("inspect local files", workspace=prompt_workspace)

    assert sandbox_manager.created_for == [session_key]
    assert f"Your workspace is at: {session_workspace}" in prompt
    assert "### Skill: session-skill" in prompt
    assert "Session-loaded instruction." in prompt
    assert "Global-loaded instruction." not in prompt


@pytest.mark.asyncio
async def test_subagent_spawn_rejects_tasks_above_concurrency_limit(tmp_path, monkeypatch):
    blocker = asyncio.Event()
    manager = SubagentManager(
        provider=SimpleNamespace(get_default_model=lambda: "fake-model"),
        workspace=tmp_path,
        bus=MessageBus(),
        config=SimpleNamespace(agents=SimpleNamespace(subagent_max_concurrency=1)),
    )

    async def blocked(*args, **kwargs):
        await blocker.wait()

    monkeypatch.setattr(manager, "_run_subagent", blocked)
    session_key = SimpleNamespace()

    first = await manager.spawn("first", session_key)
    second = await manager.spawn("second", session_key)

    assert "started" in first
    assert second == "Error: Subagent concurrency limit reached (1)"
    assert manager.get_running_count() == 1

    tasks = list(manager._running_tasks.values())
    blocker.set()
    await asyncio.gather(*tasks, return_exceptions=True)
    await asyncio.sleep(0)

    third = await manager.spawn("third", session_key)

    assert "started" in third
    await asyncio.gather(*manager._running_tasks.values(), return_exceptions=True)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("tool_rounds", "reply", "expected_error"),
    [
        (0, LLMResponse(content="direct answer"), None),
        (14, LLMResponse(content="last-round answer"), None),
        (15, LLMResponse(content="summary"), None),
        (14, LLMResponse(content=None), None),
        (15, LLMResponse(content=None), None),
        (15, LLMResponse(content=""), None),
        (15, LLMResponse(content="  \n"), None),
        (0, LLMResponse(content="raw error", finish_reason="error"), "Model request failed"),
        (
            1,
            LLMResponse(
                content=None,
                error_kind=ModelErrorKind.RATE_LIMIT_ERROR,
                tool_calls=[ToolCallRequest("ignored", "lookup_fact", {}, 1)],
            ),
            "rate-limited",
        ),
        (15, LLMResponse(content=None, finish_reason="error"), "Model request failed"),
    ],
)
async def test_chat_subagent_announces_provider_outcome(
    tmp_path, monkeypatch, tool_rounds, reply, expected_error
):
    calls = []
    results: list[str] = []

    class LookupTool(Tool):
        name = "lookup_fact"
        description = "Return a local fact"
        parameters = {"type": "object", "properties": {}}

        async def execute(self, tool_context, **kwargs):
            result = f"gathered fact {len(results) + 1}"
            results.append(result)
            return result

    def register(registry, config):
        registry.register(LookupTool())

    monkeypatch.setattr("vikingbot.agent.tools.register_subagent_tools", register)

    class Provider(LLMProvider):
        async def chat(self, messages, tools=None, *args, **kwargs) -> LLMResponse:
            calls.append(([dict(message) for message in messages], tools))
            if len(calls) <= tool_rounds:
                return LLMResponse(
                    content=None,
                    tool_calls=[ToolCallRequest(str(len(calls)), "lookup_fact", {}, 1)],
                )
            return reply

        def get_default_model(self) -> str:
            return "local-fake"

    bus = MessageBus()
    manager = SubagentManager(
        provider=Provider(),
        workspace=tmp_path,
        bus=bus,
        config=Config(storage_workspace=str(tmp_path), ov_server=OpenVikingConfig(), hooks=[]),
    )
    session_key = SessionKey(type="cli", channel_id="default", chat_id="tool-budget")
    await manager.spawn("answer using lookup", session_key)
    message = await asyncio.wait_for(bus.consume_inbound(), timeout=5)

    if expected_error:
        assert message.content.startswith("[Subagent 'answer using lookup' failed]")
        assert "Result:\nError: " in message.content
        assert expected_error in message.content
        assert "raw error" not in message.content
    else:
        assert message.content.startswith("[Subagent 'answer using lookup' completed successfully]")
        expected = (
            reply.content
            if (reply.content or "").strip()
            else ("Task completed but no final response was generated.")
        )
        assert f"Result:\n{expected}\n" in message.content
    assert message.session_key == session_key
    assert len(calls) == tool_rounds + 1
    assert len(results) == tool_rounds
    assert [m["content"] for m in calls[-1][0] if m["role"] == "tool"] == results
    if tool_rounds == 15:
        assert calls[-1][1] == []
        assert calls[-1][0][1] == {"role": "user", "content": "answer using lookup"}


@pytest.mark.asyncio
async def test_managed_subagent_queue_collects_failure_and_cancels_pending_work(tmp_path):
    """Collection waits for outcomes, is cancellable, and preserves queued work until cleanup."""
    started, release = asyncio.Queue(), asyncio.Event()
    manager = SubagentManager(
        provider=SimpleNamespace(get_default_model=lambda: "fake"),
        workspace=tmp_path,
        bus=MessageBus(),
        config=SimpleNamespace(agents=SimpleNamespace(subagent_max_concurrency=1)),
    )

    async def run(task_id, task, session_key):
        await started.put(task)
        if task == "first":
            await release.wait()
            raise ValueError("source unreadable")
        await asyncio.Event().wait()

    manager.task_runner = run
    collecting = None
    try:
        await manager.spawn("first", SimpleNamespace())
        await manager.spawn("second", SimpleNamespace())
        assert await asyncio.wait_for(started.get(), 2) == "first"
        assert started.empty()
        assert "queue is full" in await manager.spawn("third", SimpleNamespace())
        assert manager.begin_submission().startswith("Error:")
        report = json.loads(
            await asyncio.wait_for(
                WaitSubagentsTool(manager).execute(SimpleNamespace(), block=False), 2
            )
        )
        assert report["results"] == []
        assert len(report["running"]) == len(report["queued"]) == 1
        assert report["max_concurrency"] == 1 and report["free_worker_slots"] == 0
        assert report["queue_capacity"] == report["capacity"] == 0
        collecting = asyncio.create_task(WaitSubagentsTool(manager).execute(SimpleNamespace()))
        await asyncio.sleep(0)
        assert not collecting.done()
        collecting.cancel()
        with pytest.raises(asyncio.CancelledError):
            await collecting
        assert manager.get_running_count() == 1
        collecting = asyncio.create_task(WaitSubagentsTool(manager).execute(SimpleNamespace()))
        release.set()
        assert await asyncio.wait_for(started.get(), 2) == "second"
        report = json.loads(await asyncio.wait_for(collecting, 2))
        assert len(report["results"]) == 1 and report["capacity"] == 1
        assert report["queue_capacity"] == 1 and report["free_worker_slots"] == 0
        assert report["results"][0]["status"] == "failed"
        assert report["results"][0]["error"] == "source unreadable"
        assert not (await manager.wait(block=False))["results"]
        assert "accepted" in await manager.spawn("third", SimpleNamespace())
        await manager.cancel_all()
        report = await manager.wait()
        assert report["running"] == report["queued"] == []
        assert report["free_worker_slots"] == 1
        assert report["queue_capacity"] == report["capacity"] == 2
        assert started.empty()
        assert manager.get_running_count() == 0
        assert "closed" in await manager.spawn("late", SimpleNamespace())
        assert manager.bus.inbound.empty()
    finally:
        await manager.cancel_all()
        if collecting is not None:
            collecting.cancel()
            await asyncio.gather(collecting, return_exceptions=True)
