"""Models and stable limits for VikingBot compile tasks."""

from __future__ import annotations

from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field, PrivateAttr

from vikingbot.channels.openapi_models import OpenVikingConnection
from vikingbot.compile import citations
from vikingbot.config.schema import SessionKey

DEFAULT_COMPILE_INSTRUCTION = (
    "Follow the loaded Skill's instructions to transform the provided source materials "
    "into the outputs required by the Skill."
)
# A requested worker turn budget never falls below this floor.
LOOP_TURN_FLOOR = 150
COMPILE_STAGING_ROOT = "__compile_staging__"
COMPILE_DRAFT_ROOT = f"{COMPILE_STAGING_ROOT}/drafts"
# A worker's optional JSON result, carried with its drafts and never published.
RESULT_JSON = "result.json"
# The agent loop raises this when one model response reaches the output limit.
TURN_CUT_BY_OUTPUT_LIMIT = "Model did not complete its turn (length)"
OKF_VERSION = "0.1"
TERMINAL_STATUSES = frozenset({"completed", "failed", "cancelled"})


class CompileLimits(BaseModel):
    """Bound task execution, source loading and Markdown routing concurrency."""

    model_config = ConfigDict(frozen=True)

    # Source text plus repeated context in one shard. A shard is one Map worker's assignment.
    shard_chars: int = Field(default=40_000, ge=1)
    # Maximum source characters processed in one incremental Wave; corpora above this budget
    # are automatically partitioned into sequential Waves merged into the target.
    wave_max_chars: int = Field(default=10_000_000, ge=1)
    # Documents one page-planning request assigns at once. An agent whose single reply
    # must stay short plans fewer documents per request.
    plan_batch_size: int = Field(default=250, ge=1, strict=True)
    # Maximum model turns, including tool calls and corrections, per worker.
    subagent_iterations: int = Field(default=70, ge=1)
    # Per-task Map workers, also used for Resource source subagents.
    source_concurrency: int = Field(default=6, ge=1)
    # Per-task workspace writes and OpenViking file reads, which use no model capacity.
    io_concurrency: int = Field(default=6, ge=1)
    # Per-task Shuffle routing workers and embedding batches.
    shuffle_concurrency: int = Field(default=6, ge=1)
    # Maximum primary Markdown drafts per routing request.
    shuffle_batch_size: int = Field(default=8, ge=1, strict=True)
    # Per-task Reduce workers, also used for consolidating same-path candidate files.
    merge_concurrency: int = Field(default=10, ge=1)
    # Maximum source shards placed in one planned Map volume.
    merge_batch_size: int = Field(default=4, ge=1, strict=True)
    # Estimated tokens of draft and historical Markdown assigned to one Reduce worker.
    merge_batch_tokens: int = Field(default=40_000, ge=1, strict=True)
    # Seconds one run of a Skill script may take.
    script_timeout: int = Field(default=120, ge=1)
    # Retries of a model request that fails with a transient error, such as a timeout.
    model_retries: int = Field(default=3, ge=0)
    salvage_grace_seconds: float = 120
    # Draft preservation happens before a resumable terminal state is exposed
    preserve_grace_seconds: float = 180
    cleanup_grace_seconds: float = 40
    terminal_task_retention_seconds: float = 24 * 60 * 60
    terminal_task_records: int = 1000


class CompileRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", populate_by_name=True)

    from_: list[str] = Field(alias="from", min_length=1)
    to: str = Field(min_length=1)
    instruction: str | None = None
    skill: str = Field(min_length=1)
    args: dict[str, Any] | None = None
    openviking_connection: OpenVikingConnection | None = None
    _principal_scope: str = PrivateAttr(default="local")


class SanitizedCompileRequest(BaseModel):
    """Stored normalized inputs ignore unknown fields; the service validates public arguments."""

    model_config = ConfigDict(extra="ignore", populate_by_name=True)

    from_: list[str] = Field(alias="from")
    to: str
    instruction: str
    skill: str
    # The OV service freezes the directory plan before submitting this execution.
    changes: dict[str, Any] | None = None
    # Requested minimum turn budget of each worker; None uses the service's default.
    loop_turn: int | None = Field(default=None, ge=LOOP_TURN_FLOOR)
    # First task ID of an existing compile conversation, or None to start one.
    conversation_id: str | None = None


def has_directory_plan(changes: dict[str, Any] | None) -> bool:
    """Identify directory-based task inputs; request normalization validates their contents."""
    return isinstance(changes, dict) and "diff_dirs" in changes and "full_dirs" in changes


class CompileErrorInfo(BaseModel):
    model_config = ConfigDict(extra="forbid")

    code: str
    message: str


class CompileResult(BaseModel):
    """Stored task outcomes expose only fields in the published result schema."""

    model_config = ConfigDict(extra="ignore", populate_by_name=True)

    from_: list[str] = Field(alias="from")
    to: str
    skill: str
    okf_version: str = OKF_VERSION
    created: list[str] = Field(default_factory=list)
    updated: list[str] = Field(default_factory=list)
    unchanged: list[str] = Field(default_factory=list)
    # Skipped target-state conflicts, each containing uri, code and message; never published.
    conflicts: list[dict[str, str]] = Field(default_factory=list)
    page_count: int = 0
    link_count: int = 0
    warnings: list[str] = Field(default_factory=list)
    completion_status: Literal["partial"] | None = None
    recovery_proof: str | None = None


class CompileTask(BaseModel):
    model_config = ConfigDict(extra="forbid")

    task_id: str
    principal_scope: str
    sanitized_request: SanitizedCompileRequest
    status: Literal[
        "accepted",
        "running",
        "committing",
        "cancelling",
        "completed",
        "failed",
        "cancelled",
    ]
    stage: str
    created_at: str
    updated_at: str
    meta: dict[str, Any] = Field(default_factory=dict)
    result: CompileResult | None = None
    error: CompileErrorInfo | None = None

    @property
    def conversation_key(self) -> SessionKey:
        """Locate compile chat history within the authenticated caller's namespace."""
        return SessionKey(
            type="compile",
            channel_id=self.principal_scope,
            chat_id=self.sanitized_request.conversation_id or self.task_id,
        )

    def public_dict(self, *, include_recovery_proof: bool = False) -> dict[str, Any]:
        data = self.model_dump(exclude={"principal_scope", "sanitized_request"}, exclude_none=True)
        if self.result is not None:
            data["result"] = self.result.model_dump(
                by_alias=True,
                exclude_none=True,
                exclude=None if include_recovery_proof else {"recovery_proof"},
            )
        return data


class CompileAccepted(BaseModel):
    model_config = ConfigDict(extra="forbid")

    session_id: str
    task_id: str
    status: Literal["accepted"] = "accepted"
    to: str


class CompileSessionRequest(BaseModel):
    """Status, cancellation, or archive request scoped by authenticated caller and session ID."""

    model_config = ConfigDict(extra="forbid")

    session_id: str = Field(min_length=1)
    # Original task args forwarded by OpenViking; optional and unused for session lookup.
    args: dict[str, Any] | None = None


class CompileFailure(RuntimeError):
    def __init__(self, code: str, message: str, *, stage: str):
        super().__init__(message)
        self.code = code
        self.stage = stage


def utc_now() -> str:
    return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")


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
    # Text of the files a reply-only run returned, by path; the answer may be in one of them.
    files: dict[str, str] = field(default_factory=dict)


__all__ = [
    "CompileAccepted",
    "CompileErrorInfo",
    "CompileFailure",
    "CompileLimits",
    "CompileRequest",
    "AgentJob",
    "AgentReply",
    "CompileResult",
    "CompileSessionRequest",
    "CompileTask",
    "DEFAULT_COMPILE_INSTRUCTION",
    "LOOP_TURN_FLOOR",
    "OKF_VERSION",
    "RESULT_JSON",
    "TURN_CUT_BY_OUTPUT_LIMIT",
    "SanitizedCompileRequest",
    "TERMINAL_STATUSES",
    "utc_now",
]
