#!/usr/bin/env python3
"""SpreadsheetBench RolloutExecutor: run each task with a VikingBot agent loop."""

from __future__ import annotations

import asyncio
import functools
import json
import shutil
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any
from uuid import uuid4

from fastapi.encoders import jsonable_encoder

from benchmark.spreadsheetbench.common.dataset import load_task
from benchmark.spreadsheetbench.common.evaluator import redact_result, score_task
from benchmark.spreadsheetbench.common.prompts import build_system_prompt, build_user_prompt
from benchmark.spreadsheetbench.common.recalc import render_workbook_values
from benchmark.spreadsheetbench.train.experience_recall import SsbAdviceRuntime
from openviking.message import Message, TextPart, ToolPart
from openviking.session.train import (
    Case,
    CriterionResult,
    ExecutionContext,
    ExperienceSet,
    Rollout,
    RubricEvaluation,
)
from openviking_cli.utils import get_logger

logger = get_logger(__name__)

EXPERIENCE_MODES = ("push", "none")
_AGENT_TOOLS = {"read_file", "write_file", "edit_file", "list_dir", "exec", "message"}
_OUTPUT_NAME = "1_pred.xlsx"
_SOLUTION_NAME = "solution.py"


class ModelRequestError(RuntimeError):
    """The model provider returned an error instead of a response."""


@dataclass(slots=True)
class _AgentResult:
    final_content: str | None = None
    tools_used: list[dict[str, Any]] | None = None
    token_usage: dict[str, int] | None = None
    iterations: int | None = None
    timed_out: bool = False


@dataclass(slots=True)
class VikingBotSpreadsheetBenchRolloutExecutor:
    """Execute SpreadsheetBench cases with the VikingBot agent loop."""

    work_root: Path
    data_root: str | None = None
    config_path: str | None = None
    experience_mode: str = "push"
    concurrency: int = 1
    max_iterations: int = 30
    task_timeout_seconds: float = 1800.0
    max_attempts: int = 4
    retry_delay_seconds: float = 30.0

    def __post_init__(self) -> None:
        if self.experience_mode not in EXPERIENCE_MODES:
            raise ValueError(f"experience_mode must be one of {EXPERIENCE_MODES}")
        if self.concurrency <= 0:
            raise ValueError("concurrency must be > 0")
        if self.max_attempts <= 0:
            raise ValueError("max_attempts must be > 0")

    async def execute(
        self,
        cases: list[Case],
        policy_set: ExperienceSet,
        context: ExecutionContext,
    ) -> list[Rollout]:
        semaphore = asyncio.Semaphore(self.concurrency)

        async def run_one(case: Case) -> Rollout:
            async with semaphore:
                return await self._execute_one(case, policy_set, context)

        return list(await asyncio.gather(*(run_one(case) for case in cases)))

    async def _execute_one(
        self, case: Case, policy_set: ExperienceSet, context: ExecutionContext
    ) -> Rollout:
        # One failed rollout aborts the whole batch run, so transient model/server errors are
        # retried here. Every attempt starts from a fresh work directory.
        for attempt in range(1, self.max_attempts + 1):
            last_attempt = attempt == self.max_attempts
            try:
                return await self._attempt(case, policy_set, context, score_timeout=last_attempt)
            except Exception as exc:
                logger.warning(
                    "SpreadsheetBench rollout failed case=%s attempt=%d/%d error=%s",
                    case.name,
                    attempt,
                    self.max_attempts,
                    type(exc).__name__,
                )
                if last_attempt:
                    raise
                await asyncio.sleep(self.retry_delay_seconds * attempt)
        raise AssertionError("unreachable")

    async def _attempt(
        self,
        case: Case,
        policy_set: ExperienceSet,
        context: ExecutionContext,
        *,
        score_timeout: bool,
    ) -> Rollout:
        started_at = time.perf_counter()
        task = load_task(str(case.input["task_id"]), self.data_root)
        # The work directory is the agent's sandbox workspace, so its file tools can reach it.
        sandbox_root = self.work_root / f"{case.name}_{uuid4().hex[:12]}"
        agent, session_key, work_dir = await asyncio.to_thread(
            _build_agent, self.config_path, sandbox_root, max_iterations=self.max_iterations
        )
        work_dir.mkdir(parents=True)
        input_path = work_dir / task.input_path.name
        output_path = work_dir / _OUTPUT_NAME
        solution_path = work_dir / _SOLUTION_NAME
        shutil.copy2(task.input_path, input_path)

        system_prompt = build_system_prompt(solution_path)
        user_prompt = build_user_prompt(
            task, input_path=input_path, output_path=output_path, solution_path=solution_path
        )
        runtime = None
        if self.experience_mode == "push" and not _is_baseline(context):
            runtime = SsbAdviceRuntime(
                policy_set,
                self.config_path,
                query=build_user_prompt(
                    task,
                    input_path=input_path.name,
                    output_path=output_path.name,
                    solution_path=solution_path.name,
                ),
            )

        agent.tools.register(_make_render_tool(work_dir))
        try:
            result = await asyncio.wait_for(
                _run_agent(
                    agent,
                    session_key,
                    system_prompt=system_prompt,
                    user_prompt=user_prompt,
                    runtime=runtime,
                ),
                timeout=self.task_timeout_seconds,
            )
        except asyncio.TimeoutError as exc:
            if not score_timeout:
                raise TimeoutError(f"no answer within {self.task_timeout_seconds:.0f}s") from exc
            result = _AgentResult(timed_out=True)

        evaluation_result = await asyncio.to_thread(
            score_task, task, output_path=output_path, solution_path=solution_path
        )
        return Rollout(
            case=case,
            messages=_build_rollout_messages(
                system_prompt=system_prompt,
                user_prompt=user_prompt,
                result=result,
                reminders=runtime.messages if runtime else [],
            ),
            policy_snapshot_id=context.policy_snapshot_id,
            evaluation=_evaluation(evaluation_result),
            metadata={
                "domain": case.input["domain"],
                "data_split": case.input["data_split"],
                "task_no": case.input["task_no"],
                "task_id": task.task_id,
                "eval_trial": case.input.get("eval_trial"),
                "train_trial": case.input.get("train_trial"),
                "original_case_name": case.input.get("original_case_name"),
                "reward": evaluation_result["reward"],
                # Full result including golden values: for debugging only, never committed.
                "evaluation_result": evaluation_result,
                "tools_used": result.tools_used,
                "token_usage": result.token_usage,
                "iterations": result.iterations,
                "timed_out": result.timed_out,
                "memory": "\n\n".join(m["content"] for m in runtime.messages) or None
                if runtime
                else None,
                "experience_uris": runtime.delivered_uris() if runtime else [],
                "advice_recalls": runtime.recalls if runtime else [],
                "dag_runtime": runtime.dag_runtime() if runtime else None,
                "advice_retry_count": runtime.retry_count if runtime else 0,
                "advice_retry_wait_seconds": runtime.retry_wait_seconds if runtime else 0.0,
                "system_prompt": system_prompt,
                "user_prompt": user_prompt,
                "final_content": result.final_content,
                "work_dir": str(work_dir),
                "duration_seconds": round(time.perf_counter() - started_at, 1),
                "execution_metadata": dict(context.metadata),
            },
        )


def _is_baseline(context: ExecutionContext) -> bool:
    """The pre-training baseline never uses memory, even when the library is not empty."""
    stage = context.metadata.get("rollout_stage") or context.metadata.get("stage") or ""
    return str(stage).startswith("baseline")


def _build_agent(config_path: str | None, sandbox_root: Path, *, max_iterations: int):
    from vikingbot.agent.loop import AgentLoop
    from vikingbot.bus.queue import MessageBus
    from vikingbot.cli.commands import _init_bot_data, _make_provider
    from vikingbot.config.loader import ensure_config
    from vikingbot.config.schema import SandboxConfig, SessionKey
    from vikingbot.sandbox.manager import SandboxManager
    from vikingbot.session.manager import SessionManager
    from vikingbot.utils.helpers import get_source_workspace_path

    config = ensure_config(Path(config_path).expanduser() if config_path else None)
    config = config.model_copy(update={"sandbox": SandboxConfig()})  # run on this host
    _init_bot_data(config)
    provider = _make_provider(config)
    _raise_on_model_error(provider)
    sandbox_manager = SandboxManager(config, sandbox_root, get_source_workspace_path())
    agent = AgentLoop(
        bus=MessageBus(),
        provider=provider,
        workspace=config.workspace_path,
        model=config.agents.model,
        temperature=config.agents.temperature,
        max_iterations=max_iterations,
        memory_window=config.agents.memory_window,
        exec_config=config.tools.exec,
        session_manager=SessionManager(config.bot_data_path),
        sandbox_manager=sandbox_manager,
        config=config,
        eval=True,
    )
    _disable_tools(agent.tools)
    session_key = SessionKey(type="cli", channel_id="spreadsheetbench", chat_id=sandbox_root.name)
    return agent, session_key, sandbox_manager.get_workspace_path(session_key)


def _disable_tools(tools: Any) -> None:
    """Make all tools outside _AGENT_TOOLS fail when called, so memory only comes from recall.

    Their definitions stay visible to the model: hiding them lowers the score by several points.
    """

    async def execute(tool_context: Any, **kwargs: Any) -> str:
        del tool_context, kwargs
        return "Error: this tool is not available in this task."

    tools.unregister("openviking_memory_commit")
    for tool_name in tools.tool_names:
        if tool_name not in _AGENT_TOOLS:
            tools.get(tool_name).execute = execute


def _raise_on_model_error(provider: Any) -> None:
    """Raise on provider errors, which the agent loop would otherwise take as a final answer."""
    chat, chat_stream = provider.chat, provider.chat_stream

    def check(response: Any) -> None:
        if getattr(response, "finish_reason", None) == "error":
            raise ModelRequestError(str(getattr(response, "error_kind", None) or "unknown error"))

    @functools.wraps(chat)
    async def checked_chat(*args: Any, **kwargs: Any) -> Any:
        response = await chat(*args, **kwargs)
        check(response)
        return response

    @functools.wraps(chat_stream)
    async def checked_chat_stream(*args: Any, **kwargs: Any):
        async for event in chat_stream(*args, **kwargs):
            if event.type == "response":
                check(event.response)
            yield event

    provider.chat = checked_chat
    provider.chat_stream = checked_chat_stream


def _make_render_tool(work_dir: Path):
    from vikingbot.agent.tools.base import Tool

    class RenderSpreadsheetValuesTool(Tool):
        @property
        def name(self) -> str:
            return "render_spreadsheet_values"

        @property
        def description(self) -> str:
            return (
                "Open an .xlsx file that you produced in your working directory and "
                "return the computed values of its formula cells. openpyxl stores "
                "formulas without their results; this tool recalculates the workbook "
                "with LibreOffice (on a throwaway copy — your real output file is not "
                "modified) and reports, per non-empty cell, its coordinate, the raw "
                "formula or literal it contains, and the recalculated value, e.g. "
                "`B2  =SUM(A1:A10)  -> 55`. Only files inside your working directory "
                "can be opened. Arguments: `path` (required) is the .xlsx file, given "
                "relative to your working directory or as an absolute path inside it; "
                "`sheet` (optional) limits output to one worksheet by name; "
                "`cell_range` (optional) is an A1-style range such as `A1:D20` to "
                "limit which cells are reported."
            )

        @property
        def parameters(self) -> dict[str, Any]:
            return {
                "type": "object",
                "properties": {
                    "path": {
                        "type": "string",
                        "description": (
                            "The .xlsx file to open, relative to your working "
                            "directory or an absolute path inside it."
                        ),
                    },
                    "sheet": {
                        "type": "string",
                        "description": "Optional worksheet name to limit output to.",
                    },
                    "cell_range": {
                        "type": "string",
                        "description": (
                            "Optional A1-style range (e.g. 'A1:D20') to limit which "
                            "cells are reported."
                        ),
                    },
                },
                "required": ["path"],
            }

        async def execute(
            self,
            tool_context: Any,
            path: str,
            sheet: str | None = None,
            cell_range: str | None = None,
            **kwargs: Any,
        ) -> str:
            del tool_context, kwargs
            target = (work_dir / path).resolve()
            if not target.is_relative_to(work_dir.resolve()):
                return f"Error: path {path!r} is outside your working directory."
            if target.suffix.lower() != ".xlsx" or not target.is_file():
                return f"Error: {path!r} is not an existing .xlsx file."
            try:
                return await asyncio.to_thread(
                    render_workbook_values, target, sheet=sheet, cell_range=cell_range
                )
            except Exception as exc:
                return f"Error: could not open workbook: {type(exc).__name__}: {exc}"

    return RenderSpreadsheetValuesTool()


async def _run_agent(
    agent: Any,
    session_key: Any,
    *,
    system_prompt: str,
    user_prompt: str,
    runtime: SsbAdviceRuntime | None = None,
) -> _AgentResult:
    messages = await agent.context.build_messages(
        history=[],
        current_message=user_prompt,
        session_key=session_key,
        ov_tools_enable=False,
        experience_recall_enable=False,
        media=None,
        profile_user_list=[],
    )
    # The task prompt replaces VikingBot's chat persona, and the wall clock is dropped so that
    # rollouts do not depend on the day they run.
    messages[0] = {"role": "system", "content": system_prompt}
    for message in messages:
        content = message["content"]
        if isinstance(content, str) and content.startswith("## Current Time:"):
            message["content"] = content.partition("\n\n---\n\n")[2]

    final_content, _, tools_used, token_usage, iterations = await agent._run_agent_loop(
        messages=messages,
        session_key=session_key,
        publish_events=False,
        sender_id="spreadsheetbench",
        ov_tools_enable=True,  # keep the tool definitions, see _disable_tools
        inject_write_experience=False,
        experience_context_provider=runtime.recall if runtime else None,
        experience_context_injected=runtime.record_injected if runtime else None,
        captured_experience_messages=runtime.messages if runtime else None,
        # The loop asks for advice before a final reply only when a plain-text hook exists;
        # returning None keeps the default final-answer handling.
        on_plain_text=_final_reply_hook if runtime else None,
    )
    return _AgentResult(
        final_content=final_content,
        tools_used=jsonable_encoder(tools_used),
        token_usage=token_usage,
        iterations=iterations,
    )


async def _final_reply_hook(context: Any) -> None:
    del context


def _build_rollout_messages(
    *,
    system_prompt: str,
    user_prompt: str,
    result: _AgentResult,
    reminders: list[dict[str, Any]] = (),
) -> list[Message]:
    messages = [
        _text_message("ssb-system", "user", f"system:\n{system_prompt}"),
        _text_message("ssb-user", "user", user_prompt),
    ]
    reminder_index = 0

    def add_reminders(tool_count: int) -> None:
        nonlocal reminder_index
        for reminder in reminders:
            if reminder.get("after_tool_count", 0) == tool_count:
                messages.append(
                    _text_message(f"ssb-experience-{reminder_index}", "user", reminder["content"])
                )
                reminder_index += 1

    tools = result.tools_used or []
    for index, tool in enumerate(tools):
        add_reminders(index)
        output = tool.get("result")
        messages.append(
            Message(
                id=f"ssb-tool-{index}",
                role="assistant",
                parts=[
                    ToolPart(
                        tool_id=f"ssb-tool-{index}",
                        tool_name=str(tool.get("tool_name") or "unknown"),
                        tool_input=_tool_input(tool.get("args")),
                        tool_output=output if isinstance(output, str) else json.dumps(output),
                        tool_status="completed",
                    )
                ],
            )
        )
    add_reminders(len(tools))
    if result.timed_out:
        messages.append(_text_message("ssb-final", "assistant", "(stopped: time limit reached)"))
    elif result.final_content and result.final_content.strip():
        messages.append(_text_message("ssb-final", "assistant", result.final_content))
    return messages


def _text_message(message_id: str, role: str, text: str) -> Message:
    return Message(id=message_id, role=role, parts=[TextPart(text=text)])


def _tool_input(args: Any) -> dict[str, Any]:
    if isinstance(args, str):
        try:
            args = json.loads(args)
        except json.JSONDecodeError:
            pass
    return args if isinstance(args, dict) else {"arguments": args}


def _evaluation(evaluation_result: dict[str, Any]) -> RubricEvaluation:
    """Build the training signal. It is committed to memory, so golden values are withheld."""
    score = evaluation_result["reward"]
    passed = score >= 1.0
    report = redact_result(evaluation_result)
    feedback = [] if passed else ["The output does not reproduce the expected answer region."]
    return RubricEvaluation(
        passed=passed,
        score=score,
        criterion_results=[
            CriterionResult(
                criterion_name="ssb_hard",
                passed=passed,
                score=score,
                feedback=list(feedback),
                evidence=[],
                metadata={"reward": score},
            )
        ],
        feedback=feedback,
        metadata={
            "source": "spreadsheetbench_executor",
            "reward": score,
            "evaluation_result": report,
        },
    )
