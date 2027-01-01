"""The compile agent loop and the task-scoped reader shared by every compile worker."""

from __future__ import annotations

import asyncio
from contextlib import contextmanager
from contextvars import ContextVar
from functools import partial
from typing import Awaitable, Callable

from openviking.utils.path_safety import validate_safe_viking_uri_path
from vikingbot.agent.loop import AgentLoop
from vikingbot.agent.tools.base import MultimodalToolResult, Tool
from vikingbot.agent.tools.ov_file import VikingMultiReadResult, VikingMultiReadTool

# The worker that first uses a prompt supplies its stage and worker fields.
_prompt_recorder: ContextVar[Callable[[str], Awaitable[None]] | None] = ContextVar(
    "compile_prompt_recorder", default=None
)


async def record_system_prompts(messages: list[dict]) -> None:
    """Pass outgoing system messages to the active compile task's prompt recorder."""
    record = _prompt_recorder.get()
    if record is None:
        return
    for message in messages:
        if message["role"] == "system":
            await record(message["content"])


class CompileReadTool(Tool):
    """Limit an OV reader to the compile task's target and Skill roots."""

    def __init__(self, tool, roots, recovery_roots, *, unread_uris: set[str] | None = None):
        self.tool = tool
        self.roots = roots
        self.recovery_roots = recovery_roots
        # Multi-reads share canonical URIs awaiting a successful read.
        self.unread_uris = unread_uris

    @property
    def name(self):
        return self.tool.name

    @property
    def description(self):
        return self.tool.description

    @property
    def parameters(self):
        schema = self.tool.parameters
        if "uri" in schema["properties"]:
            if "uri" not in schema.setdefault("required", []):
                schema["required"].append("uri")
            schema["properties"]["uri"] = {
                "type": "string",
                "description": "Absolute URI within the compile task.",
            }
        return schema

    async def execute(self, context, **args):
        """Validate and pass canonical task URIs to the authenticated OV reader."""
        multi = self.name == "openviking_multi_read"
        uris = args["uris"] if multi else [args["uri"]]
        if not uris:
            raise ValueError("Supply at least one task URI")
        canonical = []
        for index, uri in enumerate(uris, start=1):
            if not uri.startswith("viking://"):
                raise ValueError(
                    f"Expected an absolute viking:// URI at item {index}. No files were read. "
                    "Use read_file for workspace-relative paths."
                )
            uri = validate_safe_viking_uri_path(uri)
            if not any(uri == root or uri.startswith(root + "/") for root in self.roots):
                raise ValueError(
                    f"URI outside the compile request (item {index}). No files were read. "
                    "Use only URIs under the target or Skill root. For source evidence, "
                    "read inputs/shard.md if assigned or use read_evidence when available."
                )
            canonical.append(uri)
        if multi:
            args["uris"] = canonical
            if (
                self.recovery_roots
                and args.get("offset", 0) == 0
                and args.get("limit", -1) == -1
                and all(
                    VikingMultiReadTool._media_kind(uri) is None
                    and any(
                        uri == root or uri.startswith(root + "/") for root in self.recovery_roots
                    )
                    for uri in canonical
                )
            ):
                args["with_revision"] = True
        else:
            args["uri"] = canonical[0]
        if self.unread_uris is not None:
            self.unread_uris.update(canonical)
        result = await self.tool.execute(context, **args)
        if self.unread_uris is not None:
            text = result.text if isinstance(result, MultimodalToolResult) else result
            if isinstance(text, VikingMultiReadResult):
                self.unread_uris.difference_update(
                    uri for uri in canonical if uri not in text.errors
                )
        if isinstance(result, str) and result.startswith("Error "):
            return "Error: " + result
        return result


class CompileLoop(AgentLoop):
    """Run one compile task and record its messages in the conversation shared with follow-ups."""

    def __init__(self, *, conversation_key, **kwargs):
        super().__init__(**kwargs)
        self.conversation_key = conversation_key
        self._recorded_prompts: set[str] = set()
        self._prompt_lock = asyncio.Lock()

    async def _record_system_prompt(self, session_key, content: str, **fields) -> None:
        """Persist each distinct prompt once per task, even when workers use it concurrently."""
        async with self._prompt_lock:
            if content not in self._recorded_prompts:
                await self.record(
                    session_key, content, role="system", kind="system_prompt", **fields
                )
                self._recorded_prompts.add(content)

    @contextmanager
    def capture_system_prompts(self, session_key, **fields):
        """Attribute provider calls in this scope to the executing task and optional worker."""
        token = _prompt_recorder.set(partial(self._record_system_prompt, session_key, **fields))
        try:
            yield
        finally:
            _prompt_recorder.reset(token)

    async def record(self, session_key, content: str, *, role="assistant", **fields) -> None:
        """Append a message to the shared conversation with the execution key's chat_id as its task ID.

        Extra fields preserve tool results, stage metadata and usage on the original turn.
        """
        await self.sessions.append_messages(
            self.conversation_key,
            [{**fields, "role": role, "content": content, "task_id": session_key.chat_id}],
            skip_heartbeat=True,
        )

    async def _execute_tool_turn(self, response, messages, request, *, captured_turns, **kwargs):
        """Return the ordered tool results after recording the reply and its calls for this task."""
        turns = captured_turns if captured_turns is not None else []
        result = await super()._execute_tool_turn(
            response, messages, request, captured_turns=turns, **kwargs
        )
        await self.record(request.session_key, **(turns[-1] | (request.channel_metadata or {})))
        return result
