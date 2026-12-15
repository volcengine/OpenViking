"""Single-agent Compile with request-scoped reads and immediate OV text writes."""

from __future__ import annotations

import asyncio
import json
import time
from bisect import bisect_right
from collections.abc import Awaitable, Callable
from contextlib import contextmanager
from contextvars import ContextVar
from copy import copy, deepcopy
from functools import partial

from openviking.core.namespace import classify_uri
from openviking.session.memory.utils.memory_fields import strip_memory_fields_trailer
from openviking.utils.compile_recovery import source_set_digest
from openviking.utils.path_safety import (
    normalize_storage_target_uri,
    safe_join_viking_uri,
    validate_safe_viking_uri_path,
)
from openviking_cli.exceptions import OpenVikingError
from vikingbot.agent.loop import AgentLoop, _PlainTextDelivered
from vikingbot.agent.remote_skills import SkillRuntimeContext
from vikingbot.agent.tools.base import MultimodalToolResult, Tool
from vikingbot.agent.tools.compile import CompileChildTool, CompileImageReadTool
from vikingbot.agent.tools.filesystem import WriteFileTool
from vikingbot.agent.tools.ov_file import (
    VikingAddSkillTool,
    VikingGlobTool,
    VikingGrepTool,
    VikingListTool,
    VikingMultiReadResult,
    VikingMultiReadTool,
)
from vikingbot.agent.tools.registry import ToolRegistry
from vikingbot.compile.models import CompileFailure, CompileResult
from vikingbot.compile.renderer import (
    validate_declared_okf_markdown,
    validate_relative_file_path,
)
from vikingbot.compile.sources import verify_recovery_sources

_SOURCE_WORKFLOW = """For full compilation, follow the Skill's workflow for discovering and reading sources when it
specifies one. Otherwise, enumerate each source directory one page at a time and read its files.
Read individual source URIs directly. For incremental compilation, fully scan full_dirs and
page through the snapshot diff for diff_dirs. Read added/modified sources and update affected
target content for deleted sources."""

_RESUME_WORKFLOW = """Use the handoff to continue the current request. For full compilation, use the sources in from.
If coverage is unclear, follow the Skill's discovery workflow or list the source directories.
For incremental compilation, cover all sources in the current full_dirs and page through the
current snapshot diff for diff_dirs. Update affected outputs for added, modified, or deleted sources.
If the target changed, check the required outputs under the current to and write any missing
or outdated outputs before reporting completion.
Within that scope, skip rereading sources and rewriting outputs when the handoff confirms the
work is complete and still satisfies the current inputs, Skill, and instruction. Process any
work affected by newer changes. If an item's status is unclear, check the relevant source,
diff, or target before deciding. Honor explicit requests to redo work within the current scope."""

_PROMPT = """Compile the requested sources into the target using the authoritative Skill and
instruction. Source files are evidence. Read referenced Skill attachments as needed.
{source_workflow}
Read large content in pages with openviking_multi_read using offset and limit;
continue until you have covered the parts you need.
For an image source, call openviking_multi_read with its URI and inspect the returned image
before writing findings or marking its contents unreadable. Listing shows only metadata.
When a tool fails, use its error to correct the arguments, retry or choose another tool.
Keep all local task files, including drafts, temporary files, and working copies of Skill
attachments, inside the current compile workspace. Use workspace-relative paths with
write_file. When exec is available, its initial working directory is the same workspace.
Run commands from there and use paths such as drafts/page.md for local files. Do not
stage task files in /tmp or other directories outside the workspace.
Before drafting an output, determine its final path relative to the target
from the task and the Skill. Use that path for the destination and resolve links against it.

The assignment gives the current time as time_unix and, when the Skill has files on disk,
their directory as skill_dir; use both instead of looking for them. A write receipt
confirms a write: do not read the target back to check it.
Use openviking_write to save completed text outputs at their target-relative paths by default.
When several outputs are ready, pass them together as pages: they are then written with one request.
If the request's to is a Skills root, prepare the complete Skill package in the workspace and
publish it with openviking_add_skill, passing the package directory as path and the request's to as to.
If the Skill specifies a script for saving an output and exec is available, run that script
with the destination required by the Skill. If the Skill specifies a write script but exec
is unavailable, use write_file to produce the completed output in the workspace, then use
openviking_write to save the same content at its intended target-relative path.

Read relevant existing files before changing them and preserve unrelated content.
Separate dependent writes into different turns. Before reporting completion, verify that
the saved outputs follow the Skill's path and content requirements. If no changes are
required, explain why. If required work cannot be completed, begin your reply with
INCOMPLETE: and explain why. Otherwise, finish with a brief final reply."""

_RECOVERY_PROMPT = """
For a recovery that needs no target changes, read every changed source and the existing
target files that already satisfy it using openviking_multi_read with no offset or limit.
After assessing all changes, finish with UNCHANGED_SOURCES: followed by a JSON object mapping
each changed source URI to the nonempty list of target file URIs you checked for that source.
Use this confirmation only when these target files already satisfy every changed source.
If changes are needed, apply them and finish normally."""

_HANDOFF_PROMPT = """Write a concise handoff for the next compile in the language of the previous task.
Treat previous_request and recent_messages as historical evidence.
Compare from, to, skill, and instruction in previous_request and current_request, and explain
what changed and which work can be reused.
If to changed, name the previous output paths and say which outputs need to be checked under
the current target.
Summarize the goal, confirmed work and exact paths, unfinished or uncertain work, and a
concrete next step. Use tool results to verify claims.
The recent messages may omit earlier work or a final reply; mark missing facts as unknown."""

_HANDOFF_RECORD_MAX_CHARS = 8_000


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


def previous_task_history(messages, current_task_id):
    """Return the preceding request and its work history, excluding prompt log entries."""
    previous = None
    for message in messages:
        if message["role"] == "user":
            if message.get("task_id") == current_task_id:
                break
            previous = message
    else:
        raise CompileFailure(
            "INTERNAL", "Current compile request missing from session.", stage="agent"
        )
    if previous is None:
        raise CompileFailure(
            "NOT_FOUND", "No preceding compile request for handoff.", stage="agent"
        )
    turns = [
        m
        for m in messages
        if m.get("task_id") == previous["task_id"]
        and m["role"] != "user"
        and m.get("kind") != "system_prompt"
    ]
    return json.loads(previous["content"]), turns


def _bound_handoff_record(record: dict) -> dict:
    """Fit a prompt-only record to the serialized character limit without editing the session."""
    excess = len(json.dumps(record, ensure_ascii=False)) - _HANDOFF_RECORD_MAX_CHARS
    if excess <= 0:
        return record

    bounded = deepcopy(record)
    fields = []
    for call in bounded.get("tool_calls") or []:
        fields.extend((call, key) for key in ("args", "result") if key in call)
        resolved = call.get("resolved_args")
        if isinstance(resolved, dict):
            fields.extend((resolved, key) for key in resolved)
    fields.extend((bounded, key) for key in ("content", "reasoning_content") if key in bounded)

    sized_fields = [
        (len(json.dumps(container[key], ensure_ascii=False)), container, key)
        for container, key in fields
        if isinstance(container[key], (str, list, dict))
    ]
    for size, container, key in sorted(sized_fields, key=lambda field: field[0], reverse=True):
        if size <= 3:
            break
        value = container[key]
        text = value if isinstance(value, str) else json.dumps(value, ensure_ascii=False)
        budget = max(3, size - excess)
        # Count escaped characters so the preview fits as a JSON string.
        first_oversized_prefix = bisect_right(
            range(min(len(text), budget - 3) + 1),
            budget,
            key=lambda length: len(json.dumps(text[:length] + "…", ensure_ascii=False)),
        )
        container[key] = text[: first_oversized_prefix - 1] + "…"
        excess -= size - len(json.dumps(container[key], ensure_ascii=False))
        if excess <= 0:
            return bounded

    # shortcut: omit a record whose structure alone exceeds the limit, retain a subset if needed.
    return {"role": "assistant", "content": "[Oversized history record omitted]"}


def _handoff_input(messages, current_task_id):
    """Return the preceding request and up to ten size-limited work records in session order."""
    request, turns = previous_task_history(messages, current_task_id)
    return {
        "previous_request": request,
        "recent_messages": [_bound_handoff_record(turn) for turn in turns[-10:]],
    }


async def build_handoff(loop, session_key, usage, *, current_request, select_input=_handoff_input):
    """Compare prior work with the normalized request and record the summary for this task."""
    session = loop.sessions.get_or_create(loop.conversation_key, skip_heartbeat=True)
    context = select_input(session.messages, session_key.chat_id)
    context["current_request"] = current_request.model_dump(
        by_alias=True, include={"from_", "to", "skill", "instruction"}
    )
    response = await loop.provider.chat(
        messages=[
            {"role": "system", "content": _HANDOFF_PROMPT},
            {"role": "user", "content": json.dumps(context, ensure_ascii=False)},
        ],
        model=loop.model,
        temperature=loop.temperature,
        session_id=session_key.safe_name(),
    )
    usage.update({k: v for k, v in (response.usage or {}).items() if isinstance(v, int)})
    handoff = (response.content or "").strip()
    if (
        response.error_kind
        or response.finish_reason not in {"stop", "end_turn"}
        or response.has_tool_calls
        or not handoff
    ):
        raise CompileFailure(
            "MODEL_UNAVAILABLE",
            "Model did not complete the compile handoff.",
            stage="agent",
        )
    await loop.record(session_key, handoff, kind="handoff")
    return {"role": "assistant", "content": handoff}


class CompileWriteTool(Tool):
    """Write under one target with the authenticated client and retain confirmed outcomes by URI."""

    name = "openviking_write"
    description = (
        "Write UTF-8 text files under the compile target and return the outcome of each. "
        "Pass one file as path and content, or several files as pages to write them "
        "together with one request."
    )
    parameters = {
        "type": "object",
        "properties": {
            "path": {"type": "string", "description": "File path relative to the target."},
            "content": {"type": "string"},
            "mode": {"type": "string", "enum": ["replace", "append"], "default": "replace"},
            "pages": {
                "type": "array",
                "minItems": 1,
                "description": "Files to write together; use instead of path and content.",
                "items": {
                    "type": "object",
                    "properties": {
                        "path": {"type": "string", "description": "File path relative to the target."},
                        "content": {"type": "string"},
                        "mode": {"type": "string", "enum": ["replace", "append"], "default": "replace"},
                    },
                    "required": ["path", "content"],
                },
            },
        },
        "required": [],
    }

    def __init__(self, client, target, save_progress):
        self.client = client
        self.target = target
        self.save_progress = save_progress
        self.outcomes: dict[str, str] = {}
        # Includes requests still in flight and requests without an authoritative receipt.
        self.unconfirmed: set[str] = set()
        self._active: set[str] = set()

    def target_uri(self, path: str) -> str:
        """Resolve an output-relative path to its storage URI, rejecting unsafe or reserved paths."""
        relative = validate_relative_file_path(path)
        return normalize_storage_target_uri(safe_join_viking_uri(self.target, relative))

    async def execute(
        self, tool_context, path: str = "", content: str = "", mode: str = "replace", pages=None
    ):
        """Return the outcome of each file after OV acknowledges the write."""
        if pages is not None:
            if path or content or not isinstance(pages, list):
                raise ValueError("Pass either path and content, or a non-empty pages list")
            return await self.write_pages(pages)
        if not path:
            raise ValueError("path is required")
        return await self.write_one(tool_context, path, content, mode)

    async def _current(self, uri: str):
        """The target's content, without the memory trailer a memory page carries."""
        try:
            old = await self.client.read_raw(uri)
        except OpenVikingError as exc:
            if exc.code != "NOT_FOUND":
                raise
            return None
        if old is not None and classify_uri(uri).context_type == "memory":
            return strip_memory_fields_trailer(old)
        return old

    async def write_pages(self, pages):
        """Write several files with one request and return the outcome of each.

        Every file is checked as a single write is before anything is sent. The
        files are unconfirmed until the one receipt names them: a file the receipt
        leaves out stays unconfirmed, unless the receipt names it as a conflict.
        """
        prepared = []
        for page in pages:
            if not isinstance(page, dict):
                raise ValueError("each page is an object with path and content")
            page_path = str(page.get("path") or "")
            body = str(page.get("content") or "")
            page_mode = page.get("mode") or "replace"
            if not page_path or page_mode not in ("replace", "append"):
                raise ValueError("each page needs a path and a mode of replace or append")
            uri = self.target_uri(page_path)
            if uri in self._active or uri in self.unconfirmed or any(uri == item[0] for item in prepared):
                raise ValueError(f"Write already in flight or awaiting confirmation: {uri}")
            self._active.add(uri)
            try:
                old = await self._current(uri)
                candidate = (old or "") + body if page_mode == "append" else body
                if classify_uri(uri).context_type == "resource":
                    validate_declared_okf_markdown(uri, candidate.encode("utf-8"))
                prepared.append((uri, body, page_mode))
            except BaseException:
                self._active.discard(uri)
                raise
        written = [uri for uri, _, _ in prepared]
        self.unconfirmed.update(written)
        await self.save_progress(self)
        try:
            try:
                receipt = await self.client.batch_write(
                    root_uri=self.target,
                    operations=[
                        {"uri": uri, "content": body, "mode": page_mode}
                        for uri, body, page_mode in prepared
                    ],
                    wait=True,
                    skip_conflicts=True,
                )
            except OpenVikingError as exc:
                not_written = exc.code in {"INVALID_ARGUMENT", "UNAUTHENTICATED", "PERMISSION_DENIED"} or (
                    exc.code == "CONFLICT"
                    and exc.details.get("conflict_type") == "path_busy"
                    and exc.details.get("retryable") is True
                )
                if not_written:
                    self.unconfirmed.difference_update(written)
                    await self.save_progress(self)
                raise
            reported = {
                uri: outcome
                for key, outcome in (("created", "created"), ("updated", "updated"), ("unchanged", "unchanged"))
                for uri in (receipt or {}).get(key) or []
            }
            conflicts = {
                str(item.get("uri"))
                for item in (receipt or {}).get("conflicts") or []
                if isinstance(item, dict)
            }
            lines = []
            for uri, _, _ in prepared:
                outcome = reported.get(uri)
                if outcome is None:
                    if uri in conflicts:
                        self.unconfirmed.discard(uri)
                        lines.append(f"conflict: {uri}")
                    else:
                        lines.append(f"unconfirmed: {uri}")
                    continue
                if outcome != "unchanged" and self.outcomes.get(uri) != "created":
                    self.outcomes[uri] = outcome
                else:
                    self.outcomes.setdefault(uri, outcome)
                self.unconfirmed.discard(uri)
                lines.append(f"{outcome}: {uri}")
            await self.save_progress(self)
            return "\n".join(lines)
        finally:
            self._active.difference_update(written)

    async def write_one(self, tool_context, path: str, content: str, mode: str = "replace"):
        """Return the file outcome after OV acknowledges the write. In-flight paths survive cancellation."""
        uri = self.target_uri(path)
        if uri in self._active or uri in self.unconfirmed:
            raise ValueError(f"Write already in flight or awaiting confirmation: {uri}")
        self._active.add(uri)
        try:
            old = await self._current(uri)
            candidate = (old or "") + content if mode == "append" else content
            if classify_uri(uri).context_type == "resource":
                validate_declared_okf_markdown(uri, candidate.encode("utf-8"))
            if old is not None and (content == old if mode == "replace" else not content):
                outcome = "unchanged"
            else:
                self.unconfirmed.add(uri)
                await self.save_progress(self)
                try:
                    receipt = await self.client.write(uri, content, mode=mode)
                except OpenVikingError as exc:
                    path_busy = (
                        exc.code == "CONFLICT"
                        and exc.details.get("conflict_type") == "path_busy"
                        and exc.details.get("retryable") is True
                    )
                    if path_busy or exc.code in {
                        "INVALID_ARGUMENT",
                        "UNAUTHENTICATED",
                        "PERMISSION_DENIED",
                    }:
                        self.unconfirmed.discard(uri)
                        await self.save_progress(self)
                    raise
                if receipt.get("uri") != uri or receipt.get("content_updated") is not True:
                    raise ValueError(f"Unconfirmed write receipt for {uri}")
                outcome = "created" if old is None else "updated"
            if outcome != "unchanged" and self.outcomes.get(uri) != "created":
                self.outcomes[uri] = outcome
            else:
                self.outcomes.setdefault(uri, outcome)
            self.unconfirmed.discard(uri)
            await self.save_progress(self)
            return f"{outcome}: {uri}"
        finally:
            self._active.remove(uri)


class CompileAddSkillTool(VikingAddSkillTool):
    """Publish workspace Skill packages only under this Compile request's target."""

    def __init__(self, client, target: str, published_uris: set[str]):
        super().__init__(client=client)
        self.target = target
        self.published_uris = published_uris

    async def execute(self, tool_context, path: str = "", to: str | None = None, **kwargs) -> str:
        """Publish path to the bound target and count the package URI after a successful receipt."""
        if to is not None and to.rstrip("/") != self.target:
            raise ValueError(f"Skill destination must match the Compile target: {self.target}")
        output = await super().execute(tool_context, path, to=self.target)
        try:
            receipt = json.loads(output)
        except json.JSONDecodeError:
            raise ValueError(output) from None
        verify = (
            f"Use openviking_list on {self.target} to look for the name from SKILL.md. "
            "If present, read its SKILL.md to verify the upload. Retry only if missing."
        )
        if not isinstance(receipt, dict):
            raise ValueError(f"Expected a Skill receipt object with status and root_uri. {verify}")
        status = receipt.get("status")
        if status != "success":
            detail = receipt.get("error") or receipt.get("message")
            reason = f" Server detail: {detail}." if detail else ""
            raise ValueError(
                f"Skill publication returned status={status!r}, expected 'success'.{reason} {verify}"
            )
        uri = receipt.get("root_uri")
        if not isinstance(uri, str) or uri.rpartition("/")[0] != self.target or uri.endswith("/"):
            raise ValueError(
                f"Skill publication reported success with root_uri={uri!r}, "
                f"expected {self.target}/<skill-name>. {verify}"
            )
        self.published_uris.add(uri)
        return output


class CompileDiffTool(Tool):
    """Page through the request's immutable source comparison using the task identity."""

    name = "openviking_diff_paths"
    description = "List added, modified and deleted source URIs. Follow next_offset until done."
    parameters = {
        "type": "object",
        "properties": {
            "offset": {"type": "integer", "minimum": 0, "default": 0},
            "limit": {"type": "integer", "minimum": 1, "maximum": 1000, "default": 20},
        },
    }

    def __init__(self, client, changes):
        self.client, self.changes = client, changes
        # Positions in failed requests that no subsequent page has covered.
        self.unread_positions: set[int] = set()

    async def execute(self, tool_context, offset=0, limit=20):
        """Return one diff page for the fixed directories and snapshots."""
        try:
            page = await self.client.diff_paths(
                self.changes["diff_dirs"],
                base=self.changes["base"],
                head=self.changes["head"],
                offset=offset,
                limit=limit,
            )
        except Exception:
            self.unread_positions.update(range(offset, offset + limit))
            raise
        if self.unread_positions:
            # A terminal page also rules out changes beyond the end of this immutable diff.
            end = page["next_offset"] if page["has_more"] else None
            self.unread_positions = {
                pos
                for pos in self.unread_positions
                if pos < offset or (end is not None and pos >= end)
            }
        return json.dumps(page, ensure_ascii=False)


class CompileReadTool(Tool):
    """Expose one OV reader within the task's source, target and Skill directories."""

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
        for uri in uris:
            if not uri.startswith("viking://"):
                raise ValueError("Supply an absolute task URI")
            uri = validate_safe_viking_uri_path(uri)
            if not any(uri == root or uri.startswith(root + "/") for root in self.roots):
                raise ValueError(f"URI outside the compile request: {uri}")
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


def _confirmed_read_hashes(target, final, messages):
    prefix = "UNCHANGED_SOURCES:"
    _, separator, last = final.rpartition("\n" + prefix)
    if separator:
        final = prefix + last
    if not final.startswith(prefix):
        return None
    try:
        confirmed = json.loads(final[len(prefix) :])
    except ValueError:
        return None
    if not isinstance(confirmed, dict) or not confirmed:
        return None
    read_hashes = {}
    for message in messages:
        if message["role"] != "tool" or message.get("name") != "openviking_multi_read":
            continue
        # Incomplete previews and ordinary reads cannot attest a complete file.
        try:
            reads = json.loads(message["content"])
        except (ValueError, TypeError):
            continue
        if isinstance(reads, list):
            for item in reads:
                if isinstance(item, dict) and item.get("success") is True:
                    uri, digest = item.get("uri"), item.get("base_hash")
                    if isinstance(uri, str) and isinstance(digest, str):
                        read_hashes[uri] = digest
    target_hashes = {}
    for source, targets in confirmed.items():
        if source not in read_hashes or not isinstance(targets, list) or not targets:
            return None
        for uri in targets:
            if (
                not isinstance(uri, str)
                or not uri.startswith(target + "/")
                or uri not in read_hashes
            ):
                return None
            target_hashes[uri] = read_hashes[uri]
    return {uri: read_hashes[uri] for uri in confirmed}, target_hashes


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


def _exec_write_receipts(output: str, target: str):
    """Yield safe child URIs that script stdout reports as updated, skipping progress lines."""
    stdout = output.partition("\nSTDERR:\n")[0].strip()
    decoder = json.JSONDecoder()
    while stdout:
        try:
            receipt, end = decoder.raw_decode(stdout)
        except ValueError:
            stdout = stdout.partition("\n")[2].lstrip()
            continue
        stdout = stdout[end:].lstrip()
        if isinstance(receipt, dict) and receipt.get("ok") is True:
            receipt = receipt.get("result")
        if not isinstance(receipt, dict) or receipt.get("content_updated") is not True:
            continue
        uri = receipt.get("uri")
        if not isinstance(uri, str):
            continue
        try:
            uri = validate_safe_viking_uri_path(uri)
        except ValueError:
            continue
        if uri.startswith(target + "/"):
            yield uri


async def run(
    loop,
    client,
    request,
    sources,
    skill,
    session_key,
    connection,
    save_progress,
    usage,
    *,
    exec_enabled=False,
):
    """Compile with task-scoped tools, retaining confirmed writes if a later turn fails."""
    changes = request.changes or {}
    incremental = (changes.get("execution") or {}).get("mode") == "incremental"
    recovery = incremental and changes.get("recovery_sources")
    assignment = {
        "mode": "incremental" if incremental else "full",
        "from": sources,
        "to": request.to,
        "instruction": request.instruction,
        "skill_uri": request.skill,
        "skill": skill,
        "time_unix": int(time.time()),
    }
    registry = ToolRegistry(config=loop.config)
    # Bind file paths to the same task workspace that exec uses.
    registry.register(CompileChildTool(WriteFileTool(), ".", merge_only=True))
    roots = [*sources, request.skill, request.to]
    unread_uris: set[str] = set()
    for reader in (VikingListTool, VikingMultiReadTool, VikingGlobTool, VikingGrepTool):
        tool = reader(config=loop.config, client=client)
        if isinstance(tool, VikingMultiReadTool):
            tool = CompileImageReadTool(tool, {})
        registry.register(
            CompileReadTool(
                tool,
                roots,
                [*sources, request.to] if recovery else [],
                unread_uris=unread_uris if reader is VikingMultiReadTool else None,
            )
        )
    diff_tool = None
    if changes:
        assignment.update({k: changes[k] for k in ("base", "head", "full_dirs", "diff_dirs")})
        if changes["diff_dirs"]:
            diff_tool = CompileDiffTool(client, changes)
            registry.register(diff_tool)
    writer = CompileWriteTool(client, request.to, save_progress)
    registry.register(writer)
    published_uris: set[str] = set()
    if classify_uri(request.to).is_skill_namespace:
        registry.register(CompileAddSkillTool(client, request.to, published_uris))
    confirmed_reads = None
    reminded_recovery = False

    async def confirm_recovery(context):
        nonlocal confirmed_reads, reminded_recovery
        if (
            writer.unconfirmed
            or published_uris
            or any(outcome != "unchanged" for outcome in writer.outcomes.values())
            or context.text.startswith("INCOMPLETE:")
        ):
            return None
        reads = _confirmed_read_hashes(request.to, context.text, context.messages)
        if reads and source_set_digest(reads[0]) == recovery:
            confirmed_reads = reads
            return None
        if reminded_recovery or context.iteration >= loop.max_iterations:
            return None
        reminded_recovery = True
        await loop.record(session_key, context.text, tool_calls=[])
        messages = loop.context.add_assistant_message(context.messages, context.text, [])
        messages.append(
            {
                "role": "user",
                "content": (
                    "The no-change recovery has no complete confirmation yet. "
                    "Finish any missing reads and use the exact UNCHANGED_SOURCES: JSON format."
                    + _RECOVERY_PROMPT
                ),
            }
        )
        return _PlainTextDelivered(messages=messages, tools_used=[])

    async def remind_write(iteration: int) -> str | None:
        """Return a progress note at a scheduled one-based iteration."""
        max_iterations = loop.max_iterations
        one_third = max_iterations // 3
        two_thirds = 2 * max_iterations // 3
        wrap_up = max_iterations - 30
        if wrap_up <= two_thirds:
            wrap_up = (two_thirds + max_iterations) // 2

        if iteration == one_third:
            return (
                "You are about one-third through the iteration budget. Complete any part of the "
                "task that is ready. Reuse results from earlier steps and focus further work on "
                "what is still needed."
            )
        if iteration == two_thirds:
            return (
                "You are about two-thirds through the iteration budget. Deliver the work that is "
                "ready and verify the result. Prioritize the remaining steps that matter most to "
                "the requested outcome."
            )
        if iteration == wrap_up and wrap_up > two_thirds:
            return (
                f"{max_iterations - iteration} rounds remain after this one. Finish the "
                "highest-priority work in progress, verify what you delivered, and report any "
                "outstanding work accurately."
            )
        return None

    captured_turns = []
    turn_usage: dict[str, int] = {}
    runtime = None
    exec_tool = loop.tools.get("exec") if exec_enabled else None
    try:
        if exec_tool is not None:
            runtime = SkillRuntimeContext(
                config=loop.config,
                sandbox_manager=loop.sandbox_manager,
                session_key=session_key,
                workspace_id=loop.sandbox_manager.to_workspace_id(session_key),
                openviking_connection=connection,
                actor_peer_id=(connection or {}).get("actor_peer_id"),
                reject_unlisted_exec_paths=False,
            )
            active = await runtime.activate_from_read(f"{request.skill}/SKILL.md", skill)
            if active is None:
                raise CompileFailure(
                    "SKILL_INVALID", "Expected a remote Skill definition", stage="agent"
                )
            assignment["skill"] = runtime.render_skill_content(active)
            # The Skill's files are not in the workspace until the Skill is on disk.
            # Name the directory, so the Skill's script is run where it is instead of
            # being searched for or written again.
            assignment["skill_dir"] = await runtime.materialize(active)

            async def execute(tool_context, command, **kwargs):
                """Keep acknowledged writes even if a later model turn fails."""
                output = await exec_tool.execute(tool_context, command, **kwargs)
                published_uris.update(_exec_write_receipts(output, request.to))
                return output

            scoped_exec = copy(exec_tool)
            scoped_exec.execute = execute
            registry.register(scoped_exec)
        assignment_text = json.dumps(assignment, ensure_ascii=False)
        workflow = _RESUME_WORKFLOW if request.conversation_id else _SOURCE_WORKFLOW
        prompt = _PROMPT.format(source_workflow=workflow)
        messages = [{"role": "system", "content": prompt + (_RECOVERY_PROMPT if recovery else "")}]
        with loop.capture_system_prompts(session_key):
            if request.conversation_id:
                messages.append(
                    await build_handoff(loop, session_key, usage, current_request=request)
                )
            messages.append({"role": "user", "content": assignment_text})
            final, reasoning, calls, tokens, _ = await loop._run_agent_loop(
                messages=messages,
                token_usage=turn_usage,
                session_key=session_key,
                tool_registry=registry,
                skill_runtime=runtime,
                openviking_connection=connection,
                captured_turns=captured_turns,
                publish_events=False,
                inject_write_experience=False,
                require_natural_completion=True,
                status_note_provider=remind_write,
                on_plain_text=confirm_recovery if recovery else None,
            )
    except Exception as exc:
        if not published_uris and not any(
            outcome in {"created", "updated"} for outcome in writer.outcomes.values()
        ):
            raise
        calls = [call for turn in captured_turns for call in turn["tool_calls"]]
        # The loop keeps its totals in turn_usage, so a turn that ends in a model
        # error still reports what it spent.
        final, tokens = f"INCOMPLETE: {str(exc) or type(exc).__name__}", turn_usage
    else:
        if final is not None:
            await loop.record(session_key, final, reasoning_content=reasoning, token_usage=tokens)
    finally:
        if runtime is not None:
            await runtime.close()
    for name, value in tokens.items():
        usage[name] = usage.get(name, 0) + value
    result = CompileResult(from_=request.from_, to=request.to, skill=request.skill)
    for uri, outcome in writer.outcomes.items():
        getattr(result, outcome).append(uri)
    has_writes = bool(result.created or result.updated or published_uris)
    result.page_count = len(writer.outcomes.keys() | published_uris)
    inspected_source = False
    # Replay attempts in order so only a successful retry of the same operation clears its error.
    write_errors: dict[str, str] = {}
    list_errors: dict[str, str] = {}
    for call in calls:
        name = call["tool_name"]
        output = call["result"]
        if name in {writer.name, "openviking_add_skill"}:
            path = call["resolved_args"].get("path")
            if name == "openviking_add_skill":
                target = f"Skill package {path!r}"
            else:
                try:
                    target = writer.target_uri(path if isinstance(path, str) else "")
                except ValueError:
                    target = f"Invalid write path {path!r}"
            if call["execute_success"]:
                write_errors.pop(target, None)
            else:
                write_errors[target] = f"{target}: {output}"[:300]
            continue
        if name == "openviking_list":
            raw_uri = call["resolved_args"].get("uri")
            try:
                uri = validate_safe_viking_uri_path(raw_uri if isinstance(raw_uri, str) else "")
            except ValueError:
                result.warnings.append(str(output)[:300])
                continue
            if any(uri == root or uri.startswith(root + "/") for root in sources):
                if call["execute_success"]:
                    inspected_source = True
                    list_errors.pop(uri, None)
                else:
                    list_errors[uri] = f"{uri}: {output}"[:300]
                continue
        if not call["execute_success"]:
            result.warnings.append(str(output)[:300])
            continue
        if name == "exec" and write_errors and published_uris:
            for uri in _exec_write_receipts(output, request.to):
                write_errors.pop(uri, None)
        elif name == CompileDiffTool.name:
            inspected_source = True
        elif name == "openviking_multi_read":
            for uri in call["resolved_args"]["uris"]:
                uri = validate_safe_viking_uri_path(uri)
                if any(uri == root or uri.startswith(root + "/") for root in sources):
                    if isinstance(output, VikingMultiReadResult) and uri in output.errors:
                        result.warnings.append(f"{uri}: {output.errors[uri]}"[:300])
                    else:
                        inspected_source = True
    result.warnings.extend(write_errors.values())
    result.warnings.extend(list_errors.values())
    if writer.unconfirmed:
        result.warnings.append("Unconfirmed writes: " + ", ".join(sorted(writer.unconfirmed)))
    unread_sources = sorted(
        uri
        for uri in unread_uris
        if any(uri == root or uri.startswith(root + "/") for root in sources)
    )
    if unread_sources:
        result.warnings.append("Unread sources: " + ", ".join(unread_sources))
    unread_diff = incremental and diff_tool is not None and bool(diff_tool.unread_positions)
    if unread_diff:
        result.warnings.append(f"Unread source diff at offset {min(diff_tool.unread_positions)}")
    incomplete = final and final.lstrip().startswith("INCOMPLETE:")
    if incomplete:
        result.warnings.append(final[:600])
    if final is not None and not has_writes and (writer.unconfirmed or incomplete):
        raise CompileFailure("COMPILE_INCOMPLETE", result.warnings[-1], stage="agent")
    allow_no_output = inspected_source if incremental else bool(request.conversation_id)
    if final is None:
        result.warnings.append("Partial compilation: iteration limit reached.")
    elif not result.page_count and (write_errors or not allow_no_output):
        raise CompileFailure(
            "COMPILE_INCOMPLETE",
            next(
                iter(write_errors.values()), "No output or verified incremental no-change result."
            ),
            stage="agent",
        )
    if (
        write_errors
        or list_errors
        or writer.unconfirmed
        or incomplete
        or final is None
        or unread_sources
        or unread_diff
    ):
        result.completion_status = "partial"
    elif confirmed_reads and not has_writes:
        result.recovery_proof = await verify_recovery_sources(client, changes, *confirmed_reads)
    return result
