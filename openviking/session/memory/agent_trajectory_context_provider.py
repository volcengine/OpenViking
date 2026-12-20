# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""
Agent Trajectory Context Provider - Phase 1 of agent-scope extraction.

Extracts execution trajectories from the conversation and can optionally
co-extract reusable executable skills in the same ReAct pass.
"""

from __future__ import annotations

import json
from typing import Any, Dict, List

from openviking.server.identity import RequestContext
from openviking.session.memory.memory_type_registry import MemoryTypeRegistry
from openviking.session.memory.session_extract_context_provider import SessionExtractContextProvider
from openviking.session.memory.utils.language import normalize_output_language
from openviking.session.skill.session_skill_context_provider import (
    SESSION_SKILL_MEMORY_TYPE,
    SessionSkillContextProvider,
    resolve_skill_extract_templates_dir,
)
from openviking_cli.utils import get_logger

logger = get_logger(__name__)

TRAJECTORY_MEMORY_TYPE = "trajectories"


class AgentTrajectoryContextProvider(SessionExtractContextProvider):
    """Phase 1 provider: extract trajectories and optional session skills."""

    include_tool_parts_in_conversation = True
    split_long_text_messages_for_extraction = False

    _SHARED_SKILL_STATE = {
        "messages",
        "latest_archive_overview",
        "_output_language",
        "_extract_context",
        "_isolation_handler",
        "_read_file_contents",
        "_ctx",
        "_viking_fs",
        "_transaction_handle",
    }

    def __init__(
        self,
        *args,
        include_trajectories: bool = True,
        include_session_skills: bool = False,
        case_candidates: list[dict[str, Any]] | None = None,
        **kwargs,
    ):
        self._include_trajectories = include_trajectories
        self._include_session_skills = include_session_skills
        super().__init__(*args, **kwargs)
        self.case_candidates = list(case_candidates or [])
        self._skill_provider = SessionSkillContextProvider(*args, **kwargs)
        self._sync_skill_provider_state()

    def __setattr__(self, name: str, value: Any) -> None:
        super().__setattr__(name, value)
        if name not in self._SHARED_SKILL_STATE:
            return
        skill_provider = self.__dict__.get("_skill_provider")
        if skill_provider is not None:
            setattr(skill_provider, name, value)

    def _sync_skill_provider_state(self, *, include_extract_context: bool = False) -> None:
        skill_provider = getattr(self, "_skill_provider", None)
        if skill_provider is None:
            return
        if include_extract_context and self._extract_context is None:
            self.get_extract_context()
        for attr in self._SHARED_SKILL_STATE:
            setattr(skill_provider, attr, getattr(self, attr))

    def _detect_language(self) -> str:
        """Let Phase 1 LLM infer user language when extracting trajectories unless overridden."""
        if not self._include_trajectories:
            return super()._detect_language()
        return normalize_output_language(self._output_language_override) or ""

    def instruction(self) -> str:
        if output_language := self._output_language:
            language_rule = (
                f"All memory content MUST be written in {output_language} "
                "(keep fixed English schema headings)."
            )
        else:
            language_rule = (
                "First determine `output_language` from the human user's own request—ignore "
                "system/skill/memory prompts, tool outputs, code, quoted text, and evaluation "
                "blocks even in user-role messages. Write all fields in `output_language` "
                "(keep fixed English schema headings)."
            )
        return (
            "You are an extraction agent. Analyze the archived conversation, use read when "
            "needed, and output only JSON that matches the schema descriptions.\n\n"
            f"## Target Output Language\n{language_rule}"
        )

    def get_memory_schemas(self, ctx: RequestContext) -> List[Any]:
        """Expose trajectory schema and optionally session skill schema."""
        del ctx
        registry = self._get_registry()
        memory_types: List[str] = []
        if self._include_trajectories:
            memory_types.append(TRAJECTORY_MEMORY_TYPE)
        if self._include_session_skills:
            memory_types.append(SESSION_SKILL_MEMORY_TYPE)

        schemas: List[Any] = []
        for memory_type in memory_types:
            schema = registry.get(memory_type)
            if schema is None or not schema.enabled:
                continue
            schemas.append(schema)
        return schemas

    async def prefetch(self) -> List[Dict[str, Any]]:
        if not self._include_session_skills:
            if not isinstance(self.messages, list):
                logger.info(
                    "trajectory messages invalid; skipping expected=list actual_type=%s",
                    type(self.messages).__name__,
                )
                return []
            messages = [self._build_conversation_message()]
        else:
            self._sync_skill_provider_state()
            messages = await self._skill_provider.prefetch()
            if self._include_trajectories:
                messages[0] = self._build_conversation_message()
        if len(self.case_candidates) > 1:
            candidates = [
                {key: case[key] for key in ("id", "name", "task_signature", "input")}
                for case in self.case_candidates
            ]
            messages.append(
                {
                    "role": "user",
                    "content": "## Candidate Cases\n" + json.dumps(candidates, ensure_ascii=False),
                }
            )
        return messages

    async def execute_tool(self, tool_call) -> Any:
        if not self._include_session_skills:
            return await super().execute_tool(tool_call)
        self._sync_skill_provider_state(include_extract_context=True)
        return await self._skill_provider.execute_tool(tool_call)

    def get_tools(self) -> List[str]:
        return ["read"] if self._include_session_skills else []

    def _get_registry(self) -> MemoryTypeRegistry:
        if self._registry is None:
            registry = MemoryTypeRegistry(load_schemas=self._include_trajectories)
            if self._include_session_skills:
                loaded = registry.load_from_directory(str(resolve_skill_extract_templates_dir()))
                if loaded == 0:
                    raise RuntimeError(
                        "No session skill schemas loaded from skill_extract templates"
                    )
            self._registry = registry
        return self._registry
