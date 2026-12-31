"""The agent runners a compile pipeline hands each model-driven step to."""

from __future__ import annotations

import asyncio
import time
from collections import Counter

import httpx

from vikingbot.agent.tools.filesystem import ReadFileTool
from vikingbot.agent.tools.registry import ToolRegistry
from vikingbot.compile.models import TURN_CUT_BY_OUTPUT_LIMIT, AgentReply
from vikingbot.compile.pipeline_agent import InvalidDraft, StoredPageTool, worker_tools
from vikingbot.compile.renderer import validate_relative_file_path

REQUEST_TIMEOUT_SECONDS = 60.0
# A runtime may answer a decision job inside the create request by calling the model itself.
INLINE_REPLY_TIMEOUT_SECONDS = 660.0
CANCEL_TIMEOUT_SECONDS = 10.0
# A remote run that never ends must not hold its worker slot for the rest of the compile.
RUN_TIMEOUT_SECONDS = 1800.0
_RUN_STATES = ("running", "completed", "failed", "cancelled")


class AgentRunnerError(RuntimeError):
    """An agent runtime refused a job, failed it, or answered in a shape the pipeline cannot read."""

    def __init__(self, code: str, message: str = ""):
        super().__init__(f"{code}: {message}" if message else code)
        self.code = code


class EmbeddedAgentRunner:
    """Run each job in this process with the agent loop and the tools the job allows."""

    tracks_target_reads = True
    # The task text names the loop's file tools, which only this runner provides.
    file_tools = True

    def __init__(self, pipeline):
        self.pipeline = pipeline

    async def tools(self, job):
        """Return the tools the job allows and the target reader that records target revisions."""
        pipeline = self.pipeline
        if job.output is None:
            registry = ToolRegistry(config=pipeline.loop.config)
            if job.files:
                registry.register(ReadFileTool(allowed_paths=frozenset(job.files)))
            return registry, None
        return await worker_tools(pipeline, job)

    async def run(self, job, *, on_plain_text=None) -> AgentReply:
        """Run the job's conversation and report its reply, usage and the target revisions it read."""
        pipeline = self.pipeline
        registry, target_reader = await self.tools(job)
        metadata = {
            key: value
            for key, value in (
                ("stage", job.stage),
                ("worker", job.worker),
                ("attempt_id", job.attempt_id),
            )
            if value is not None
        }
        usage: dict[str, int] = {}
        with pipeline.loop.capture_system_prompts(pipeline.session_key, **metadata):
            for attempt in range(2):
                try:
                    final, _, calls, _, iterations = await pipeline.loop._run_agent_loop(
                        messages=job.messages,
                        session_key=pipeline.session_key,
                        tool_registry=registry,
                        openviking_connection=pipeline.connection,
                        publish_events=False,
                        inject_write_experience=False,
                        require_natural_completion=True,
                        max_iterations=job.max_iterations,
                        agent_id=job.worker or job.stage,
                        channel_metadata=metadata,
                        on_plain_text=on_plain_text,
                        token_usage=usage,
                        model_retries=pipeline.limits.model_retries,
                    )
                    break
                except ValueError as exc:
                    if str(exc) != TURN_CUT_BY_OUTPUT_LIMIT or attempt:
                        raise
                    # A cut reply is not kept, so the worker resumes after its last tool result
                    # and repeats the step that was cut with a smaller reply.
                    from vikingbot.compile.pipeline_agent import LONG_WRITE_GUIDANCE

                    notice = (
                        "Your previous response was cut off by the output limit. "
                        + LONG_WRITE_GUIDANCE
                        if registry.get("write_file") is not None
                        else "Your previous response was cut off by the output limit. Return a "
                        "shorter valid JSON object."
                    )
                    last_content = job.messages[-1].get("content")
                    if isinstance(last_content, list):
                        last_content.append({"type": "text", "text": notice})
                    elif isinstance(last_content, str):
                        job.messages[-1]["content"] = last_content + " " + notice
                    else:
                        job.messages.append({"role": "user", "content": notice})
        return AgentReply(
            text=final,
            usage=usage,
            iterations=iterations,
            tool_calls=len(calls),
            target_revisions=target_reader.target_revisions if target_reader else {},
        )


class HttpAgentRunner:
    """Send each job to an agent runtime that implements the compile agent-run protocol."""

    tracks_target_reads = False
    # A remote agent brings its own tools, so the task text stays tool-neutral.
    file_tools = False

    def __init__(
        self,
        pipeline,
        base_url,
        *,
        transport=None,
        poll_seconds=2.0,
        timeout_seconds=RUN_TIMEOUT_SECONDS,
    ):
        self.pipeline = pipeline
        self.base_url = base_url.rstrip("/")
        self.poll_seconds = poll_seconds
        self.timeout_seconds = timeout_seconds
        self._transport = transport
        self._sent: Counter[tuple] = Counter()

    async def run(self, job, *, on_plain_text=None) -> AgentReply:
        """Create the run, wait for it to end, and keep the files it wrote under the job's output."""
        sandbox = self.pipeline.files.sandbox
        written = {}
        if job.output is not None:
            for entry in await sandbox.list_files(job.output, max_entries=None):
                relative = entry.path[len(job.output) + 1 :]
                written[relative] = (await sandbox.read_file_bytes(entry.path)).decode("utf-8")
        key = (job.stage, job.worker, job.attempt_id)
        self._sent[key] += 1
        async with httpx.AsyncClient(transport=self._transport) as client:
            created = await self._post(
                "/agent/v1/runs",
                self._request(job, written),
                key=key,
                client=client,
                timeout=(
                    INLINE_REPLY_TIMEOUT_SECONDS
                    if job.output is None and not job.reads
                    else REQUEST_TIMEOUT_SECONDS
                ),
            )
            if "status" in created and created.get("status") != "running":
                status = created
            else:
                run_id = created.get("run_id")
                if not isinstance(run_id, str) or not run_id:
                    raise AgentRunnerError("invalid_response", "The created run has no run_id")
                deadline = time.monotonic() + self.timeout_seconds
                try:
                    status = await self._post(
                        "/agent/v1/runs/status", {"run_id": run_id}, client=client
                    )
                    while status.get("status") == "running":
                        if time.monotonic() >= deadline:
                            await self._cancel(run_id, client=client)
                            raise AgentRunnerError(
                                "timeout", "The agent runtime did not finish the run in time"
                            )
                        await asyncio.sleep(self.poll_seconds)
                        status = await self._post(
                            "/agent/v1/runs/status", {"run_id": run_id}, client=client
                        )
                except asyncio.CancelledError:
                    await self._cancel(run_id, client=client)
                    raise
        state, text, files, usage, error = self._checked(status)
        if state != "completed":
            raise AgentRunnerError(error.get("code") or state, error.get("message", ""))
        if job.output is None:
            # An agent may deliver a text-only answer as a file instead of its reply.
            return AgentReply(text=text, usage=usage, files=files)
        tool = StoredPageTool(
            None,
            sandbox,
            self.pipeline.target,
            sources=job.cite,
            warnings=self.pipeline.warnings,
        )
        for relative, content in files.items():
            try:
                path = f"{job.output}/{validate_relative_file_path(relative)}"
                stored = tool.stored(path, content.encode("utf-8"))
            except ValueError as exc:
                # A returned file the pipeline would refuse gets the same fresh-draft retry as a
                # badly written one, with the reason attached.
                raise InvalidDraft(f"{relative}: {exc}") from exc
            await sandbox.write_file_bytes(path, stored)
        return AgentReply(text=text, usage=usage)

    def _request(self, job, written):
        """State the job as the protocol's create body."""
        return {
            "task_id": self.pipeline.session_key.chat_id,
            "stage": job.stage,
            "worker": job.worker,
            "attempt_id": job.attempt_id,
            "messages": job.messages,
            "files": job.files,
            "written": written,
            "output": job.output,
            "max_iterations": job.max_iterations,
            "reads": list(job.reads),
            "cite": {str(n): {"uri": s.uri, "label": s.title} for n, s in (job.cite or {}).items()},
        }

    def _headers(self):
        """Forward the task's OpenViking identity the way the kernel forwards it to a Runtime."""
        connection = self.pipeline.connection or {}
        headers = {}
        for name, header in (
            ("api_key", "X-API-Key"),
            ("account_id", "X-OpenViking-Account"),
            ("user_id", "X-OpenViking-User"),
            ("actor_peer_id", "X-OpenViking-Actor-Peer"),
            ("request_id", "X-Tt-Logid"),
        ):
            if connection.get(name):
                headers[header] = str(connection[name])
        return headers

    async def _post(self, path, body, *, key=None, client=None, timeout=REQUEST_TIMEOUT_SECONDS):
        """Post to the runtime, retrying a transport failure or a busy answer like a model request."""
        headers = self._headers()
        if key is not None:
            headers["Idempotency-Key"] = ":".join(
                part or "-"
                for part in (self.pipeline.session_key.chat_id, *key, str(self._sent[key]))
            )
        retries = self.pipeline.limits.model_retries
        owns_client = client is None
        active_client = client or httpx.AsyncClient(transport=self._transport)
        try:
            for attempt in range(retries + 1):
                failure = None
                try:
                    response = await active_client.post(
                        self.base_url + path,
                        json=body,
                        headers=headers,
                        timeout=timeout,
                    )
                    if response.status_code in {408, 424, 429} or response.status_code >= 500:
                        failure = f"HTTP {response.status_code}: {response.text[:200]}"
                except httpx.TransportError as exc:
                    failure = str(exc)
                if failure is None:
                    break
                if attempt == retries:
                    raise AgentRunnerError("unavailable", failure)
                await asyncio.sleep(min(0.5 * 2**attempt, 8.0))
        finally:
            if owns_client:
                await active_client.aclose()
        if response.status_code >= 400:
            raise AgentRunnerError(
                "rejected", f"HTTP {response.status_code}: {response.text[:200]}"
            )
        try:
            return response.json()
        except ValueError:
            raise AgentRunnerError("invalid_response", "The agent runtime did not return JSON")

    async def _cancel(self, run_id, *, client=None):
        """Ask the runtime to stop a run this task no longer waits for."""
        owns_client = client is None
        active_client = client or httpx.AsyncClient(transport=self._transport)
        try:
            await active_client.post(
                self.base_url + "/agent/v1/runs/cancel",
                json={"run_id": run_id},
                headers=self._headers(),
                timeout=CANCEL_TIMEOUT_SECONDS,
            )
        except httpx.HTTPError:
            pass
        finally:
            if owns_client:
                await active_client.aclose()

    @staticmethod
    def _checked(status):
        """Return the fields of a status body, refusing one that does not follow the protocol."""
        state = status.get("status")
        files = status.get("files", {})
        usage = status.get("usage", {})
        text = status.get("text")
        error = status.get("error") or {}
        shaped = (
            state in _RUN_STATES
            and isinstance(files, dict)
            and all(isinstance(k, str) and isinstance(v, str) for k, v in files.items())
            and isinstance(usage, dict)
            and all(isinstance(v, int) for v in usage.values())
            and (text is None or isinstance(text, str))
            and isinstance(error, dict)
            and all(isinstance(v, str) for v in error.values())
        )
        if not shaped:
            raise AgentRunnerError(
                "invalid_response", "The status body does not follow the protocol"
            )
        return state, text, files, usage, error
