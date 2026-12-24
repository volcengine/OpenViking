"""Validated stage selection for a Markdown file pipeline."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, ValidationError, field_validator, model_validator

from vikingbot.compile.models import CompileFailure
from vikingbot.compile.renderer import (
    declared_frontmatter,
    is_root_index,
    output_path_key,
    validate_relative_file_path,
)

STRATEGY_PROMPT = """Classify how the compile pipeline should wire its stages for this Skill.
- routing_mode:
  - "independent": each source shard produces standalone files that never need merging.
  - "semantic": drafts from multiple shards covering the same subject or entity should be
    grouped and merged (use this for multi-page Wikis even when a whole-target report is also requested).
  - "all": only when every draft across all shards must be combined into one single deliverable.
- root_index: true only when the Skill requires one root `index.md` listing every output page;
  the pipeline generates it after all stages finish.
- summary_paths: optional relative Markdown paths (other than `index.md`) for whole-target
  summary or coverage reports that must be written once after all topic pages finish.
"""

DEFAULT_MAP_INSTRUCTIONS = (
    "Process only the assigned source shard following the Skill and user instruction. "
    "Write complete Markdown drafts carrying all relevant facts, metrics, and citations from "
    "this shard. Cross-shard merging, root index generation, and any reserved whole-target "
    "summary reports are handled by later stages."
)

DEFAULT_REDUCE_INSTRUCTIONS = (
    "Merge the assigned drafts following the Skill and user instruction into finished Markdown "
    "files."
)

DECLARED_ROUTING = (
    "Group drafts that cover the same subject or belong in the same output file according to "
    "the Skill. Keep drafts about different subjects apart."
)

DEFAULT_SUMMARY_INSTRUCTIONS = (
    "Write the whole-target summary reports requested by the Skill from the finished page "
    "inventory."
)


class PlanModel(BaseModel):
    """Reject undeclared planning options instead of silently ignoring stage mistakes."""

    model_config = ConfigDict(extra="forbid")


def _validate_summary_paths(paths: list[str]) -> list[str]:
    output = [validate_relative_file_path(path) for path in paths]
    if any(not path.lower().endswith(".md") or is_root_index(path) for path in output):
        raise ValueError("Summary paths must name Markdown reports other than the root index")
    if len({output_path_key(path) for path in output}) != len(output):
        raise ValueError("Summary paths must be distinct")
    return output


class CompileProfile(PlanModel):
    """Optional pipeline profile declared under ``compile`` in SKILL.md frontmatter."""

    map: list[str] = Field(min_length=1)
    reduce: list[str] = Field(default_factory=list)
    root_index: bool = False
    cite_markers: bool = False

    @field_validator("map", "reduce", mode="before")
    @classmethod
    def _list(cls, value):
        return [value] if isinstance(value, str) else value

    @classmethod
    def from_skill(cls, skill_text: str) -> CompileProfile | None:
        """Return the profile declared in a Skill's frontmatter, or None when it declares none."""
        declared = declared_frontmatter("SKILL.md", skill_text.encode("utf-8")) or {}
        if not isinstance(declared.get("compile"), dict):
            return None
        try:
            return cls.model_validate(declared["compile"])
        except ValidationError as exc:
            raise CompileFailure(
                "SKILL_INVALID",
                "Invalid compile profile in the Skill frontmatter: "
                + "; ".join(
                    f"{'.'.join(str(p) for p in e['loc'])}: {e['msg']}" for e in exc.errors()
                ),
                stage="pipeline",
            ) from exc


class CompileStrategy(PlanModel):
    """Minimal structured classification used to wire pipeline stages without DSL text."""

    routing_mode: Literal["independent", "semantic", "all"] = "semantic"
    root_index: bool = False
    summary_paths: list[str] = Field(default_factory=list)

    @field_validator("summary_paths")
    @classmethod
    def validate_paths(cls, paths: list[str]) -> list[str]:
        return _validate_summary_paths(paths)


class Transform(PlanModel):
    """Markdown work instructions for one stage."""

    instructions: str = Field(min_length=1)


class Summary(Transform):
    """A regenerated whole-wiki report can replace only its explicitly reserved outputs."""

    paths: list[str] = Field(default_factory=list)

    @field_validator("paths")
    @classmethod
    def validate_paths(cls, paths: list[str]) -> list[str]:
        return _validate_summary_paths(paths)


class Routing(PlanModel):
    """Semantic grouping criteria, or one collection for a task requiring global synthesis."""

    mode: Literal["semantic", "all"] = "semantic"
    instructions: str = ""

    @model_validator(mode="after")
    def check_instructions(self):
        """Require explicit grouping criteria for semantic routing."""
        if self.mode == "semantic" and not self.instructions.strip():
            raise ValueError("Semantic routing requires instructions")
        return self


class Contract(PlanModel):
    """Stage-specific instructions; the original Skill remains authoritative."""

    extract: Transform
    reduce: Transform | None = None
    routing: Routing | None = None
    summary: Summary | None = None
    output_format: Literal["wiki", "files"] = "files"
    root_index: bool = False


class PlanProposal(PlanModel):
    """Validated stage configuration and work definitions."""

    contract: Contract
    consolidate: bool = False
    against_target: bool = False

    @model_validator(mode="after")
    def check_stages(self):
        if self.consolidate:
            if self.contract.routing is None:
                raise ValueError("Consolidation requires routing")
            if self.contract.reduce is None:
                raise ValueError("Consolidation requires reduce")
        elif self.against_target:
            raise ValueError("against_target requires consolidate=True")
        return self


@dataclass(frozen=True)
class Node:
    """A validated operation consuming a single bound collection."""

    name: str
    op: str
    source: str
    task: str = ""
    against_target: bool = False


def build_nodes(proposal: PlanProposal) -> list[Node]:
    """Deterministically build the validated stage nodes from a structured PlanProposal."""
    if proposal.consolidate:
        return [
            Node("drafts", "map", "sources", "extract"),
            Node("groups", "shuffle", "drafts", "routing", proposal.against_target),
            Node("files", "reduce", "groups", "reduce"),
            Node("result", "finalize", "files"),
        ]
    return [
        Node("drafts", "map", "sources", "extract"),
        Node("result", "finalize", "drafts"),
    ]


def proposal_from_strategy(
    strategy: CompileStrategy,
    *,
    shard_count: int,
    target_has_content: bool,
    skill_target: bool,
) -> PlanProposal:
    """Build a PlanProposal from a structured CompileStrategy and runtime facts."""
    if skill_target:
        return PlanProposal(
            contract=Contract(
                extract=Transform(instructions=DEFAULT_MAP_INSTRUCTIONS),
                output_format="files",
                root_index=False,
            ),
            consolidate=False,
            against_target=False,
        )
    consolidate = (shard_count > 1 or target_has_content) and strategy.routing_mode != "independent"
    routing = (
        Routing(
            mode=strategy.routing_mode,
            instructions=DECLARED_ROUTING if strategy.routing_mode == "semantic" else "",
        )
        if consolidate
        else None
    )
    summary = (
        Summary(instructions=DEFAULT_SUMMARY_INSTRUCTIONS, paths=strategy.summary_paths)
        if strategy.summary_paths
        else None
    )
    return PlanProposal(
        contract=Contract(
            extract=Transform(instructions=DEFAULT_MAP_INSTRUCTIONS),
            reduce=Transform(instructions=DEFAULT_REDUCE_INSTRUCTIONS) if consolidate else None,
            routing=routing,
            summary=summary,
            output_format="wiki",
            root_index=strategy.root_index,
        ),
        consolidate=consolidate,
        against_target=target_has_content and consolidate,
    )
