# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
from typing import Any, Dict, Literal
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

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
    idle_backend: Literal["local", "redis", "sqlite"] = Field(
        default="local",
        description=(
            "Idle timeout discovery backend. 'local' scans session metadata; "
            "'redis' uses distributed expiry scheduling; 'sqlite' uses durable "
            "single-node scheduling shared by local processes."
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


class MemoryConfig(BaseModel):
    """Memory configuration for OpenViking."""

    summary_budget_retry_enabled: bool = Field(
        default=True,
        description="Regenerate over-budget session summaries with the second and third prompts.",
    )
    version: str = Field(
        default="v3",
        description="Deprecated and ignored. Memory extraction always uses v3.",
    )
    timezone: str = Field(
        default="UTC",
        description=(
            "IANA timezone used to format memory archive dates and chatlog timestamps. "
            "Stored message timestamps remain UTC. Defaults to UTC."
        ),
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
            "When enabled (default), prefetch will execute search + read to preload all memory file contents "
            "into the context, and no read/search tools will be provided to the LLM. "
            "When disabled, LLM has read tool and reads files on-demand."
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
    extraction_output_format: Literal["json", "python"] = Field(
        default="python",
        description=(
            "Final model-output protocol used by every memory extraction loop. "
            "'python' uses the restricted internal memory SDK DSL (default); "
            "'json' preserves the legacy structured JSON protocol."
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
    session_auto_commit: SessionAutoCommitConfig = Field(
        default_factory=SessionAutoCommitConfig,
        description="Server-wide controls for automatic session commits.",
    )

    @field_validator("timezone", mode="before")
    @classmethod
    def validate_timezone(cls, value: Any) -> str:
        if not isinstance(value, str):
            raise ValueError("memory.timezone must be an IANA timezone name")
        timezone_name = value.strip()
        if not timezone_name:
            return "UTC"
        try:
            ZoneInfo(timezone_name)
        except (ZoneInfoNotFoundError, ValueError) as exc:
            raise ValueError(f"Unknown IANA timezone for memory.timezone: {value!r}") from exc
        return timezone_name

    @model_validator(mode="before")
    @classmethod
    def drop_deprecated_memory_fields(cls, data: Any) -> Any:
        if isinstance(data, dict):
            data = dict(data)
            if "agent_memory_enabled" in data:
                data.pop("agent_memory_enabled", None)
                logger.info(
                    "memory.agent_memory_enabled is deprecated and ignored; use session memory_policy.memory_types to control trajectory/experience extraction",
                    extra={"degraded": True},
                )
            if "working_memory_enabled" in data:
                data.pop("working_memory_enabled", None)
                logger.info(
                    "memory.working_memory_enabled is deprecated and ignored; use session memory_policy.working_memory.enabled to control archive summaries",
                    extra={"degraded": True},
                )
        return data

    @field_validator("version", mode="before")
    @classmethod
    def accept_deprecated_version(cls, value: Any) -> str:
        if value not in (None, ""):
            logger.info(
                "memory.version is deprecated and ignored; memory extraction always uses v3",
                extra={"degraded": True},
            )
        return "v3"

    @classmethod
    def from_dict(cls, config: Dict[str, Any]) -> "MemoryConfig":
        """Create configuration from dictionary."""
        return cls(**config)

    def to_dict(self) -> Dict[str, Any]:
        """Convert configuration to dictionary."""
        return self.model_dump()
