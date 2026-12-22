"""The agent runner a compile pipeline hands each model-driven step to, and its in-process one."""

from __future__ import annotations

from dataclasses import dataclass, field

from vikingbot.agent.tools.filesystem import ReadFileTool
from vikingbot.agent.tools.registry import ToolRegistry
from vikingbot.compile import citations
from vikingbot.compile.models import TURN_CUT_BY_OUTPUT_LIMIT


@dataclass
class AgentJob:
    """One agent run for a compile worker, stated in terms any agent runtime can honour."""

    stage: str
    worker: str | None  # the worker the run is attributed to; a decision step has none
    attempt_id: str | None  # the attempt a worker run belongs to; a decision step has none
    messages: list[dict]  # the conversation so far, including earlier replies and corrections
    files: dict[str, str]  # read-only inputs the messages refer to, by the path the agent sees
    output: str | None  # directory the agent may write to; None when only a reply is expected
    max_iterations: int
    cite: dict[int, citations.Source] | None = None  # sources the output may cite as [[sN]] markers
    reads: tuple[str, ...] = ()  # URIs the agent may read on demand (the Skill and the target)


@dataclass
class AgentReply:
    """What a runner reports for one job."""

    text: str | None  # the final reply; None when the turn budget ran out
    usage: dict[str, int]
    iterations: int = 0
    tool_calls: int = 0
    target_revisions: dict[str, str] = field(default_factory=dict)


class EmbeddedAgentRunner:
    """Run each job in this process with the agent loop and the tools the job allows."""

    tracks_target_reads = True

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
        # pipeline_agent imports this module for AgentJob, so it is imported when a job runs.
        from vikingbot.compile.pipeline_agent import worker_tools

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
