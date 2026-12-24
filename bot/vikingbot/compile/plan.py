"""Validated stage selection for a Markdown file pipeline; DSL text is never executed."""

from __future__ import annotations

import ast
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

PLANNING_RULES = """## Available stages and plan syntax
The runtime binds p, sources, and target (request.to).
Map gives each source shard to one worker, which writes Markdown drafts following the Skill.
Shuffle groups Markdown drafts by their contents for joint processing by Reduce.
Reduce merges each group into one or more Markdown files, preserving unique facts,
source citations, conditions, conflicting claims and applicability differences.
Finalize publishes the selected files and must end the plan.

Choose only necessary stages. Independent outputs need Map then Finalize.
Cross-source consolidation needs Map, Shuffle, Reduce, then Finalize.
Each operator can appear at most once. Each intermediate result has a new name
and is consumed exactly once. Do not use imports, loops or other Python calls.

Examples:
files = p.map(sources, task=contract.extract)
p.finalize(files, into=target)

or:
drafts = p.map(sources, task=contract.extract)
groups = p.shuffle(drafts, by=contract.routing)
files = p.reduce(groups, task=contract.reduce)
p.finalize(files, into=target)

Shuffle may add against=target to select existing page paths for the same subjects.
The runtime applies updates to matched pages after draft consolidation.
Similarity requests joint processing, not mandatory merging.
Use semantic routing for drafts about the same business object or topic and for matching
those drafts to existing pages, including when one source is split into multiple shards
or the Skill also requests a wiki-wide report. Use routing mode all only when the drafts
must form one topic or deliverable. For a separate whole-wiki report or inventory, define
contract.summary with its instructions and paths (the exact relative Markdown report
filenames, using the Skill's names or stable names if unspecified). The runtime writes
the report once from the consolidated page inventory and worker results before publication.
Keep report instructions out of extract and reduce; require only per-draft and per-topic work.
Map and Reduce always use file tools and produce Markdown.
Define reduce and routing only when used. Stage instructions supplement the Skill.
Set contract.root_index true only when the Skill requires one root index page, such as
`index.md`, that lists every output page. The pipeline writes that page after the last
stage, so no stage instruction asks a worker to write it.
"""


class PlanModel(BaseModel):
    """Reject undeclared planning options instead of silently ignoring stage mistakes."""

    model_config = ConfigDict(extra="forbid")


# Grouping rule of a Skill that declares a merge procedure but no grouping rule.
DECLARED_ROUTING = (
    "Group drafts that explain the same subject and belong on one page. Keep drafts about "
    "different subjects apart."
)


class CompileProfile(PlanModel):
    """The pipeline stages a Skill declares under ``compile`` in its SKILL.md frontmatter.

    ``map`` and ``reduce`` name Skill files whose text is the procedure of a worker in that
    stage. A Skill that declares ``map`` fixes the stage sequence: one Map worker per source
    shard, then merging when the compile has several shards and a ``reduce`` procedure.
    ``cite_markers`` enables short ``[[sN]]`` source citations resolved in-process by the
    pipeline after each worker finishes.
    """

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


class Transform(PlanModel):
    """Markdown work instructions for one stage."""

    instructions: str = Field(min_length=1)


class SummaryPaths(PlanModel):
    """Stable relative paths reserved for generated reports."""

    paths: list[str] = Field(default_factory=list)

    @field_validator("paths")
    @classmethod
    def validate_paths(cls, paths):
        output = [validate_relative_file_path(path) for path in paths]
        if any(not path.lower().endswith(".md") or is_root_index(path) for path in output):
            raise ValueError("Summary paths must name Markdown reports other than the root index")
        if len({output_path_key(path) for path in output}) != len(output):
            raise ValueError("Summary paths must be distinct")
        return output


class Summary(Transform, SummaryPaths):
    """A regenerated report can replace only its explicitly reserved outputs."""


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
    root_index: bool = Field(
        default=False,
        description=(
            "True only when the Skill requires one root index page, such as index.md, "
            "that lists every output page. The pipeline writes that page after the last stage."
        ),
    )


class PlanProposal(PlanModel):
    """Explicit stage sequence and the work definitions referenced by it."""

    contract: Contract
    plan: str = Field(min_length=1, max_length=8000)


@dataclass(frozen=True)
class Node:
    """A validated operation consuming a single bound collection."""

    name: str
    op: str
    source: str
    task: str = ""
    against_target: bool = False


def parse_plan(program: str, contract: Contract) -> list[Node]:
    """Compile a small AST whitelist into typed nodes; no Python objects are evaluated.

    Plan text is limited to 8,000 characters before parsing. Plans have a single terminal
    finalize, no unused datasets, rebinding, implicit fan-out or literals.
    Each operator may appear at most once. Invalid plans raise ValueError.
    """
    if len(program) > 8000:
        raise ValueError("Plan exceeds 8000 characters")
    try:
        tree = ast.parse(program)
    except (SyntaxError, RecursionError) as exc:
        raise ValueError("Invalid plan syntax") from exc
    if not tree.body:
        raise ValueError("Plan must contain at least one operation")
    handles = {"sources": "sources"}
    used: set[str] = set()
    used_ops: set[str] = set()
    nodes = []

    def reference(value: ast.AST, owner: str, allowed: set[str], field: str) -> str:
        """Resolve a direct reference or report its source line, field and allowed expressions."""
        if not (
            isinstance(value, ast.Attribute)
            and isinstance(value.value, ast.Name)
            and value.value.id == owner
            and value.attr in allowed
        ):
            expected = ", ".join(f"{owner}.{name}" for name in sorted(allowed))
            raise ValueError(
                f"plan line {value.lineno}, {field}: received {ast.unparse(value)}. "
                f"Expected one of: {expected}."
            )
        return value.attr

    for index, statement in enumerate(tree.body):
        if isinstance(statement, ast.Assign) and len(statement.targets) == 1:
            lhs = statement.targets[0]
            if not isinstance(lhs, ast.Name) or lhs.id.startswith("_"):
                raise ValueError("Dataset names must be plain identifiers")
            name = lhs.id
            call = statement.value
        elif isinstance(statement, ast.Expr):
            name, call = "result", statement.value
        else:
            raise ValueError("Only dataset assignments and a final p.finalize are allowed")
        if name in handles or name in {"p", "contract", "target"}:
            raise ValueError(f"Rebinding forbidden: {name}")
        if not isinstance(call, ast.Call):
            raise ValueError("Expected pipeline call")
        op = reference(call.func, "p", {"map", "shuffle", "reduce", "finalize"}, "operator")
        if op in used_ops:
            raise ValueError(f"Operator may appear at most once: {op}")
        used_ops.add(op)
        if len(call.args) != 1 or not isinstance(call.args[0], ast.Name):
            raise ValueError("An operator takes one dataset handle")
        source = call.args[0].id
        if source not in handles or source in used:
            raise ValueError(f"Unbound or multiply consumed dataset: {source}")
        kwargs = {k.arg: k.value for k in call.keywords}
        if len(kwargs) != len(call.keywords) or None in kwargs:
            raise ValueError("Duplicate or expanded keywords forbidden")
        task, against = "", False
        if op in {"map", "reduce"}:
            required = {"task"}
            if set(kwargs) != required:
                raise ValueError(
                    f"plan line {call.lineno}, node {name}: p.{op} accepts only the task keyword; "
                    f"missing={sorted(required - set(kwargs))}; unexpected={sorted(set(kwargs) - required)}. "
                    f"Received {ast.unparse(call)}."
                )
            task = reference(kwargs["task"], "contract", {"extract", "reduce"}, "task")
            transform = getattr(contract, task)
            if transform is None:
                raise ValueError(f"Missing transform: {task}")
            if op == "reduce":
                valid = handles[source] == "groups"
            else:
                valid = handles[source] == "sources"
            output_type = "files"
        elif op == "shuffle":
            if set(kwargs) not in ({"by"}, {"by", "against"}):
                raise ValueError("shuffle requires by and optional against=target")
            task = reference(kwargs["by"], "contract", {"routing"}, "by")
            if not getattr(contract, task):
                raise ValueError(f"Missing routing requirements: {task}")
            if "against" in kwargs:
                value = kwargs["against"]
                if not isinstance(value, ast.Name) or value.id != "target":
                    raise ValueError("Only the bound target can be searched")
                against = True
            valid, output_type = handles[source] == "files", "groups"
        else:
            into = kwargs.get("into")
            if set(kwargs) != {"into"} or not isinstance(into, ast.Name) or into.id != "target":
                raise ValueError("finalize requires into=target")
            valid, output_type = handles[source] == "files", "result"
            if index != len(tree.body) - 1:
                raise ValueError("finalize must be the final operation")
        if not valid or (isinstance(statement, ast.Expr) and op != "finalize"):
            raise ValueError(f"Invalid dataset type for {op}: {handles[source]}")
        used.add(source)
        handles[name] = output_type
        nodes.append(Node(name, op, source, task, against))
    if nodes[-1].op != "finalize" or set(handles) - used != {nodes[-1].name}:
        raise ValueError("Every dataset must reach finalize")
    return nodes
