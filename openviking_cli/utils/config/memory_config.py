# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
from typing import Any, Dict, Literal

from pydantic import BaseModel, Field, field_validator, model_validator

from openviking_cli.utils.logger import get_logger

logger = get_logger(__name__)


class SessionAutoCommitConfig(BaseModel):
    """Server-wide controls for automatic session commits."""

    enabled: bool = Field(
        default=False,
        description=(
            "Master switch for automatic session commits. When enabled, newly "
            "created sessions without an explicit auto_commit_policy get a "
            "default policy, and the idle-timeout background scheduler is "
            "started. When disabled, neither happens."
        ),
    )
    check_interval_seconds: float = Field(default=600.0, gt=0)
    scan_rate_limit_files_per_second: float = Field(
        default=2.0,
        gt=0,
        description=(
            "Maximum number of session .meta.json files read per second during the "
            "idle auto-commit scan. Used to bound background IO pressure when the "
            "sessions directory is very large."
        ),
    )


class ActionFeedbackConfig(BaseModel):
    """Compact feedback groups in Experience-update model input; storage is unchanged."""

    min_samples: int = Field(default=10, ge=1, strict=True)
    unchanged_min_ratio: float = Field(default=0.9, gt=0, le=1)
    revise_min_ratio: float = Field(default=0.3, gt=0, le=1)
    max_per_group: int = Field(default=3, ge=1, strict=True)


class ExperienceUpdateGateConfig(BaseModel):
    """Backtest an Experience DAG update on this run's Trajectories before writing it."""

    enabled: bool = Field(default=True, description="Master switch; off keeps learning unchanged.")
    judge_mode: Literal["absolute", "pairwise"] = Field(
        default="absolute",
        description="absolute: estimate success probabilities; pairwise: compare both versions.",
    )
    alpha: float = Field(default=1.0, gt=0, description="Weight of estimated gains.")
    beta: float = Field(default=2.0, gt=0, description="Weight of estimated losses.")
    max_trajectories_per_slot: int = Field(default=6, ge=1, strict=True)
    max_per_outcome: int = Field(
        default=3, ge=1, strict=True, description="Per changed slot: failures and successes each."
    )
    judge_model: str | None = Field(
        default=None, description="Judge model override; None uses the account VLM."
    )
    max_state_chars: int = Field(default=32768, ge=1024, strict=True)
    max_concurrency: int = Field(
        default=8, ge=1, strict=True, description="Concurrent Trajectory decide/judge calls."
    )


class MemoryConfig(BaseModel):
    """Memory configuration for OpenViking."""

    version: str = Field(
        default="v3",
        description="Deprecated and ignored. Memory extraction always uses v3.",
    )
    custom_templates_dir: str = Field(
        default="",
        description="Custom memory templates directory. If set, templates from this directory will be loaded in addition to built-in templates",
    )
    experimental_memory_switch: bool = Field(
        default=False,
        description=(
            "Experimental memory switch for experimental testing. When enabled, "
            "experimental memory templates are loaded."
        ),
    )
    eager_prefetch: bool = Field(
        default=True,
        description=(
            "When enabled, prefetch will execute search + read to preload all memory file contents "
            "into the context, and no read/search tools will be provided to the LLM. "
            "When disabled (default), LLM has read tool and reads files on-demand."
        ),
    )
    prefetch_search_topn: int = Field(
        default=5,
        ge=1,
        description=(
            "Number of top search results to read during prefetch. "
            "Only applies when eager_prefetch is enabled. "
            "When multiple directories are searched, results are merged and top-N are read."
        ),
    )
    maintenance_review_tokens: int = Field(
        default=1000,
        gt=0,
        description=(
            "Estimated token count above which a full memory read includes an LLM maintenance "
            "notice asking it to choose between coherent splitting and single-file compaction."
        ),
    )
    extraction_enabled: bool = Field(
        default=True,
        description=(
            "When enabled (default), memory extraction runs on session commit "
            "to produce long-term memories. When disabled, sessions are archived "
            "but no memory extraction is performed. Useful for read-only or "
            "stateless deployments."
        ),
    )
    trajectory_experience_thinking: bool = Field(
        default=True,
        description=(
            "Enable model thinking for Trajectory extraction and Experience learning/merging. "
            "Does not affect ordinary memory or skill extraction, Edit repair, "
            "DAG decisions, or task-execution agents."
        ),
    )
    extraction_output_format: Literal["json", "python"] = Field(
        default="python",
        description=(
            "Final model-output protocol used by every memory extraction loop. "
            "'python' uses the restricted internal memory SDK DSL (default); "
            "'json' preserves the legacy structured JSON protocol."
        ),
    )
    python_edit_mode: Literal["overwrite", "edit", "sed"] = Field(
        default="overwrite",
        description=(
            "Python string-field editing API. The default 'overwrite' exposes overwrite only. "
            "Explicit 'edit' enables edit/drop/overwrite; 'sed' enables sed/overwrite. "
            "JSON mode is unchanged."
        ),
    )
    session_skill_extraction_enabled: bool = Field(
        default=False,
        description=(
            "When enabled, session commit also extracts reusable skills from the archived "
            "conversation and writes them into the current user's skill directory. Disabled by "
            "default."
        ),
    )
    link_enabled: bool = Field(
        default=False,
        description=(
            "When enabled, memory extraction supports link extraction between "
            "memory items (page_id, links field, and link resolution). When disabled (default), "
            "no page_id or link fields are generated, and link resolution is skipped."
        ),
    )
    action_feedback: ActionFeedbackConfig = Field(
        default_factory=ActionFeedbackConfig,
        description=(
            "Experience-update feedback display thresholds. Ratios exclude unscored observations; "
            "revision takes precedence if thresholds overlap. Counts remain cumulative by slot_name."
        ),
    )
    experience_update_gate: ExperienceUpdateGateConfig = Field(
        default_factory=ExperienceUpdateGateConfig,
        description="Backtest gate for Experience updates during Trajectory learning (on by default).",
    )
    session_auto_commit: SessionAutoCommitConfig = Field(
        default_factory=SessionAutoCommitConfig,
        description="Server-wide controls for automatic session commits.",
    )

    @model_validator(mode="before")
    @classmethod
    def drop_deprecated_memory_fields(cls, data: Any) -> Any:
        if isinstance(data, dict):
            data = dict(data)
            if "agent_memory_enabled" in data:
                data.pop("agent_memory_enabled", None)
                logger.debug(
                    "memory.agent_memory_enabled is deprecated and ignored; "
                    "use session memory_policy.memory_types to control trajectory/experience extraction"
                )
            if "working_memory_enabled" in data:
                data.pop("working_memory_enabled", None)
                logger.debug(
                    "memory.working_memory_enabled is deprecated and ignored; "
                    "use session memory_policy.working_memory.enabled to control archive summaries"
                )
        return data

    @field_validator("version", mode="before")
    @classmethod
    def accept_deprecated_version(cls, value: Any) -> str:
        if value not in (None, ""):
            logger.debug(
                "memory.version is deprecated and ignored; memory extraction always uses v3"
            )
        return "v3"

    @classmethod
    def from_dict(cls, config: Dict[str, Any]) -> "MemoryConfig":
        """Create configuration from dictionary."""
        return cls(**config)

    def to_dict(self) -> Dict[str, Any]:
        """Convert configuration to dictionary."""
        return self.model_dump()
