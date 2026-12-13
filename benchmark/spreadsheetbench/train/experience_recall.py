#!/usr/bin/env python3
"""Recall SpreadsheetBench experience advice at the start and during a rollout.

Modeled on ``benchmark/tau2/train/dag_experience_runtime.py``: the VikingBot loop calls
``SsbAdviceRuntime.recall`` before its first model decision (``user_message``), before
executing a ``write_file``/``exec`` proposal (``before_action``) and before a final reply
(``before_reply``). Each call sends the whole current conversation to OpenViking advice
search, which loads a fresh DAG from the pinned snapshot and decides every condition again,
so a condition judged false at the start is judged again later. New advice is inserted as an
``[Experience Reminder]`` message; identical advice is delivered once per rollout.
"""

from __future__ import annotations

import asyncio
import random
import time
import uuid
from collections.abc import AsyncIterator
from typing import Any

from openviking.server.config import load_server_config
from openviking.server.identity import AuthMode
from openviking.session.memory.experience.dag import DagTriggerCondition
from openviking.session.memory.experience.state import MAX_SESSION_STATE_CHARS, bound_session_state
from openviking.session.memory.experience.version import validate_exp_oid
from openviking.session.train import ExperienceSet
from openviking.utils.multimodal import redact_image_data_urls
from openviking_cli.client.http import AsyncHTTPClient
from openviking_cli.utils import get_logger

logger = get_logger(__name__)

EXPERIENCE_REMINDER_MARKER = "[Experience Reminder]"
REVIEW_TOOLS = frozenset({"write_file", "exec"})
ADVICE_LIMIT = 3
SCORE_THRESHOLD = 0.15
_MAX_QUERY_CHARS = 16_384
RETRY_BASE_SECONDS = 2.0
RETRY_MAX_WAIT_SECONDS = 300.0
_REFLECT_PROMPT = "Reflect on the results and decide next steps."


class AdviceSearchError(RuntimeError):
    """Advice search returned per-Experience errors instead of a full decision."""

    def __init__(self, detail: str) -> None:
        super().__init__("Experience advice failed")
        self.detail = detail


class SsbAdviceRuntime:
    """One rollout's serial recall/insertion callbacks; no server-side session state."""

    def __init__(
        self,
        policy_set: ExperienceSet,
        config_path: str | None,
        *,
        query: str,
        review_tools: frozenset[str] = REVIEW_TOOLS,
    ) -> None:
        self.runtime_id = f"ssb_advice_{uuid.uuid4().hex}"
        self.policy_set, self.config_path = policy_set, config_path
        # Bare file names keep the search query identical across trials of a task.
        self.query = query[:_MAX_QUERY_CHARS]
        self.review_tools = set(review_tools)
        self.events: list[dict[str, Any]] = []
        self.experience_oids: dict[str, str] = {}
        self.recalls: list[dict[str, Any]] = []
        # Filled by the VikingBot loop with each inserted reminder and its tool position.
        self.messages: list[dict[str, Any]] = []
        self.retry_count = 0
        self.retry_wait_seconds = 0.0
        self._started = False
        self._delivered: set[tuple[str, str, str]] = set()
        self._pending: tuple[str, list[dict[str, Any]]] | None = None

    async def recall(
        self, messages: list[dict[str, Any]], *, before_tools: bool = False
    ) -> AsyncIterator[str]:
        if before_tools:
            proposal = messages[-1] if messages else {}
            calls = proposal.get("tool_calls") or []
            if calls:
                names = [call["function"]["name"] for call in calls]
                if self.review_tools.isdisjoint(names):
                    return
                query = f"Before executing tools: {', '.join(names)}\n\n{self.query}"
                trigger = "before_action"
            else:
                text = proposal.get("content")
                if proposal.get("role") != "assistant" or not isinstance(text, str):
                    return
                if not text.strip():
                    return
                query = f"Before replying to the user (draft not sent):\n{text}\n\n{self.query}"
                trigger = "before_reply"
        elif self._started:
            return
        else:
            self._started = True
            query, trigger = self.query, "user_message"
        if note := await self._search(query[:_MAX_QUERY_CHARS], messages, trigger):
            yield note

    async def _search(self, query: str, messages: list[dict[str, Any]], trigger: str) -> str:
        started = time.perf_counter()
        self._pending = None
        state = session_state(messages)
        retries, waited = 0, 0.0
        while True:
            try:
                result = await _search_advice(
                    self.policy_set, self.config_path, query, state, dict(self.experience_oids)
                )
                break
            except Exception as exc:
                retries += 1
                # ponytail: no retry limit by decision; jitter keeps parallel rollouts apart.
                wait = random.uniform(0.5, 1.0) * min(
                    RETRY_MAX_WAIT_SECONDS, RETRY_BASE_SECONDS * 2 ** min(retries - 1, 20)
                )
                logger.warning(
                    "SpreadsheetBench advice recall failed error=%s trigger=%s retry=%d wait=%.1fs%s",
                    type(exc).__name__,
                    trigger,
                    retries,
                    wait,
                    f" {exc.detail}" if isinstance(exc, AdviceSearchError) else "",
                )
                await asyncio.sleep(wait)
                waited += wait
        self.retry_count += retries
        self.retry_wait_seconds = round(self.retry_wait_seconds + waited, 3)

        for item in result.get("experiences", []):
            uri, oid = item["experience_uri"], validate_exp_oid(item.get("exp_oid"))
            if self.experience_oids.setdefault(uri, oid) != oid:
                raise ValueError(f"Experience OID changed during rollout: {uri}")
        self.events.extend(
            {**item, "trigger": trigger, "decision_state": state}
            for item in result.get("experiences", [])
        )
        instructions, seen = [], set(self._delivered)
        for item in result.get("instructions", []):
            text = (item["provider"].get("instruction") or item.get("description") or "").strip()
            key = (item["experience_uri"], item["slot_name"], text)
            if not all(isinstance(value, str) and value for value in key):
                raise ValueError("Advice requires a URI, stable slot and nonempty instruction")
            if key[0] not in self.experience_oids:
                raise ValueError("Advice has no recorded Experience snapshot")
            if key in seen:
                continue
            seen.add(key)
            instructions.append(
                {
                    "experience_uri": key[0],
                    "slot_name": key[1],
                    "instruction": text,
                    "provider_type": item["provider"]["type"],
                    "conditions": item["conditions"],
                }
            )
        matched = [
            uri.rsplit("/", 1)[-1].removesuffix(".md")
            for uri in result.get("matched_experience_uris", [])
        ]
        note = render_advice(instructions)
        if instructions:
            self._pending = (note, instructions)
            status = "advice"
        elif result.get("instructions"):
            status = "already_delivered"
        else:
            status = "no_applicable_advice" if matched or result.get("experiences") else "no_match"
        self.recalls.append(
            {
                "trigger": trigger,
                "tool_count": sum(1 for m in messages if m.get("role") == "tool"),
                "status": status,
                "matched_experiences": matched,
                "experience_states": {
                    item["experience_uri"].rsplit("/", 1)[-1].removesuffix(".md"): item.get("state")
                    for item in result.get("experiences", [])
                },
                "advice_count": len(instructions),
                "delivered": [],
                "retry_count": retries,
                "retry_wait_seconds": round(waited, 3),
                "duration_ms": round((time.perf_counter() - started) * 1000, 3),
            }
        )
        return note

    async def record_injected(self, note: str) -> None:
        """Mark the pending advice as delivered once the loop has inserted it."""
        if self._pending is None or self._pending[0] != note:
            return
        _, instructions = self._pending
        self._pending = None
        trigger = self.recalls[-1]["trigger"]
        for item in instructions:
            self._delivered.add((item["experience_uri"], item["slot_name"], item["instruction"]))
            self.recalls[-1]["delivered"].append(
                {
                    "experience": item["experience_uri"].rsplit("/", 1)[-1].removesuffix(".md"),
                    "slot_name": item["slot_name"],
                    "exp_oid": self.experience_oids[item["experience_uri"]],
                }
            )
        for uri in dict.fromkeys(item["experience_uri"] for item in instructions):
            self.events.append(
                {
                    "experience_uri": uri,
                    "event": "reminder_delivered",
                    "trigger": trigger,
                    "exp_oid": self.experience_oids[uri],
                    "delivered_advice": [
                        {k: item[k] for k in ("slot_name", "instruction", "provider_type")}
                        for item in instructions
                        if item["experience_uri"] == uri
                    ],
                }
            )

    def delivered_uris(self) -> list[str]:
        delivered = (e for e in self.events if e.get("event") == "reminder_delivered")
        return list(dict.fromkeys(e["experience_uri"] for e in delivered))

    def dag_runtime(self) -> dict[str, Any]:
        return {
            "runtime_id": self.runtime_id,
            "events": self.events,
            "experience_oids": dict(self.experience_oids),
        }


def session_state(messages: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Whole conversation incl. tool outputs, newest kept first within the tau2 budget."""
    selected = []
    for message in messages:
        text = str(message.get("content") or "")
        if text.strip() == _REFLECT_PROMPT:
            continue
        item = {
            key: message[key]
            for key in ("role", "content", "name", "tool_call_id", "tool_calls")
            if key in message
        }
        if not text.strip() and not item.get("tool_calls"):
            continue
        selected.append(item)
    return bound_session_state(redact_image_data_urls(selected), MAX_SESSION_STATE_CHARS)


async def _search_advice(
    policy_set: ExperienceSet,
    config_path: str | None,
    query: str,
    state: list[dict[str, Any]],
    experience_oids: dict[str, str],
) -> dict[str, Any]:
    client = _openviking_client(policy_set, config_path)
    await client.initialize()
    try:
        # Commits index their experiences asynchronously; search only once that is done.
        await client.wait_processed()
        result = await client.search(
            query=query,
            limit=ADVICE_LIMIT,
            options={
                "mode": "advice",
                "state": state,
                "experience_names": [],
                "experience_oids": experience_oids,
                "score_threshold": SCORE_THRESHOLD,
            },
        )
    finally:
        await client.close()
    if errors := result.get("errors"):
        # Counts only: error texts can quote provider responses or request content.
        retryable = sum(1 for error in errors if error.get("retryable"))
        raise AdviceSearchError(f"experiences={len(errors)} retryable={retryable}")
    return result


# ponytail: copy of benchmark/tau2/train/dag_experience_runtime._render_advice, kept separate
# so SSB does not import tau2; change both if the advice wording changes.
def render_advice(advice: list[dict[str, Any]]) -> str:
    """Render model-facing guidance, keeping machine identity out of its display text."""
    if not advice:
        return ""
    sections = [EXPERIENCE_REMINDER_MARKER]
    for index, item in enumerate(advice, start=1):
        conditions = [DagTriggerCondition.model_validate(value) for value in item["conditions"]]
        sections.extend(["", f"### 建议 {index}", "", "**适用条件**"])
        if len(conditions) > 1:
            sections.append("以下条件需同时满足：")
        if not conditions:
            sections.append("- 未设置额外条件，请结合当前任务核对。")
        for condition in conditions:
            text = condition.description
            if condition.operator == "is_false":
                text = f"以下整体条件不成立：{text}"
            elif condition.operator == "equals":
                text = f"{text} —— 选择分支：{condition.values[0]}"
            elif condition.operator == "not_in":
                if not condition.values:
                    raise ValueError("Default branch must identify its excluded choices")
                text = f"{text} —— 选择其他明确分支（不属于：{'、'.join(condition.values)}）"
            sections.append("- " + text.replace("\n", "\n  "))
        sections.extend(["", "**建议**", item["instruction"]])
    return "\n".join(sections)


def _openviking_client(policy_set: ExperienceSet, config_path: str | None) -> AsyncHTTPClient:
    # Same server and identity as the trainer that commits the rollouts.
    metadata = policy_set.metadata
    trusted = load_server_config(config_path).get_effective_auth_mode() == AuthMode.TRUSTED
    return AsyncHTTPClient(
        url=metadata["openviking_url"],
        api_key=metadata.get("openviking_api_key"),
        account=metadata.get("openviking_account") if trusted else None,
        user=metadata.get("openviking_user") if trusted else None,
        profile_enabled=False,
    )
