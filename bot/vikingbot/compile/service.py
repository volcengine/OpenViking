"""Compile task lifecycle, collection pipelines and namespace-specific submissions."""

from __future__ import annotations

import asyncio
import errno
import json
import shutil
import time
import uuid
from collections import Counter
from collections.abc import AsyncIterator, Awaitable, Callable
from contextlib import aclosing
from dataclasses import dataclass
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import Any, Mapping

from loguru import logger

from openviking.core.namespace import classify_uri, relative_uri_path, uri_parts
from openviking.core.skill_loader import validate_skill_format
from openviking.models.model_error import ModelError, ModelErrorKind
from openviking.utils.model_aimd import OfflineModelQueue
from openviking.utils.path_safety import (
    safe_join_viking_uri,
    sanitize_relative_viking_path,
)
from openviking_cli.exceptions import OpenVikingError
from openviking_cli.utils.config.vlm_config import VLMConfig
from vikingbot.agent.loop import AgentLoop
from vikingbot.compile import file_ops
from vikingbot.compile.hashing import content_hash, digest
from vikingbot.compile.loop import CompileLoop, record_system_prompts
from vikingbot.compile.models import (
    COMPILE_DRAFT_ROOT,
    COMPILE_STAGING_ROOT,
    DEFAULT_COMPILE_INSTRUCTION,
    LOOP_TURN_FLOOR,
    TERMINAL_STATUSES,
    CompileAccepted,
    CompileErrorInfo,
    CompileFailure,
    CompileLimits,
    CompileRequest,
    CompileResult,
    CompileTask,
    SanitizedCompileRequest,
    has_directory_plan,
    utc_now,
)
from vikingbot.compile.ops.finalize import publish
from vikingbot.compile.page_plan import document_id
from vikingbot.compile.pipeline import Pipeline
from vikingbot.compile.rate_limit import retry_rate_limited
from vikingbot.compile.renderer import RenderedBundle
from vikingbot.compile.sandbox import CompileSandboxManager
from vikingbot.compile.sources import (
    IMAGE_ABSTRACT_REPRESENTATION,
    SourceShards,
    UnsupportedSource,
    read_source,
    verify_recovery_sources,
)
from vikingbot.compile.store import CompileTaskStore
from vikingbot.config.schema import SandboxBackend, SandboxMode, SessionKey
from vikingbot.openviking_mount.ov_server import VikingClient
from vikingbot.providers.base import LLMProvider, LLMResponse, LLMStreamEvent
from vikingbot.sandbox import SandboxManager
from vikingbot.sandbox.base import SandboxBackend as WorkspaceSandbox

_SKILL_EXCLUDED_FILES = frozenset(
    {".abstract.md", ".overview.md", ".relations.json", ".source.json"}
)


def _consume_background_result(future: asyncio.Future[Any], *, label: str) -> None:
    try:
        future.result()
    except asyncio.CancelledError:
        pass
    except Exception as exc:
        logger.warning("Compile {} failed after its grace deadline: {}", label, exc)


WAVE_CHECKPOINT_FILENAME = ".compile-wave-checkpoint.json"
WAVE_CHECKPOINT_VERSION = 2

_SOURCE_IDENTITY_KEYS = (
    "size",
    "modTime",
    "mod_time",
    "mtime",
    "updated_at",
    "etag",
    "sha256",
    "content_hash",
)


def _source_identity(entry: Mapping[str, Any]) -> dict[str, Any]:
    """Extract stable content-version metadata from an ls/stat entry."""
    ident: dict[str, Any] = {}
    for key in _SOURCE_IDENTITY_KEYS:
        val = entry.get(key)
        if val is not None and val != "":
            ident[key] = val
    return ident


def wave_checkpoint_signature(
    from_: list[str] | tuple[str, ...],
    to: str,
    skill: str | None,
    *,
    instruction: str = "",
    skill_digest: str = "",
) -> str:
    """Return a stable signature binding a persisted wave checkpoint to its compile inputs."""
    return digest(
        [
            sorted(from_),
            to,
            skill or "",
            instruction.strip(),
            skill_digest,
        ]
    )


def wave_inputs_hash(
    wave_files: list[str],
    source_identities: Mapping[str, Mapping[str, Any]] | None = None,
    *,
    changes: Mapping[str, Any] | None = None,
) -> str:
    """Hash a wave's ordered file URIs together with their content-version metadata."""
    items = [[uri, sorted((source_identities or {}).get(uri, {}).items())] for uri in wave_files]
    payload: Any = items
    if isinstance(changes, Mapping):
        base = changes.get("base")
        head = changes.get("head")
        if base is not None or head is not None:
            payload = {"files": items, "base": base, "head": head}
    return digest(payload)


async def _pipeline_skill_digest(pipeline: Pipeline) -> str:
    """Compute a content digest of the loaded Skill (SKILL.md + additional Skill files)."""
    parts: list[tuple[str, str]] = [
        ("SKILL.md", content_hash(getattr(pipeline, "skill", "") or ""))
    ]
    skill_dir = getattr(pipeline, "skill_dir", None)
    skill_files = getattr(pipeline, "skill_files", None) or ()
    sandbox = getattr(getattr(pipeline, "files", None), "sandbox", None)
    if skill_dir and skill_files and sandbox is not None:
        prefix = str(skill_dir).rstrip("/") + "/"
        for rel in sorted(skill_files):
            try:
                raw = await sandbox.read_file_bytes(f"{prefix}{rel}")
                parts.append((rel, content_hash(raw)))
            except Exception:
                parts.append((rel, ""))
    return digest(parts)


async def _renew_compile_sandbox(
    sandbox: WorkspaceSandbox,
    interval: float,
    owner: asyncio.Task[Any],
    *,
    fail_task: Callable[[CompileFailure], Awaitable[None]],
) -> None:
    """Renew the current sandbox immediately and every interval seconds until cancelled.

    Each health/renewal request is bounded by interval. On failure, fail_task
    persists the outcome before owner cancellation, independently of worker
    cleanup. The owner is cancelled even if persistence raises an error.
    """
    while True:
        try:
            if not await asyncio.wait_for(sandbox.is_healthy(), timeout=interval):
                raise RuntimeError("Sandbox is not healthy")
        except Exception as exc:
            failure = CompileFailure(
                "UNAVAILABLE",
                f"Sandbox renewal failed: {str(exc) or type(exc).__name__}",
                stage="sandbox",
            )
            try:
                await fail_task(failure)
            finally:
                owner.cancel()
            raise failure from exc
        await asyncio.sleep(interval)


async def _await_with_hard_timeout(
    awaitable: Awaitable[Any],
    *,
    timeout: float,
    label: str,
) -> Any:
    """Give bounded fallback work its full grace period, but never wait past it."""
    future = asyncio.ensure_future(awaitable)
    deadline = asyncio.get_running_loop().time() + timeout
    while True:
        remaining = max(0.0, deadline - asyncio.get_running_loop().time())
        try:
            done, _pending = await asyncio.wait({future}, timeout=remaining)
        except asyncio.CancelledError:
            # The task runtime may expire while an iteration-limit salvage is
            # already underway. Preserve the independent grace period.
            continue
        except BaseException:
            future.cancel()
            future.add_done_callback(
                lambda completed: _consume_background_result(completed, label=label)
            )
            raise
        if future in done:
            return future.result()
        future.cancel()
        future.add_done_callback(
            lambda completed: _consume_background_result(completed, label=label)
        )
        raise asyncio.TimeoutError


@dataclass(frozen=True)
class CompileCapabilities:
    exec_enabled: bool


class _FailedResponse(ModelError):
    """Keep a provider error response intact without granting AIMD success credit."""

    def __init__(self, response: LLMResponse):
        super().__init__(response.error_kind or ModelErrorKind.UNKNOWN, response.content or "")
        self.response = response


class _CompileProvider(LLMProvider):
    """Record outgoing compile prompts and share model-call capacity across tasks."""

    def __init__(self, provider: LLMProvider, queue: OfflineModelQueue):
        super().__init__()
        self._provider = provider
        self._queue = queue

    async def _call(self, invoke, *args, **kwargs) -> LLMResponse:
        """Record the prompt once and let the queue retry only rate-limited requests."""
        await record_system_prompts(args[0] if args else kwargs["messages"])

        async def attempt():
            response = await invoke(*args, **kwargs)
            if response.error_kind or response.finish_reason == "error":
                raise _FailedResponse(response)
            return response

        try:
            return await self._queue.call(attempt)
        except _FailedResponse as exc:
            return exc.response

    async def chat(self, *args: Any, **kwargs: Any) -> LLMResponse:
        return await self._call(self._provider.chat, *args, **kwargs)

    async def chat_stream(self, *args: Any, **kwargs: Any) -> AsyncIterator[LLMStreamEvent]:
        """Compile publishes no deltas. Only expose the final response of a completed attempt."""
        response = await self._call(self._read_stream, *args, **kwargs)
        yield LLMStreamEvent(type="response", response=response)

    async def _read_stream(self, *args, **kwargs) -> LLMResponse:
        """Hold the queue slot through stream closure and the agent's missing-response fallback."""
        response = None
        async with aclosing(self._provider.chat_stream(*args, **kwargs)) as stream:
            async for event in stream:
                if event.type == "response":
                    response = event.response
        return response if response is not None else await self._provider.chat(*args, **kwargs)

    def should_inline_tool_result_media(self, model: str | None = None) -> bool:
        """Send original evidence; model capability is decided by the endpoint."""
        return True

    def get_default_model(self) -> str:
        return self._provider.get_default_model()


def partition_waves(
    ordered: list[str],
    sizes: Mapping[str, int],
    roots: list[str] | tuple[str, ...],
    max_chars: int,
) -> list[list[str]]:
    """Group ordered source URIs into whole-document Waves bounded by max_chars."""
    if not ordered:
        return [[]]
    by_doc: dict[str, list[str]] = {}
    doc_order: list[str] = []
    for uri in ordered:
        doc = document_id(uri, roots)
        if doc not in by_doc:
            by_doc[doc] = []
            doc_order.append(doc)
        by_doc[doc].append(uri)
    waves: list[list[str]] = []
    current: list[str] = []
    used = 0
    for doc in doc_order:
        members = by_doc[doc]
        doc_size = sum(max(0, int(sizes.get(uri, 0))) for uri in members)
        if current and used + doc_size > max_chars:
            waves.append(current)
            current, used = [], 0
        current.extend(members)
        used += doc_size
    if current:
        waves.append(current)
    return waves or [[]]


class BotCompileService:
    def __init__(
        self,
        *,
        agent_loop: AgentLoop,
        limits: CompileLimits | None = None,
    ):
        self.agent_loop = agent_loop
        self.config = agent_loop.config
        self.store = CompileTaskStore(self.config.bot_data_path)
        root_vlm = getattr(self.config, "get_root_vlm_config", lambda: None)()
        model_concurrency = (root_vlm or VLMConfig()).max_concurrent
        if model_concurrency < 1:
            raise ValueError("Compile requires vlm.max_concurrent >= 1")
        # A task's workers have their own limit; vlm.max_concurrent still caps the requests
        # of every task together, so one task no longer starts as many as the model allows.
        compile_concurrency = self.config.compile.worker_concurrency
        self.limits = limits or CompileLimits(
            shard_chars=self.config.compile.shard_chars,
            wave_max_chars=self.config.compile.wave_max_chars,
            plan_batch_size=self.config.compile.plan_batch_size,
            source_concurrency=self.config.compile.map_concurrency or compile_concurrency,
            shuffle_concurrency=self.config.compile.shuffle_concurrency or compile_concurrency,
            shuffle_batch_size=self.config.compile.shuffle_batch_size,
            merge_concurrency=self.config.compile.reduce_concurrency or compile_concurrency,
            merge_batch_tokens=self.config.compile.merge_batch_tokens,
            # Cap concurrent OpenViking I/O so high vlm.max_concurrent does not trip API QPS limits.
            io_concurrency=min(model_concurrency, 16),
        )
        self._model_queue = OfflineModelQueue(
            model_concurrency,
            resource_id="bot-compile",
            model_type="vlm",
            model_name=agent_loop.model,
        )
        # Includes submissions writing their first message and active runners.
        self._conversation_users: Counter[SessionKey] = Counter()
        self._tasks: set[asyncio.Task[Any]] = set()
        self._start_lock = asyncio.Lock()
        self._started = False

    async def start(self) -> None:
        async with self._start_lock:
            if self._started:
                return
            await self.store.mark_interrupted_failed()
            await self._prune_terminal_tasks()
            self._started = True

    async def close(self) -> None:
        """Cancel active work and let task finally blocks release their sandboxes."""
        tasks = list(self._tasks)
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        self._model_queue.close()

    async def create_task(
        self,
        request: CompileRequest,
        *,
        principal_scope: str,
        task_id: str | None = None,
    ) -> CompileAccepted:
        await self.start()
        if task_id is not None:
            try:
                existing = await self.store.get(task_id)
            except ValueError as exc:
                raise CompileFailure(
                    "INVALID_ARGUMENT",
                    "Idempotency-Key must be a valid Compile task ID.",
                    stage="queued",
                ) from exc
            if existing is not None:
                if existing.principal_scope != principal_scope:
                    raise CompileFailure(
                        "PERMISSION_DENIED",
                        "Compile session belongs to another principal.",
                        stage="queued",
                    )
                return CompileAccepted(
                    session_id=existing.task_id,
                    task_id=existing.task_id,
                    status="accepted",
                    to=existing.sanitized_request.to,
                )
        runner_started = False
        conversation_key = None
        try:
            connection = (
                request.openviking_connection.model_dump(exclude_none=True)
                if request.openviking_connection is not None
                else None
            )
            if not connection and self._openviking_auth_mode() != "dev":
                raise CompileFailure(
                    "UNAVAILABLE",
                    "Compile requires an authenticated OpenViking connection.",
                    stage="queued",
                )
            connection = connection or {}
            account_id = connection.get("account_id")
            if self._openviking_auth_mode() != "dev" and not (account_id or "").strip():
                raise CompileFailure(
                    "UNAUTHENTICATED", "Compile requires account_id.", stage="queued"
                )
            normalized_request = await self._normalize_request(request, connection=connection)
            task_id = task_id or "cmp_" + uuid.uuid4().hex
            now = utc_now()
            task = CompileTask(
                task_id=task_id,
                principal_scope=principal_scope,
                sanitized_request=normalized_request,
                meta={},
                status="accepted",
                stage="queued",
                created_at=now,
                updated_at=now,
            )
            if normalized_request.conversation_id:
                try:
                    exists = self.agent_loop.sessions.has_persisted(task.conversation_key)
                except OSError as exc:
                    if exc.errno != errno.ENAMETOOLONG:
                        raise
                    exists = False
                if not exists:
                    raise CompileFailure(
                        "NOT_FOUND", "Compile conversation not found.", stage="queued"
                    )
            try:
                await self.store.create(task)
            except FileExistsError:
                existing = await self.store.get(task_id)
                if existing is None or existing.principal_scope != principal_scope:
                    raise CompileFailure(
                        "PERMISSION_DENIED",
                        "Compile session belongs to another principal.",
                        stage="queued",
                    )
                return CompileAccepted(
                    session_id=existing.task_id,
                    task_id=existing.task_id,
                    status="accepted",
                    to=existing.sanitized_request.to,
                )
            conversation_key = task.conversation_key
            self._conversation_users[conversation_key] += 1
            try:
                instruction = normalized_request.model_dump_json(
                    by_alias=True, exclude={"conversation_id"}, exclude_none=True
                )
                await self.agent_loop.sessions.append_messages(
                    conversation_key,
                    [{"role": "user", "content": instruction, "task_id": task_id}],
                    skip_heartbeat=True,
                )
            except Exception as exc:
                failure = CompileFailure(
                    "INTERNAL", "Cannot persist compile conversation.", stage="queued"
                )
                await self._fail(task_id, failure)
                raise failure from exc
            runner = asyncio.create_task(
                self._run_task_with_cleanup(task_id, normalized_request, connection),
                name=f"compile:{task_id}",
            )
            self._tasks.add(runner)
            runner.add_done_callback(self._tasks.discard)
            # A runner cancelled before its first turn never enters its coroutine's finally block.
            runner.add_done_callback(lambda _: self._release_conversation(conversation_key))
            runner_started = True
            return CompileAccepted(
                session_id=task_id,
                task_id=task_id,
                to=normalized_request.to,
            )
        finally:
            if not runner_started and conversation_key is not None:
                self._release_conversation(conversation_key)

    def _release_conversation(self, key: SessionKey) -> None:
        """Release one task's claim on key and evict its history when the last task exits."""
        self._conversation_users[key] -= 1
        if not self._conversation_users[key]:
            del self._conversation_users[key]
            self.agent_loop.sessions.evict(key)

    async def _finish_task(
        self,
        task_id: str,
        mutate: Callable[[CompileTask], None],
        *,
        published_drafts: dict[str, str] | None = None,
    ) -> None:
        """Save the terminal transition and record its outcome and confirmed drafts once."""
        finished = False

        def finish(task: CompileTask) -> None:
            nonlocal finished
            if task.status not in TERMINAL_STATUSES:
                mutate(task)
                finished = task.status in TERMINAL_STATUSES

        task = await self.store.update(task_id, finish)
        if finished:
            try:
                await self._record_result(task, published_drafts=published_drafts)
            except OSError as exc:
                logger.warning(
                    "Compile {} could not write its final session result: {}", task_id, exc
                )

    async def _record_result(
        self, task: CompileTask, *, published_drafts: dict[str, str] | None = None
    ) -> None:
        """Append the outcome with any confirmed target URIs mapped to their draft paths."""
        sessions = self.agent_loop.sessions
        key = task.conversation_key
        if not sessions.has_persisted(key):
            return
        outcome = {"status": task.status, "stage": task.stage}
        if task.result:
            outcome["result"] = task.public_dict()["result"]
        if task.error:
            outcome["error"] = task.error.model_dump()
        if published_drafts:
            outcome["published_drafts"] = published_drafts
        if task.meta.get("drafts_preserved") is not None:
            outcome["drafts_preserved"] = task.meta["drafts_preserved"]
        await sessions.append_messages(
            key,
            [
                {
                    "role": "assistant",
                    "kind": "compile_result",
                    "task_id": task.task_id,
                    "content": json.dumps(outcome, ensure_ascii=False),
                }
            ],
            skip_heartbeat=True,
        )

    async def get_task(
        self, task_id: str, *, principal_scope: str, include_recovery_proof: bool = False
    ) -> dict[str, Any] | None:
        await self.start()
        try:
            task = await self.store.get(task_id)
        except ValueError:
            return None
        if task is None or task.principal_scope != principal_scope:
            return None
        return task.public_dict(include_recovery_proof=include_recovery_proof)

    async def cancel_task(self, task_id: str, *, principal_scope: str) -> dict[str, Any] | None:
        """Request cooperative cancellation of one principal-owned Compile task."""
        await self.start()
        try:
            task = await self.store.get(task_id)
        except ValueError:
            return None
        if task is None or task.principal_scope != principal_scope:
            return None
        if task.status in TERMINAL_STATUSES:
            return task.public_dict()

        def request_cancellation(current: CompileTask) -> None:
            if current.principal_scope != principal_scope or current.status in TERMINAL_STATUSES:
                return
            current.status = "cancelling"

        task = await self.store.update(task_id, request_cancellation)
        if task.principal_scope != principal_scope:
            return None
        if task.status in TERMINAL_STATUSES:
            return task.public_dict()

        runner = next(
            (
                candidate
                for candidate in self._tasks
                if candidate.get_name() == f"compile:{task_id}"
            ),
            None,
        )
        if runner is None or not runner.cancel():
            await self._finish_cancellation(task_id)
        latest = await self.store.get(task_id)
        return latest.public_dict() if latest is not None else None

    def _openviking_auth_mode(self) -> str:
        ov_server = getattr(self.config, "ov_server", None)
        return str(getattr(ov_server, "effective_auth_mode", "") or "").strip().lower()

    def _compile_capabilities(self) -> CompileCapabilities:
        sandbox = getattr(self.config, "sandbox", None)
        if not getattr(sandbox, "allow_compile_exec", False):
            return CompileCapabilities(exec_enabled=False)
        try:
            backend = SandboxBackend(getattr(sandbox, "backend", None))
        except (TypeError, ValueError):
            return CompileCapabilities(exec_enabled=False)
        if backend == SandboxBackend.DIRECT:
            return CompileCapabilities(exec_enabled=bool(sandbox.backends.direct.allow_exec))
        return CompileCapabilities(exec_enabled=True)

    async def _prune_terminal_tasks(self) -> None:
        await self.store.prune_terminal(
            retention_seconds=self.limits.terminal_task_retention_seconds,
            max_records=self.limits.terminal_task_records,
        )

    async def _run_task_with_cleanup(
        self,
        task_id: str,
        request: SanitizedCompileRequest,
        connection: dict[str, Any],
    ) -> None:
        try:
            await self._run_task(task_id, request, connection)
        except asyncio.CancelledError:
            task = await self.store.get(task_id)
            if task is None or task.status != "cancelling":
                raise
        finally:
            try:
                await self._finish_cancellation(task_id)
            finally:
                await self._prune_terminal_tasks()

    async def _finish_cancellation(self, task_id: str) -> None:
        def finish(task: CompileTask) -> None:
            if task.status != "cancelling":
                return
            task.status = "cancelled"
            task.stage = "cancelled"
            task.result = None
            task.error = None

        try:
            await self._finish_task(task_id, finish)
        except (FileNotFoundError, ValueError):
            return

    async def _normalize_request(
        self,
        request: CompileRequest,
        *,
        connection: Mapping[str, Any],
    ) -> SanitizedCompileRequest:
        args = request.args or {}
        conversation_id = None
        if "session-id" in args:
            conversation_id = args["session-id"]
            if not isinstance(conversation_id, str) or not conversation_id.strip():
                raise CompileFailure(
                    "INVALID_ARGUMENT",
                    "args.session-id must be a non-empty string.",
                    stage="queued",
                )
        loop_turn = None
        requested_turns = args.get("loop_turn")
        if type(requested_turns) is int and requested_turns > 0:
            loop_turn = max(LOOP_TURN_FLOOR, requested_turns)
        changes = args.get("changes")
        if changes is not None:
            valid = (
                has_directory_plan(changes)
                and "base" in changes
                and "head" in changes
                and all(
                    isinstance(changes[key], list)
                    and all(isinstance(uri, str) and uri.strip() for uri in changes[key])
                    for key in ("diff_dirs", "full_dirs")
                )
            )
            valid = valid and all(
                changes.get(key) is None
                or isinstance(changes[key], str)
                and bool(changes[key].strip())
                for key in ("base", "head")
            )
            execution = changes.get("execution") if isinstance(changes, dict) else None
            valid = (
                valid
                and isinstance(execution, dict)
                and execution.get("mode") in ("full", "incremental")
            )
            if not valid:
                raise CompileFailure(
                    "INVALID_ARGUMENT", "Invalid args.changes directory plan", stage="queued"
                )
            if changes["diff_dirs"] and (
                not changes.get("base") or not changes.get("head") or execution["mode"] == "full"
            ):
                raise CompileFailure(
                    "INVALID_ARGUMENT", "diff_dirs require incremental base/head", stage="queued"
                )
            if not changes.get("head") and execution["mode"] != "full":
                raise CompileFailure(
                    "INVALID_ARGUMENT",
                    "Unavailable snapshots require full execution",
                    stage="queued",
                )
        raw_sources = [str(value).strip() for value in request.from_]
        if not raw_sources or any(not value for value in raw_sources):
            raise CompileFailure(
                "INVALID_ARGUMENT", "from must contain files or directories", stage="queued"
            )
        client = await VikingClient.create(connection=connection, config=self.config)
        try:
            sources: list[str] = []
            for raw_uri in raw_sources:
                attrs = await client.attrs(raw_uri)
                canonical = str(attrs.get("uri") or "").rstrip("/")
                if canonical not in sources:
                    sources.append(canonical)
            if changes is not None:
                diff_dirs, full_dirs = changes["diff_dirs"], changes["full_dirs"]
                if set(diff_dirs) & set(full_dirs) or set(diff_dirs + full_dirs) != set(sources):
                    raise CompileFailure(
                        "INVALID_ARGUMENT",
                        "Directory plan must partition the canonical from list",
                        stage="queued",
                    )
            skill_uri = request.skill.strip().rstrip("/")
            if skill_uri.endswith("/SKILL.md"):
                skill_uri = skill_uri[: -len("/SKILL.md")]
            skill_attrs = await client.attrs(skill_uri)
            canonical_skill = str(skill_attrs.get("uri") or "").rstrip("/")
            skill_stat = await client.stat(canonical_skill)
            if not skill_stat.get("isDir"):
                raise CompileFailure(
                    "SKILL_INVALID",
                    "--skill must resolve to a Skill directory or SKILL.md",
                    stage="queued",
                )
            self._skill_name_and_target(canonical_skill)

            raw_target = request.to.strip().rstrip("/")
            try:
                target_stat = await client.stat(raw_target)
            except OpenVikingError as exc:
                if exc.code != "NOT_FOUND":
                    raise
                self._validate_target_directory(raw_target, {"isDir": True})
                await client.mkdir(raw_target, description="compile target folder")
                target_stat = await client.stat(raw_target)
            target = str(target_stat.get("uri") or "").rstrip("/")
            self._validate_target_directory(target, target_stat)
        except CompileFailure:
            raise
        except OpenVikingError as exc:
            raise CompileFailure(exc.code, str(exc), stage="queued") from exc
        except Exception as exc:
            raise CompileFailure("INVALID_ARGUMENT", str(exc), stage="queued") from exc
        finally:
            await client.close()

        instruction = (request.instruction or "").strip()
        return SanitizedCompileRequest(
            **{
                "from": sources,
                "to": target,
                "instruction": instruction or DEFAULT_COMPILE_INSTRUCTION,
                "skill": canonical_skill,
                "changes": changes,
                "loop_turn": loop_turn,
                "conversation_id": conversation_id,
            }
        )

    @staticmethod
    def _validate_target_directory(target: str, stat: Mapping[str, Any]) -> None:
        if not stat.get("isDir"):
            raise CompileFailure(
                "INVALID_ARGUMENT", "Compile target must be a directory", stage="queued"
            )
        if target.rsplit("/", 1)[-1] in _SKILL_EXCLUDED_FILES:
            raise CompileFailure(
                "INVALID_ARGUMENT",
                "Compile target must not be an OpenViking derived directory",
                stage="queued",
            )
        classification = classify_uri(target)
        parts = uri_parts(target)
        if classification.context_type == "skill":
            if not classification.is_skill_namespace or (
                classification.scope == "agent" and parts != ["agent", "skills"]
            ):
                raise CompileFailure(
                    "INVALID_ARGUMENT",
                    "Compile Skill target must be a supported skills namespace",
                    stage="queued",
                )
            return
        if classification.context_type not in {"resource", "memory"}:
            raise CompileFailure(
                "INVALID_ARGUMENT",
                "Compile target must be a resource, memory, or skills directory",
                stage="queued",
            )
        if classification.context_type == "memory":
            if (
                classification.content_index is None
                or len(parts) <= classification.content_index + 1
            ):
                raise CompileFailure(
                    "INVALID_ARGUMENT",
                    "Compile target must be inside a memory type directory",
                    stage="queued",
                )
        elif parts == ["resources"] or (
            classification.content_index is not None
            and len(parts) <= classification.content_index + 1
        ):
            raise CompileFailure(
                "INVALID_ARGUMENT",
                "Compile target must be inside a resource directory",
                stage="queued",
            )

    @staticmethod
    def _skill_name_and_target(skill_uri: str) -> tuple[str, str]:
        classification = classify_uri(skill_uri)
        if not classification.is_skill:
            raise CompileFailure(
                "SKILL_INVALID", "Skill URI is outside a skills namespace", stage="queued"
            )
        if not classification.is_skill_root:
            raise CompileFailure(
                "SKILL_INVALID", "Skill URI must identify one Skill root", stage="queued"
            )
        assert classification.content_index is not None
        parts = classification.parts
        return (
            parts[-1],
            "viking://" + "/".join(parts[: classification.content_index + 1]),
        )

    async def _run_task(
        self,
        task_id: str,
        request: SanitizedCompileRequest,
        connection: dict[str, Any],
    ) -> None:
        try:
            await self._execute_task(task_id, request, connection)
        except CompileFailure as exc:
            await self._fail(task_id, exc)
        except Exception as exc:
            logger.exception("Compile task {} failed", task_id)
            task = await self.store.get(task_id)
            stage = task.stage if task else "agent"
            code = self._unexpected_error_code(exc, stage=stage)
            await self._fail(task_id, CompileFailure(code, str(exc), stage=stage))

    async def _execute_task(
        self,
        task_id: str,
        request: SanitizedCompileRequest,
        connection: dict[str, Any],
    ) -> None:
        target_type = classify_uri(request.to).context_type
        session_key = SessionKey(type="compile", channel_id=task_id, chat_id=task_id)
        task_config = self.config.model_copy(
            update={
                "skills": [],
                "sandbox": self.config.sandbox.model_copy(deep=True),
            }
        )
        task_config.sandbox.mode = SandboxMode.PER_SESSION
        workspace_parent = self.config.bot_data_path / "compile_workspaces" / task_id
        if task_config.uses_managed_opensandbox:
            workspace_parent = task_config.opensandbox_workspaces_path / "compile" / task_id
        sandbox_manager = CompileSandboxManager(
            task_config, workspace_parent, task_config.workspace_path, connection=connection
        )
        workspace = sandbox_manager.get_workspace_path(session_key)
        client: VikingClient | None = None
        sandbox: WorkspaceSandbox | None = None
        compile_started_at = time.monotonic()
        agent_usage: dict[str, int] = {}
        preserve_workspace = False
        drafts_preserved = False
        renewal_task = None
        try:
            await self._set_state(task_id, status="running", stage="collecting_context")
            client = await VikingClient.create(connection=connection, config=self.config)
            task = await self.store.get(task_id)
            skill_text = await client.read_raw(f"{request.skill}/SKILL.md")
            if not skill_text.strip():
                raise ValueError("Compile Skill is empty")
            # An empty task workspace prevents bootstrap files from becoming outputs.
            workspace.mkdir(parents=True, exist_ok=True)
            sandbox = await sandbox_manager.get_sandbox(session_key)
            if task_config.sandbox.backend == SandboxBackend.OPENSANDBOX:
                interval = task_config.sandbox.backends.opensandbox.runtime.timeout / 3
                renewal_task = asyncio.create_task(
                    _renew_compile_sandbox(
                        sandbox,
                        interval,
                        asyncio.current_task(),
                        fail_task=lambda failure: self._fail(task_id, failure),
                    )
                )
            loop_args = {
                "conversation_key": task.conversation_key,
                "session_manager": self.agent_loop.sessions,
                "bus": self.agent_loop.bus,
                "provider": _CompileProvider(self.agent_loop.provider, self._model_queue),
                "workspace": workspace,
                "model": self.agent_loop.model,
                "temperature": self.agent_loop.temperature,
                "sandbox_manager": sandbox_manager,
                "config": task_config,
            }
            pipeline = Pipeline(
                client=client,
                sandbox=sandbox,
                loop=CompileLoop(**loop_args),
                session_key=session_key,
                connection=connection,
                limits=self.limits,
                request=request,
                skill=skill_text,
                usage=agent_usage,
                exec_enabled=self._compile_capabilities().exec_enabled,
                agent_runner_url=(
                    self.config.compile.agent_runner_url
                    if self.config.compile.agent_runner == "http"
                    else None
                ),
            )
            preserve_workspace = True
            preserve_workspace, drafts_preserved = await self._run_pipeline(task_id, pipeline)
        except BaseException as exc:
            # Source and merge evidence must survive failed or cancelled pipeline execution.
            preserve_workspace = preserve_workspace or target_type in {"resource", "skill"}
            if (
                isinstance(exc, asyncio.CancelledError)
                and renewal_task is not None
                and renewal_task.done()
            ):
                renewal_task.result()
            raise
        finally:
            if renewal_task is not None:
                renewal_task.cancel()
                await asyncio.gather(renewal_task, return_exceptions=True)
            self._log_compile_usage(
                task_id,
                elapsed_seconds=time.monotonic() - compile_started_at,
                usage=agent_usage,
            )
            await self._cleanup_execution_resources(
                sandbox_manager=sandbox_manager,
                session_key=session_key,
                client=client,
                workspace_parent=workspace_parent,
                preserve_workspace=preserve_workspace,
                drafts_preserved=drafts_preserved,
            )

    async def _run_multi_wave_pipeline(
        self,
        *,
        task_id: str,
        pipeline: Pipeline,
        ordered_files: list[str],
        raw_waves_estimate: int,
        deleted_notices: list[dict[str, Any]],
        make_source_shards: Callable[..., AsyncIterator[Any]],
        record_metrics: Callable[[CompileTask], None],
        unsupported: set[str],
        source_identities: Mapping[str, Mapping[str, Any]] | None = None,
    ) -> tuple[bool, bool]:
        """Execute bounded sequential Waves via streaming sanitized-char packing."""
        request = pipeline.request
        all_created: list[str] = []
        all_updated: list[str] = []
        all_unchanged: list[str] = []
        all_conflicts: list[dict[str, Any]] = []
        all_warnings: list[str] = []
        all_failures: list[str] = []
        all_published: set[str] = set()
        published_drafts: dict[str, str] = {}
        total_links = 0
        partial = False
        used_receipt = False
        last_pipeline = pipeline

        # Group ordered source URIs by whole document so a document is never split across waves.
        by_doc: dict[str, list[str]] = {}
        doc_order: list[str] = []
        for uri in ordered_files:
            doc = document_id(uri, request.from_)
            if doc not in by_doc:
                by_doc[doc] = []
                doc_order.append(doc)
            by_doc[doc].append(uri)
        doc_groups: list[tuple[str, list[str]]] = [(doc, by_doc[doc]) for doc in doc_order]

        checkpoint_uri = safe_join_viking_uri(request.to, WAVE_CHECKPOINT_FILENAME)
        skill_digest = await _pipeline_skill_digest(pipeline)
        checkpoint_sig = wave_checkpoint_signature(
            request.from_,
            request.to,
            request.skill,
            instruction=request.instruction or "",
            skill_digest=skill_digest,
        )

        # Load any previously completed wave checkpoints for same-pod or cross-pod resume.
        completed_waves: dict[str, dict[str, Any]] = {}
        try:
            session = await pipeline.loop.sessions.get_or_create(pipeline.loop.conversation_key)
            for msg in getattr(session, "messages", ()) or ():
                meta = msg.get("metadata") if isinstance(msg, dict) else None
                if (
                    isinstance(meta, dict)
                    and meta.get("kind") == "wave_checkpoint"
                    and isinstance(meta.get("inputs_hash"), str)
                    and meta.get("signature") == checkpoint_sig
                ):
                    try:
                        completed_waves[meta["inputs_hash"]] = json.loads(
                            msg.get("content") or "{}"
                        )
                    except ValueError:
                        pass
        except Exception:
            pass

        try:
            raw_ckpt = await retry_rate_limited(
                lambda: pipeline.client.download_bytes(checkpoint_uri)
            )
            ckpt_data = json.loads(raw_ckpt.decode("utf-8"))
            if (
                isinstance(ckpt_data, dict)
                and ckpt_data.get("version") == WAVE_CHECKPOINT_VERSION
                and ckpt_data.get("signature") == checkpoint_sig
                and isinstance(ckpt_data.get("waves"), dict)
            ):
                for w_hash, w_info in ckpt_data["waves"].items():
                    if isinstance(w_hash, str) and isinstance(w_info, dict):
                        completed_waves.setdefault(w_hash, w_info)
                logger.info(
                    "Compile {} loaded {} persisted wave checkpoints from {}",
                    task_id,
                    len(ckpt_data["waves"]),
                    checkpoint_uri,
                )
        except OpenVikingError as exc:
            if exc.code != "NOT_FOUND":
                logger.warning(
                    "Compile {} could not read wave checkpoint {}: {}",
                    task_id,
                    checkpoint_uri,
                    exc,
                )
        except Exception as exc:
            logger.warning(
                "Compile {} ignored unreadable wave checkpoint {}: {}",
                task_id,
                checkpoint_uri,
                exc,
            )

        async def _prefetch_doc(members: list[str]) -> tuple[dict[str, Any], int]:
            """Read and sanitize one document's files once, returning prefetched results and chars."""
            prefetched: dict[str, Any] = {}
            sanitized_chars = 0
            for start in range(0, len(members), 8):
                batch = members[start : start + 8]
                contents = await asyncio.gather(
                    *(read_source(pipeline.client, uri) for uri in batch),
                    return_exceptions=True,
                )
                for uri, content in zip(batch, contents, strict=True):
                    if isinstance(content, BaseException) and not isinstance(content, Exception):
                        raise content
                    prefetched[uri] = content
                    if isinstance(content, str):
                        sanitized_chars += len(content)
            return prefetched, sanitized_chars

        def _match_completed_prefix(start_doc_idx: int) -> tuple[str, dict[str, Any], int] | None:
            """Check whether a saved completed wave matches the exact remaining prefix at start_doc_idx."""
            if not completed_waves or start_doc_idx >= len(doc_groups):
                return None
            for saved_hash, saved_info in completed_waves.items():
                saved_files = saved_info.get("wave_files")
                if not isinstance(saved_files, list) or not saved_files:
                    continue
                collected: list[str] = []
                end_idx = start_doc_idx
                while end_idx < len(doc_groups) and len(collected) < len(saved_files):
                    collected.extend(doc_groups[end_idx][1])
                    end_idx += 1
                if collected == saved_files and (
                    wave_inputs_hash(saved_files, source_identities, changes=request.changes)
                    == saved_hash
                ):
                    return saved_hash, saved_info, end_idx
            return None

        waves_completed = 0
        wave_idx = 0
        doc_idx = 0
        pending_docs: list[tuple[list[str], dict[str, Any], int]] = []
        max_chars = self.limits.wave_max_chars
        tail_slack = int(max_chars * 0.20) if max_chars > 0 else 0

        while doc_idx < len(doc_groups) or pending_docs:
            current_task = await self.store.get(task_id)
            if current_task.status in TERMINAL_STATUSES or current_task.status == "cancelling":
                raise asyncio.CancelledError()
            wave_idx += 1

            # Fast-path checkpoint reuse without re-downloading completed waves.
            if not pending_docs:
                matched = _match_completed_prefix(doc_idx)
                if matched is not None:
                    saved_hash, saved, next_doc_idx = matched
                    is_last = next_doc_idx >= len(doc_groups)
                    if not (is_last and deleted_notices):
                        doc_idx = next_doc_idx
                        reported_total = (
                            wave_idx if is_last else max(wave_idx + 1, raw_waves_estimate)
                        )
                        all_created.extend(saved.get("created") or [])
                        all_updated.extend(saved.get("updated") or [])
                        all_unchanged.extend(saved.get("unchanged") or [])
                        all_published.update(saved.get("published") or [])
                        used_receipt = True
                        waves_completed += 1

                        def _mark_reused(
                            task, idx=wave_idx, tot=reported_total, done=waves_completed
                        ):
                            record_metrics(task)
                            task.meta.setdefault("pipeline", {})["waves"] = {
                                "current": idx,
                                "total": tot,
                                "completed": done,
                            }

                        await self.store.update(task_id, _mark_reused)
                        logger.info(
                            "Compile {} reusing completed wave {}/{} ({})",
                            task_id,
                            wave_idx,
                            reported_total,
                            saved_hash[:12],
                        )
                        continue

            # Stream-pack whole documents up to wave_max_chars of sanitized text.
            # If the remaining corpus fits within a 20% tail slack, absorb it into the
            # current wave instead of spawning a tiny low-concurrency tail wave.
            wave_files: list[str] = []
            wave_prefetched: dict[str, Any] = {}
            used_chars = 0
            while pending_docs:
                p_members, p_prefetched, p_chars = pending_docs[0]
                if wave_files and max_chars > 0 and used_chars + p_chars > max_chars:
                    break
                pending_docs.pop(0)
                wave_files.extend(p_members)
                wave_prefetched.update(p_prefetched)
                used_chars += p_chars
            if (
                pending_docs
                and doc_idx >= len(doc_groups)
                and tail_slack > 0
                and used_chars + sum(p[2] for p in pending_docs) <= max_chars + tail_slack
            ):
                for p_members, p_prefetched, p_chars in pending_docs:
                    wave_files.extend(p_members)
                    wave_prefetched.update(p_prefetched)
                    used_chars += p_chars
                pending_docs.clear()
            while doc_idx < len(doc_groups) and not pending_docs:
                _, members = doc_groups[doc_idx]
                doc_prefetched, doc_chars = await _prefetch_doc(members)
                doc_idx += 1
                if wave_files and max_chars > 0 and used_chars + doc_chars > max_chars:
                    tail_buf: list[tuple[list[str], dict[str, Any], int]] = [
                        (members, doc_prefetched, doc_chars)
                    ]
                    tail_chars = doc_chars
                    absorbed_tail = False
                    if tail_slack > 0 and used_chars + tail_chars <= max_chars + tail_slack:
                        while doc_idx < len(doc_groups):
                            _, t_members = doc_groups[doc_idx]
                            t_prefetched, t_chars = await _prefetch_doc(t_members)
                            doc_idx += 1
                            tail_buf.append((t_members, t_prefetched, t_chars))
                            tail_chars += t_chars
                            if used_chars + tail_chars > max_chars + tail_slack:
                                break
                        if (
                            doc_idx >= len(doc_groups)
                            and used_chars + tail_chars <= max_chars + tail_slack
                        ):
                            for t_members, t_prefetched, t_chars in tail_buf:
                                wave_files.extend(t_members)
                                wave_prefetched.update(t_prefetched)
                                used_chars += t_chars
                            absorbed_tail = True
                    if not absorbed_tail:
                        pending_docs.extend(tail_buf)
                    break
                wave_files.extend(members)
                wave_prefetched.update(doc_prefetched)
                used_chars += doc_chars

            is_last = doc_idx >= len(doc_groups) and not pending_docs
            reported_total = wave_idx if is_last else max(wave_idx + 1, raw_waves_estimate)
            wave_hash = wave_inputs_hash(wave_files, source_identities, changes=request.changes)
            wave_notices = deleted_notices if is_last else []

            def _mark_wave(task, idx=wave_idx, tot=reported_total, done=waves_completed):
                record_metrics(task)
                task.meta.setdefault("pipeline", {})["waves"] = {
                    "current": idx,
                    "total": tot,
                    "completed": done,
                }

            await self.store.update(task_id, _mark_wave)
            if wave_hash in completed_waves and not wave_notices:
                saved = completed_waves[wave_hash]
                all_created.extend(saved.get("created") or [])
                all_updated.extend(saved.get("updated") or [])
                all_unchanged.extend(saved.get("unchanged") or [])
                all_published.update(saved.get("published") or [])
                used_receipt = True
                waves_completed += 1
                wave_prefetched.clear()
                await self.store.update(
                    task_id,
                    lambda task, idx=wave_idx, tot=reported_total, done=waves_completed: _mark_wave(
                        task, idx=idx, tot=tot, done=done
                    ),
                )
                logger.info(
                    "Compile {} reusing completed wave {}/{} ({})",
                    task_id,
                    wave_idx,
                    reported_total,
                    wave_hash[:12],
                )
                continue

            wave_pipeline = pipeline if wave_idx == 1 else pipeline.for_next_wave()
            last_pipeline = wave_pipeline
            logger.info(
                "Compile {} starting wave {}/{} ({} files, {} sanitized chars)",
                task_id,
                wave_idx,
                reported_total,
                len(wave_files),
                used_chars,
            )
            wave_rendered = await wave_pipeline.run(
                make_source_shards(
                    wave_pipeline, wave_files, wave_notices, prefetched=wave_prefetched
                ),
                notices=wave_notices,
            )
            wave_prefetched.clear()
            current_task = await self.store.get(task_id)
            if current_task.status in TERMINAL_STATUSES or current_task.status == "cancelling":
                raise asyncio.CancelledError()
            wave_result = {"created": [], "updated": [], "unchanged": [], "conflicts": []}
            if wave_rendered.operations:
                wave_result = await publish(
                    wave_pipeline, wave_rendered, wait_for_index=not is_last
                )
            wave_conflicts = wave_result.get("conflicts", [])
            for conflict in wave_conflicts:
                wave_pipeline.warnings.append(
                    f"Unresolved target conflict: {conflict['uri']}: {conflict['message']}"
                )
            wave_pub = {
                *wave_result.get("created", []),
                *wave_result.get("updated", []),
                *wave_result.get("unchanged", []),
                *wave_rendered.unchanged,
            }
            all_created.extend(wave_result.get("created", []))
            all_updated.extend(wave_result.get("updated", []))
            all_unchanged.extend([*wave_rendered.unchanged, *wave_result.get("unchanged", [])])
            all_conflicts.extend(wave_conflicts)
            all_published.update(wave_pub)
            all_warnings.extend(wave_pipeline.warnings)
            all_failures.extend(wave_pipeline.failures)
            total_links += wave_rendered.link_count
            used_receipt = used_receipt or wave_rendered.used_publication_receipt
            expected_wave = (
                set(wave_files) | {notice["uri"] for notice in wave_notices}
            ) - unsupported
            if (
                wave_pipeline.failures
                or wave_conflicts
                or not wave_pipeline.fully_published(
                    expected_wave, wave_pub, wave_rendered.deleted_on_resume
                )
            ):
                partial = True
            for doc in wave_pipeline.artifacts:
                uri = safe_join_viking_uri(request.to, doc.path)
                if uri in wave_pub:
                    published_drafts[uri] = doc.workspace_path
            if wave_pub:
                waves_completed += 1
                await self.store.update(
                    task_id,
                    lambda task, idx=wave_idx, tot=reported_total, done=waves_completed: _mark_wave(
                        task, idx=idx, tot=tot, done=done
                    ),
                )
            if not wave_pipeline.failures and not wave_conflicts:
                wave_record = {
                    "wave": wave_idx,
                    "wave_files": wave_files,
                    "created": wave_result.get("created", []),
                    "updated": wave_result.get("updated", []),
                    "unchanged": wave_result.get("unchanged", []),
                    "published": sorted(wave_pub),
                }
                completed_waves[wave_hash] = wave_record
                await wave_pipeline.loop.record(
                    wave_pipeline.session_key,
                    json.dumps(wave_record, ensure_ascii=False),
                    inputs_hash=wave_hash,
                    signature=checkpoint_sig,
                    kind="wave_checkpoint",
                    stage="wave",
                    worker=f"wave-{wave_idx}",
                )
                try:
                    ckpt_payload = json.dumps(
                        {
                            "version": WAVE_CHECKPOINT_VERSION,
                            "signature": checkpoint_sig,
                            "total_waves": reported_total,
                            "waves": completed_waves,
                        },
                        ensure_ascii=False,
                    )
                    await retry_rate_limited(
                        lambda payload=ckpt_payload: pipeline.client.write(
                            checkpoint_uri, payload, mode="replace"
                        )
                    )
                except Exception as exc:
                    logger.warning(
                        "Compile {} could not persist wave checkpoint {}: {}",
                        task_id,
                        checkpoint_uri,
                        exc,
                    )
            if not is_last:
                try:
                    await wave_pipeline.files.sandbox.remove_tree(COMPILE_DRAFT_ROOT)
                except Exception:
                    pass

        total_waves = wave_idx

        if all_published or all_conflicts or used_receipt:
            try:
                await retry_rate_limited(lambda: pipeline.client.rm(checkpoint_uri))
            except OpenVikingError as exc:
                if exc.code != "NOT_FOUND":
                    logger.warning(
                        "Compile {} could not remove completed wave checkpoint {}: {}",
                        task_id,
                        checkpoint_uri,
                        exc,
                    )
            except Exception as exc:
                logger.warning(
                    "Compile {} could not remove completed wave checkpoint {}: {}",
                    task_id,
                    checkpoint_uri,
                    exc,
                )

        pipeline.failures[:] = list(dict.fromkeys(all_failures))
        pipeline.warnings[:] = list(dict.fromkeys(all_warnings))
        compiled = CompileResult(
            from_=request.from_,
            to=request.to,
            skill=request.skill,
            created=list(dict.fromkeys(all_created)),
            updated=list(dict.fromkeys(all_updated)),
            conflicts=all_conflicts,
            unchanged=list(dict.fromkeys(all_unchanged)),
            page_count=len(all_published),
            link_count=total_links,
            warnings=pipeline.warnings,
            completion_status="partial" if partial else None,
            recovery_proof=None,
        )

        def complete(task):
            if task.status not in TERMINAL_STATUSES and task.status != "cancelling":
                record_metrics(task)
                task.meta.setdefault("pipeline", {})["waves"] = {
                    "current": total_waves,
                    "total": total_waves,
                    "completed": waves_completed,
                }
                task.meta["drafts_preserved"] = True
                completed = bool(all_published or all_conflicts or used_receipt)
                task.status = "completed" if completed else "failed"
                task.stage = "completed" if completed else "writing"
                task.result = compiled
                task.error = (
                    CompileErrorInfo(
                        code="COMPILE_INCOMPLETE", message="No output was acknowledged."
                    )
                    if not completed
                    else None
                )

        await self._finish_task(task_id, complete, published_drafts=published_drafts)
        return bool(partial or last_pipeline.failures), True

    async def _run_pipeline(
        self, task_id, pipeline, source_files=None, source_notices=None
    ) -> tuple[bool, bool]:
        """Publish the result and return (retain workspace, recovery drafts preserved)."""
        client, request, usage = pipeline.client, pipeline.request, pipeline.usage

        def record_metrics(task):
            """Expose token totals and existing error summaries, preserving wave progress."""
            if usage:
                task.meta["token_usage"] = {
                    "input_tokens": usage.get("prompt_tokens", 0),
                    "output_tokens": usage.get("completion_tokens", 0),
                    "cache_read_input_tokens": usage.get("cache_read_input_tokens", 0),
                    "cache_creation_input_tokens": usage.get("cache_creation_input_tokens", 0),
                }
            pl = task.meta.setdefault("pipeline", {})
            if not isinstance(pl, dict):
                pl = {}
                task.meta["pipeline"] = pl
            pl["tokens"] = {
                "input": usage.get("prompt_tokens", 0),
                "output": usage.get("completion_tokens", 0),
                "cached": usage.get("cache_read_input_tokens", 0),
            }
            pl["errors"] = list(
                dict.fromkeys(e[:300] for e in pipeline.failures + pipeline.warnings)
            )

        await self._set_state(task_id, status="running", stage="pipeline")

        notices = list(source_notices or [])
        listed_sizes: dict[str, int] = {}
        listed_identities: dict[str, dict[str, Any]] = {}

        async def source_inventory():
            """Select inputs and deletion notices once for preparation and coverage checks."""
            nonlocal source_files, notices
            if source_files is None:
                source_files, notices = await self._list_pipeline_source_files(
                    client,
                    request,
                    sizes_out=listed_sizes,
                    identities_out=listed_identities,
                )
            return source_files, notices

        source_limits = self.limits
        recovery = (request.changes or {}).get("recovery_sources")
        source_hashes: dict[str, str] = {}
        unsupported: set[str] = set()

        def make_source_shards(wave_pipeline, wave_ordered, wave_deleted, *, prefetched=None):
            packer = SourceShards(source_limits)

            async def _gen():
                """Seed bounded shards, then plan pages from the successfully read inputs."""
                readable = []
                heads: dict[str, str] = {}
                sizes: dict[str, int] = {}
                for start in range(0, len(wave_ordered), 8):
                    uris = wave_ordered[start : start + 8]
                    if prefetched is not None:
                        missing_uris = [u for u in uris if u not in prefetched]
                        fetched = (
                            dict(
                                zip(
                                    missing_uris,
                                    await asyncio.gather(
                                        *(read_source(client, uri) for uri in missing_uris),
                                        return_exceptions=True,
                                    ),
                                    strict=True,
                                )
                            )
                            if missing_uris
                            else {}
                        )
                        contents = [
                            prefetched.pop(uri) if uri in prefetched else fetched[uri]
                            for uri in uris
                        ]
                    else:
                        contents = await asyncio.gather(
                            *(read_source(client, uri) for uri in uris),
                            return_exceptions=True,
                        )
                    for uri, content in zip(uris, contents, strict=True):
                        if isinstance(content, UnsupportedSource):
                            unsupported.add(uri)
                        elif isinstance(content, Exception):
                            wave_pipeline.failures.append(
                                f"Source read failed: {uri}: {str(content)[:400]}"
                            )
                        elif isinstance(content, BaseException):
                            raise content
                        else:
                            readable.append(uri)
                            if isinstance(content, str):
                                heads[uri] = content[:2000]
                                sizes[uri] = len(content)
                            elif content.representation == IMAGE_ABSTRACT_REPRESENTATION:
                                heads[uri] = content.content[:2000]
                                sizes[uri] = len(content.content)
                            if recovery and isinstance(content, str):
                                source_hashes[uri] = content_hash(content)
                            for shard in packer.add(uri, content):
                                yield shard
                if unsupported:
                    warning = (
                        f"Skipped {len(unsupported)} unsupported sources "
                        "(binary/media or missing image abstract): "
                        + ", ".join(sorted(unsupported)[:3])
                    )
                    if len(unsupported) == len(wave_ordered) and not wave_deleted:
                        raise CompileFailure("SOURCE_READ_FAILED", warning, stage="pipeline")
                    if warning not in wave_pipeline.warnings:
                        wave_pipeline.warnings.append(warning)
                for shard in packer.flush():
                    yield shard
                await wave_pipeline.plan_sources(
                    readable,
                    deleted=[notice["uri"] for notice in wave_deleted],
                    heads=heads,
                    sizes=sizes,
                )
            return _gen()

        async def plan_waves(ordered: list[str]) -> list[list[str]]:
            """Partition source files into bounded sequential waves by whole-document byte budget."""
            if (
                classify_uri(request.to).context_type != "resource"
                or len(ordered) <= 1
                or self.limits.wave_max_chars <= 0
            ):
                return [ordered]
            sizes = {uri: listed_sizes[uri] for uri in ordered if uri in listed_sizes}
            missing = [uri for uri in ordered if uri not in sizes]
            if missing:
                gate = asyncio.Semaphore(min(8, max(1, self.limits.io_concurrency)))

                async def stat_size(uri: str) -> tuple[str, int, dict[str, Any]]:
                    try:
                        async with gate:
                            info = await retry_rate_limited(lambda u=uri: client.stat(u))
                            if isinstance(info, Mapping):
                                return uri, int(info.get("size") or 0), _source_identity(info)
                            return uri, 0, {}
                    except Exception:
                        return uri, 0, {}

                triples = await asyncio.gather(*(stat_size(uri) for uri in missing))
                for uri, sz, ident in triples:
                    sizes[uri] = sz
                    if ident:
                        listed_identities[uri] = ident
            if sum(sizes.values()) <= self.limits.wave_max_chars:
                return [ordered]
            return partition_waves(ordered, sizes, request.from_, self.limits.wave_max_chars)

        try:
            source_files, deleted_notices = await source_inventory()
            waves = await plan_waves(source_files)
            if len(waves) > 1:
                return await self._run_multi_wave_pipeline(
                    task_id=task_id,
                    pipeline=pipeline,
                    ordered_files=source_files,
                    raw_waves_estimate=len(waves),
                    deleted_notices=deleted_notices,
                    make_source_shards=make_source_shards,
                    record_metrics=record_metrics,
                    unsupported=unsupported,
                    source_identities=listed_identities,
                )
            rendered = await pipeline.run(
                make_source_shards(pipeline, source_files, deleted_notices),
                notices=deleted_notices,
            )
            expected = (
                set(source_files) | {notice["uri"] for notice in deleted_notices}
            ) - unsupported
            # Cancellation must stop recovery before any write, including a queued cancel.
            current = await self.store.get(task_id)
            if current.status in TERMINAL_STATUSES or current.status == "cancelling":
                raise asyncio.CancelledError()
            await self._set_state(task_id, status="committing", stage="writing")
            skill_target = classify_uri(request.to).context_type == "skill"
            result = {"created": [], "updated": [], "unchanged": []}
            if skill_target and not pipeline.noop:
                result = await self._write_skill_bundle(
                    client=client, target_uri=request.to, rendered=rendered
                )
            elif rendered.operations:
                result = await publish(pipeline, rendered)
            conflicts = result.get("conflicts", [])
            for conflict in conflicts:
                pipeline.warnings.append(
                    f"Unresolved target conflict: {conflict['uri']}: {conflict['message']}"
                )
            published = (
                {*rendered.created, *rendered.updated, *rendered.unchanged}
                if skill_target
                else {
                    *result.get("created", []),
                    *result.get("updated", []),
                    *result.get("unchanged", []),
                    *rendered.unchanged,
                }
            )
            if skill_target and conflicts:
                published.clear()
            partial = bool(pipeline.failures or conflicts) or not pipeline.fully_published(
                expected, published, rendered.deleted_on_resume
            )
            # Preserve drafts before exposing a resumable terminal; copy failure stays partial.
            drafts_preserved = True
            try:
                await asyncio.wait_for(
                    self._preserve_workspace_drafts(
                        sandbox=pipeline.files.sandbox,
                        workspace=pipeline.loop.workspace,
                    ),
                    timeout=self.limits.preserve_grace_seconds,
                )
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                drafts_preserved = False
                logger.warning("Compile {} could not preserve recovery drafts: {}", task_id, exc)
                pipeline.warnings.append(
                    "Compile outputs were published, but recovery drafts could not be "
                    "preserved; later runs will regenerate missing drafts."
                )
            partial = partial or not drafts_preserved
            recovery_proof = None
            if (
                recovery
                and not partial
                and not pipeline.warnings
                and not rendered.operations
                and not rendered.used_publication_receipt
                and pipeline.evidence.keys() <= pipeline.recovery_evidence
            ):
                recovery_proof = await verify_recovery_sources(
                    client, request.changes, source_hashes
                )
            compiled = CompileResult(
                from_=request.from_,
                to=request.to,
                skill=request.skill,
                created=result.get("created", rendered.created),
                updated=result.get("updated", rendered.updated),
                conflicts=conflicts,
                unchanged=list(
                    dict.fromkeys(
                        [
                            *([] if skill_target else rendered.unchanged),
                            *result.get("unchanged", []),
                        ]
                    )
                ),
                page_count=len(published),
                link_count=rendered.link_count,
                warnings=pipeline.warnings,
                completion_status="partial" if partial else None,
                recovery_proof=recovery_proof,
            )

            def complete(task):
                if task.status not in TERMINAL_STATUSES and task.status != "cancelling":
                    record_metrics(task)
                    task.meta["drafts_preserved"] = drafts_preserved
                    completed = bool(
                        published or pipeline.noop or conflicts or rendered.used_publication_receipt
                    )
                    task.status = "completed" if completed else "failed"
                    task.stage = "completed" if completed else "writing"
                    task.result = compiled
                    task.error = (
                        CompileErrorInfo(
                            code="COMPILE_INCOMPLETE", message="No output was acknowledged."
                        )
                        if not completed
                        else None
                    )

            published_drafts = {}
            for document in pipeline.artifacts:
                uri = safe_join_viking_uri(request.to, document.path)
                if uri in published:
                    published_drafts[uri] = document.workspace_path
            await self._finish_task(task_id, complete, published_drafts=published_drafts)
            # Retain source snapshots and drafts for audit and same-workspace replay.
            return True, drafts_preserved
        except OpenVikingError as exc:
            code = "WRITE_CONFLICT" if exc.code in {"CONFLICT", "ALREADY_EXISTS"} else exc.code
            stage = (
                "refreshing" if exc.code in {"REFRESH_FAILED", "DEADLINE_EXCEEDED"} else "writing"
            )
            raise CompileFailure(code, str(exc), stage=stage) from exc
        finally:
            await self.store.update(task_id, record_metrics)

    @staticmethod
    def _log_compile_usage(
        task_id: str,
        *,
        elapsed_seconds: float,
        usage: Mapping[str, Any],
    ) -> None:
        input_tokens = int(usage.get("prompt_tokens", 0) or 0)
        cached_input_tokens = int(usage.get("cache_read_input_tokens", 0) or 0)
        output_tokens = int(usage.get("completion_tokens", 0) or 0)
        logger.info(
            "Compile {} finished in {:.1f}s — input_tokens={} "
            "cached_input_tokens={} output_tokens={}",
            task_id,
            elapsed_seconds,
            input_tokens,
            cached_input_tokens,
            output_tokens,
        )

    async def _cleanup_execution_resources(
        self,
        *,
        sandbox_manager: SandboxManager,
        session_key: SessionKey,
        client: VikingClient | None,
        workspace_parent: Path,
        preserve_workspace: bool = False,
        drafts_preserved: bool = False,
    ) -> None:
        async def cleanup() -> None:
            try:
                if isinstance(sandbox_manager, CompileSandboxManager):
                    await sandbox_manager.clear_credentials()
                if preserve_workspace and not drafts_preserved:
                    # Failure and cancellation paths still get a best-effort copy.
                    sandbox = await sandbox_manager.get_sandbox(session_key)
                    await self._preserve_workspace_drafts(
                        sandbox=sandbox,
                        workspace=sandbox_manager.get_workspace_path(session_key),
                    )
                # Destructive sandbox cleanup requires a complete recovery copy.
                await sandbox_manager.cleanup_session(session_key)
            finally:
                try:
                    if client is not None:
                        await client.close()
                finally:
                    if not preserve_workspace:
                        await asyncio.to_thread(
                            shutil.rmtree,
                            workspace_parent,
                            ignore_errors=True,
                        )

        try:
            await _await_with_hard_timeout(
                cleanup(),
                timeout=self.limits.cleanup_grace_seconds,
                label="cleanup",
            )
        except asyncio.TimeoutError:
            logger.warning(
                "Compile cleanup exceeded its {}-second grace limit",
                self.limits.cleanup_grace_seconds,
            )
        except Exception:
            logger.exception(
                "Compile cleanup failed; incomplete recovery copies retain their sandbox"
            )

    async def _preserve_workspace_drafts(
        self,
        *,
        sandbox: WorkspaceSandbox,
        workspace: Path,
    ) -> None:
        """Copy recovery artifacts locally before exposing a resumable terminal state."""
        for entry in await sandbox.list_files(max_entries=None):
            if not entry.path.startswith(f"{COMPILE_STAGING_ROOT}/"):
                continue
            path = workspace / sanitize_relative_viking_path(entry.path)
            if sandbox.local_file_path(entry.path) == path:
                continue
            payload = await sandbox.read_file_bytes(entry.path)
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(payload)

    async def _materialize_skill_package(
        self,
        *,
        client: VikingClient,
        skill_result: Mapping[str, Any],
        skill_dir: Path,
        stage: str = "loading_skill",
    ) -> None:
        """Copy a Skill package and reject attachment paths outside skill_dir."""
        skill_dir.mkdir(parents=True, exist_ok=True)
        content = str(skill_result.get("content") or "")
        (skill_dir / "SKILL.md").write_bytes(content.encode("utf-8"))

        files = skill_result.get("files") or []
        for item in files:
            if not isinstance(item, Mapping) or item.get("is_dir"):
                continue
            relative = str(item.get("path") or "")
            if relative == "SKILL.md" or Path(relative).name in _SKILL_EXCLUDED_FILES:
                continue
            try:
                relative = sanitize_relative_viking_path(relative)
                local = (skill_dir / relative).resolve()
                if skill_dir.resolve() not in local.parents:
                    raise ValueError("path escapes Skill root")
            except ValueError as exc:
                raise CompileFailure("SKILL_INVALID", str(exc), stage=stage) from exc
            data = await client.download_bytes(str(item.get("uri") or ""))
            local.parent.mkdir(parents=True, exist_ok=True)
            local.write_bytes(data)

    async def _write_skill_bundle(
        self,
        *,
        client: VikingClient,
        target_uri: str,
        rendered: RenderedBundle,
    ) -> dict[str, Any]:
        """Publish one validated package, or return the conflicting URIs and skip the package.

        The returned URIs identify Skill roots, as required by Compile's Skill result.
        """
        conflicts = [
            {"uri": uri, "code": "CONFLICT", "message": "Skill file changed before publication"}
            for uri in sorted(rendered.conflicting_uris)
        ]
        result = {"created": [], "updated": [], "unchanged": [], "conflicts": conflicts}
        if conflicts:
            return result
        uris = [*(op["uri"] for op in rendered.operations), *rendered.unchanged]
        if not uris:
            return result
        paths = [relative_uri_path(target_uri, uri) for uri in uris]
        if any(not path or "/" not in path for path in paths):
            raise CompileFailure(
                "AGENT_OUTPUT_INVALID", "Skill files require <skill-name>/ paths", stage="rendering"
            )
        names = {sanitize_relative_viking_path(path).split("/")[0] for path in paths}
        if len(names) != 1:
            raise CompileFailure(
                "AGENT_OUTPUT_INVALID", "Compile requires one Skill package", stage="rendering"
            )
        skill_name = names.pop()
        root_uri = f"{target_uri.rstrip('/')}/{skill_name}"
        if not rendered.operations:
            result["unchanged"].append(root_uri)
            return result
        with TemporaryDirectory(prefix="openviking-compile-skill-") as temp_dir:
            temp_root = Path(temp_dir).resolve()
            skill_dir = temp_root / skill_name
            try:
                stat = await client.stat(root_uri)
                if not stat.get("isDir"):
                    conflicts.append(
                        {
                            "uri": root_uri,
                            "code": "CONFLICT",
                            "message": "Skill target is not a directory",
                        }
                    )
                    return result
                exists = True
            except OpenVikingError as exc:
                if exc.code != "NOT_FOUND":
                    raise
                exists = False
            if exists:
                await self._materialize_skill_package(
                    client=client,
                    skill_result=await client.get_skill(skill_name, target_uri=target_uri),
                    skill_dir=skill_dir,
                    stage="writing",
                )
            for operation in rendered.operations:
                relative = sanitize_relative_viking_path(
                    relative_uri_path(target_uri, operation["uri"])
                )
                local = temp_root / relative
                if operation["mode"] == "create" and local.exists():
                    conflicts.append(
                        {
                            "uri": operation["uri"],
                            "code": "CONFLICT",
                            "message": "Skill file already exists",
                        }
                    )
                    continue
                local.parent.mkdir(parents=True, exist_ok=True)
                local.write_bytes(file_ops.file_bytes(operation))
            if conflicts:
                return result
            skill_md = skill_dir / "SKILL.md"
            validation = validate_skill_format(
                skill_md.read_text(encoding="utf-8") if skill_md.is_file() else "",
                strict=True,
                skill_dir_name=skill_name,
                source_path=str(skill_md),
            )
            if not validation["valid"]:
                raise CompileFailure(
                    "AGENT_OUTPUT_INVALID",
                    "; ".join(issue["message"] for issue in validation["errors"]),
                    stage="rendering",
                )
            if exists:
                published = await client.update_skill(
                    skill_name,
                    str(skill_dir),
                    target_uri=target_uri,
                    wait=True,
                )
            else:
                published = await client.add_skill(str(skill_dir), target_uri=target_uri, wait=True)
            result["updated" if exists else "created"].append(
                str(published.get("root_uri") or published.get("uri") or root_uri)
            )
            return result

    async def _list_pipeline_source_files(
        self,
        client: VikingClient,
        request: SanitizedCompileRequest,
        *,
        sizes_out: dict[str, int] | None = None,
        identities_out: dict[str, dict[str, Any]] | None = None,
    ) -> tuple[list[str], list[dict[str, str]]]:
        """Select unique full-scan and added/modified inputs and deleted-source notices."""
        changes = request.changes
        if not (has_directory_plan(changes) and changes.get("head")):
            execution = (changes or {}).get("execution") or {}
            allow_empty = execution.get("mode", "full") == "full" and not (changes or {}).get(
                "head"
            )
            files = await self._list_source_files(
                client,
                request.from_,
                allow_empty=allow_empty,
                sizes_out=sizes_out,
                identities_out=identities_out,
            )
            return files, []
        files = set(
            await self._list_source_files(
                client,
                changes["full_dirs"],
                allow_empty=True,
                sizes_out=sizes_out,
                identities_out=identities_out,
            )
        )
        notices: dict[str, dict[str, str]] = {}
        roots = changes["diff_dirs"]
        if roots:
            offset = 0
            while True:
                page = await client.diff_paths(
                    roots, base=changes["base"], head=changes["head"], offset=offset
                )
                for change in page["changes"]:
                    uri = str(change.get("uri") or "").rstrip("/")
                    if not uri or not any(
                        uri == root or relative_uri_path(root, uri) for root in roots
                    ):
                        raise ValueError(f"Source inventory returned an out-of-scope URI: {uri}")
                    if change["change_type"] in {"added", "modified"}:
                        files.add(uri)
                    elif change["change_type"] == "deleted":
                        notices[uri] = {"uri": uri, "change_type": "deleted"}
                if not page["has_more"]:
                    break
                next_offset = page["next_offset"]
                if not isinstance(next_offset, int) or next_offset <= offset:
                    raise ValueError("Source inventory pagination did not advance")
                offset = next_offset
        return sorted(files), [notices[uri] for uri in sorted(notices)]

    async def _list_source_files(
        self,
        client: VikingClient,
        roots: list[str],
        *,
        allow_empty: bool = False,
        sizes_out: dict[str, int] | None = None,
        identities_out: dict[str, dict[str, Any]] | None = None,
    ) -> list[str]:
        """List unique sources within the requested roots; full reprocessing permits empty roots."""

        async def inventory(root: str) -> list[dict[str, Any]]:
            entry = await retry_rate_limited(lambda: client.stat(root))
            if not entry.get("isDir", entry.get("is_dir", False)):
                return [{**entry, "uri": root}]
            entries = []
            pending, seen = [root], {root}
            while pending:
                directory = pending.pop()
                offset = 0
                while True:
                    page = await retry_rate_limited(
                        lambda d=directory, o=offset: client.list_resources(
                            d, node_limit=500, offset=o
                        )
                    )
                    for item in page:
                        uri = str(item.get("uri") or "").rstrip("/")
                        if not uri or (uri != root and not relative_uri_path(root, uri)):
                            raise ValueError(
                                f"Source inventory returned an out-of-scope URI: {uri}"
                            )
                        entries.append(item)
                        if item.get("isDir", item.get("is_dir", False)) and uri not in seen:
                            pending.append(uri)
                            seen.add(uri)
                    offset += len(page)
                    if len(page) < 500:
                        break
            return entries

        files: set[str] = set()
        for root in dict.fromkeys(roots):
            entries = await inventory(root)
            for entry in entries:
                uri = str(entry.get("uri") or "").rstrip("/")
                if not uri or (uri != root and not relative_uri_path(root, uri)):
                    raise ValueError(f"Source inventory returned an out-of-scope URI: {uri}")
                if entry.get("isDir", entry.get("is_dir", False)):
                    continue
                files.add(uri)
                if sizes_out is not None and entry.get("size") is not None:
                    try:
                        sizes_out[uri] = int(entry["size"])
                    except (TypeError, ValueError):
                        pass
                if identities_out is not None:
                    ident = _source_identity(entry)
                    if ident:
                        identities_out[uri] = ident
        if not files and not allow_empty:
            raise ValueError("Compile sources contain no files")
        return sorted(files)

    async def _set_state(self, task_id: str, *, status: str, stage: str) -> None:
        def mutate(task: CompileTask) -> None:
            if task.status in TERMINAL_STATUSES or task.status == "cancelling":
                return
            task.status = status  # type: ignore[assignment]
            task.stage = stage

        await self.store.update(task_id, mutate)

    async def _fail(self, task_id: str, failure: CompileFailure) -> None:
        def mutate(task: CompileTask) -> None:
            if task.status in TERMINAL_STATUSES or task.status == "cancelling":
                return
            task.status = "failed"
            task.stage = failure.stage
            task.result = None
            task.error = CompileErrorInfo(code=failure.code, message=str(failure))

        await self._finish_task(task_id, mutate)

    @staticmethod
    def _unexpected_error_code(exc: Exception, *, stage: str) -> str:
        if isinstance(exc, OpenVikingError):
            if exc.code == "CONFLICT" and stage in {"writing", "refreshing"}:
                return "WRITE_CONFLICT"
            if stage in {"writing", "refreshing"}:
                return "WRITE_FAILED"
            return exc.code
        if stage in {"writing", "refreshing"}:
            return "WRITE_FAILED"
        if stage == "agent":
            return "MODEL_UNAVAILABLE"
        return "INTERNAL"


__all__ = ["BotCompileService"]
