# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""SOP templates and session-local execution state for experience memory."""

from __future__ import annotations

import json
from typing import Annotated, Literal

from pydantic import (
    BaseModel,
    ConfigDict,
    Field,
    PrivateAttr,
    StrictBool,
    StrictStr,
    field_validator,
)

MAX_NODES = 256
MAX_CONTENT_BYTES = 256 * 1024
MAX_EVIDENCE_SUMMARY_CHARS = 16 * 1024
DEFAULT_BRANCH_CHOICE = "__default__"
_TRUNCATION_MARKER = "\n...[truncated]...\n"


class DagModel(BaseModel):
    model_config = ConfigDict(extra="forbid")


class CallTool(DagModel):
    type: Literal["CallTool"] = "CallTool"
    tool_name: str = Field(min_length=1)
    param_suggest: str = ""
    result_question: str = Field(min_length=1)


class AskUser(DagModel):
    type: Literal["AskUser"] = "AskUser"
    question: str = Field(min_length=1)


class Check(DagModel):
    type: Literal["Check"] = "Check"
    check_info: str = Field(min_length=1)


class TellAgent(DagModel):
    type: Literal["TellAgent"] = "TellAgent"
    instruction: str = Field(min_length=1)


SlotProvider = Annotated[CallTool | AskUser | Check | TellAgent, Field(discriminator="type")]


class BooleanValueSchema(DagModel):
    type: Literal["boolean"] = "boolean"


class EnumValueSchema(DagModel):
    type: Literal["enum"] = "enum"
    choices: dict[str, str] = Field(min_length=1, max_length=MAX_NODES)

    @field_validator("choices")
    @classmethod
    def validate_choices(cls, choices: dict[str, str]) -> dict[str, str]:
        for label, description in choices.items():
            if not label.strip() or label != label.strip():
                raise ValueError("Enum labels must be nonempty and have no surrounding whitespace")
            if label in {DEFAULT_BRANCH_CHOICE, "__unknown__"}:
                raise ValueError(f"Reserved enum label: {label}")
            if not description.strip():
                raise ValueError(f"Enum choice {label!r} must describe its meaning")
        return choices


SlotValueSchema = Annotated[BooleanValueSchema | EnumValueSchema, Field(discriminator="type")]


class GeneralNode(DagModel):
    id: int = Field(gt=0, strict=True)
    predecessors: list[int] = Field(default_factory=list, max_length=MAX_NODES)
    node_type: Literal["GeneralNode"] = "GeneralNode"
    slot_name: str = Field(pattern=r"^[a-z][a-z0-9_]*$")
    slot_provider: SlotProvider
    value_schema: SlotValueSchema = Field(default_factory=BooleanValueSchema)

    def action_description(self) -> str:
        provider = self.slot_provider
        if isinstance(provider, TellAgent):
            return provider.instruction
        if isinstance(provider, CallTool):
            description = (
                f"Call {provider.tool_name}: {provider.param_suggest}; "
                f"determine: {provider.result_question}"
            )
        elif isinstance(provider, AskUser):
            description = f"Ask the user: {provider.question}"
        else:
            description = f"Check the context: {provider.check_info}"
        if isinstance(self.value_schema, EnumValueSchema):
            description += "\nAllowed values: " + "; ".join(
                f"{label}: {meaning}" for label, meaning in self.value_schema.choices.items()
            )
        return description


class IfElseBranch(GeneralNode):
    node_type: Literal["IfElseBranch"] = "IfElseBranch"
    true_branch: list[int] = Field(default_factory=list, max_length=MAX_NODES)
    false_branch: list[int] = Field(default_factory=list, max_length=MAX_NODES)


class ConditionalBranch(GeneralNode):
    node_type: Literal["ConditionalBranch"] = "ConditionalBranch"
    branch_mapping: dict[str, list[int]] = Field(default_factory=dict)
    default_branch: list[int] = Field(default_factory=list, max_length=MAX_NODES)


class ParallelBranch(GeneralNode):
    node_type: Literal["ParallelBranch"] = "ParallelBranch"
    branches: list[int] = Field(default_factory=list, max_length=MAX_NODES)


class AllOfNode(DagModel):
    """A deterministic AND join, with no model-provided slot value."""

    id: int = Field(gt=0, strict=True)
    predecessors: list[int] = Field(min_length=1, max_length=MAX_NODES)
    node_type: Literal["AllOfNode"] = "AllOfNode"
    slot_name: str = Field(pattern=r"^[a-z][a-z0-9_]*$")


class AnyOfNode(DagModel):
    """A deterministic OR join, with no model-provided slot value."""

    id: int = Field(gt=0, strict=True)
    predecessors: list[int] = Field(min_length=1, max_length=MAX_NODES)
    node_type: Literal["AnyOfNode"] = "AnyOfNode"
    slot_name: str = Field(pattern=r"^[a-z][a-z0-9_]*$")


Node = Annotated[
    GeneralNode | IfElseBranch | ConditionalBranch | ParallelBranch | AllOfNode | AnyOfNode,
    Field(discriminator="node_type"),
]


def branch_targets(node: Node) -> set[int] | None:
    if isinstance(node, IfElseBranch):
        return set(node.true_branch) | set(node.false_branch)
    if isinstance(node, ConditionalBranch):
        return {target for targets in node.branch_mapping.values() for target in targets} | set(
            node.default_branch
        )
    if isinstance(node, ParallelBranch):
        return set(node.branches)
    return None


class Dag(DagModel):
    """A reusable template with AND dependencies and explicit local AND/OR joins."""

    version: Literal[1] = 1
    applicability: str = ""
    nodes: dict[int, Node] = Field(default_factory=dict, max_length=MAX_NODES)

    def add_node(self, node: Node) -> None:
        if node.id in self.nodes:
            raise ValueError(f"Node {node.id} already exists; use update_node")
        if len(self.nodes) >= MAX_NODES:
            raise ValueError(f"DAG exceeds {MAX_NODES} nodes")
        self.nodes[node.id] = node

    def update_node(self, node: Node) -> None:
        if node.id not in self.nodes:
            raise ValueError(f"Node {node.id} does not exist")
        self.nodes[node.id] = node

    def delete_node(self, node_id: int) -> None:
        if node_id not in self.nodes:
            raise ValueError(f"Node {node_id} does not exist")
        # Rewiring is explicit: validation rejects any remaining references.
        del self.nodes[node_id]

    def set_applicability(self, applicability: str) -> None:
        if not isinstance(applicability, str):
            raise ValueError("applicability must be a string")
        self.applicability = applicability

    def successors(self, node_id: int) -> list[int]:
        return sorted(key for key, node in self.nodes.items() if node_id in node.predecessors)

    def normalize_branch_edges(self) -> None:
        for branch in self.nodes.values():
            targets = branch_targets(branch)
            if targets is None:
                continue
            for node in self.nodes.values():
                if branch.id in node.predecessors and node.id not in targets:
                    node.predecessors.remove(branch.id)
            for target in targets:
                node = self.nodes.get(target)
                if node is not None and branch.id not in node.predecessors:
                    node.predecessors.append(branch.id)

    def validate_graph(self) -> None:
        if not self.nodes:
            raise ValueError("Experience DAG must contain at least one node")
        slots: set[str] = set()
        for key, node in self.nodes.items():
            if key != node.id:
                raise ValueError(f"Node key {key} differs from id {node.id}")
            if node.slot_name in slots:
                raise ValueError(f"Duplicate slot_name: {node.slot_name}")
            slots.add(node.slot_name)
            if isinstance(node, (AllOfNode, AnyOfNode)) and not node.predecessors:
                raise ValueError(f"{node.node_type} {key} must have at least one predecessor")
            if len(set(node.predecessors)) != len(node.predecessors):
                raise ValueError(f"Duplicate predecessors for node {key}")
            missing = set(node.predecessors) - self.nodes.keys()
            if missing:
                raise ValueError(f"Node {key} has missing predecessors: {sorted(missing)}")
            targets = branch_targets(node)
            if targets is not None and targets != set(self.successors(key)):
                raise ValueError(f"Branch {key} targets must match its successors/predecessors")
            if isinstance(node, ParallelBranch) and (
                not node.branches or len(node.branches) != len(targets)
            ):
                raise ValueError(f"Parallel branch {key} must have distinct nonempty targets")
            if isinstance(node, (IfElseBranch, ConditionalBranch)):
                groups = (
                    [node.true_branch, node.false_branch]
                    if isinstance(node, IfElseBranch)
                    else [*node.branch_mapping.values(), node.default_branch]
                )
                if any(len(group) != len(set(group)) for group in groups):
                    raise ValueError(f"Duplicate targets in branch {key}")
            if isinstance(node, GeneralNode):
                if isinstance(node.slot_provider, TellAgent) and (
                    not isinstance(node.value_schema, BooleanValueSchema)
                    or isinstance(node, (IfElseBranch, ConditionalBranch))
                ):
                    raise ValueError("TellAgent emits advice, not a model-evaluated value")
                if isinstance(node, IfElseBranch) and not isinstance(
                    node.value_schema, BooleanValueSchema
                ):
                    raise ValueError(f"Boolean branch {key} requires a boolean value schema")
                if isinstance(node, ConditionalBranch):
                    if not isinstance(node.value_schema, EnumValueSchema):
                        raise ValueError(f"Conditional branch {key} requires an enum value schema")
                    if not node.branch_mapping and not node.default_branch:
                        raise ValueError(f"Conditional branch {key} must have a branch")
                    invalid = set(node.branch_mapping) - node.value_schema.choices.keys()
                    if invalid:
                        raise ValueError(
                            f"Branch {key} uses undeclared enum labels: {sorted(invalid)}"
                        )

        # Kahn's algorithm checks cycles in every connected component.
        indegrees = {key: len(node.predecessors) for key, node in self.nodes.items()}
        ready = [key for key, degree in indegrees.items() if degree == 0]
        visited = 0
        while ready:
            key = ready.pop()
            visited += 1
            for successor in self.successors(key):
                indegrees[successor] -= 1
                if indegrees[successor] == 0:
                    ready.append(successor)
        if visited != len(self.nodes):
            raise ValueError("Experience graph contains a cycle")

    def to_content(self) -> str:
        self.normalize_branch_edges()
        self.validate_graph()
        content = json.dumps(
            self.model_dump(mode="json"), ensure_ascii=False, sort_keys=True, indent=2
        )
        if len(content.encode("utf-8")) > MAX_CONTENT_BYTES:
            raise ValueError("Experience DAG content is too large")
        return content

    @classmethod
    def from_content(cls, content: str) -> Dag:
        if len(content.encode("utf-8")) > MAX_CONTENT_BYTES:
            raise ValueError("Experience DAG content is too large")
        dag = cls.model_validate_json(content)
        dag.normalize_branch_edges()
        dag.validate_graph()
        return dag


class DagTriggerCondition(DagModel):
    """One predicate on an advice's reached path; the list of predicates is conjunctive."""

    description: str
    operator: Literal["is_true", "is_false", "equals", "not_in"]
    values: list[str] = Field(default_factory=list)


class DagAction(DagModel):
    node_id: int
    slot_name: str
    provider: SlotProvider
    description: str
    value_schema: SlotValueSchema = Field(default_factory=BooleanValueSchema)


class DagEvidenceRef(DagModel):
    id: str = Field(min_length=1, max_length=128)
    kind: str = Field(min_length=1, max_length=64)
    summary: str = Field(min_length=1, max_length=MAX_EVIDENCE_SUMMARY_CHARS)


def tool_evidence_summary(
    tool_name: str,
    tool_output: str,
    *,
    tool_input: object | None = None,
    tool_status: object | None = None,
    max_chars: int = MAX_EVIDENCE_SUMMARY_CHARS,
) -> str:
    """Serialize tool evidence while keeping its identity visible after truncation."""
    payload: dict[str, object] = {
        "tool_name": tool_name[:512] or None,
        "tool_output": tool_output,
    }
    if tool_input is not None:
        payload["tool_input"] = tool_input
    if tool_status is not None:
        payload["tool_status"] = tool_status

    def render(output: str) -> str:
        return json.dumps(
            {**payload, "tool_output": output},
            ensure_ascii=False,
            default=str,
            separators=(",", ":"),
        )

    complete = render(tool_output)
    if len(complete) <= max_chars:
        return complete

    # Tool identity and result matter more than optional request metadata when
    # fitting one evidence item into the request schema.
    payload.pop("tool_input", None)
    low = 0
    high = len(tool_output)
    best = render("")
    while low <= high:
        midpoint = (low + high) // 2
        candidate = render(_clip_evidence_text(tool_output, midpoint))
        if len(candidate) <= max_chars:
            best = candidate
            low = midpoint + 1
        else:
            high = midpoint - 1
    return best


def clip_evidence_summary(kind: str, summary: str, max_chars: int) -> str:
    """Clip one Jev evidence value without dropping structured tool identity."""
    if len(summary) <= max_chars:
        return summary
    if kind == "tool_result":
        try:
            payload = json.loads(summary)
        except (TypeError, ValueError):
            payload = None
        if isinstance(payload, dict) and payload.get("tool_name"):
            return tool_evidence_summary(
                str(payload["tool_name"]),
                str(payload.get("tool_output") or ""),
                tool_input=payload.get("tool_input"),
                tool_status=payload.get("tool_status"),
                max_chars=max_chars,
            )
    return _clip_evidence_text(summary, max_chars)


def _clip_evidence_text(value: str, max_chars: int) -> str:
    if len(value) <= max_chars:
        return value
    if max_chars <= len(_TRUNCATION_MARKER):
        return value[:max_chars]
    available = max_chars - len(_TRUNCATION_MARKER)
    head = available // 2
    tail = available - head
    return value[:head] + _TRUNCATION_MARKER + value[-tail:]


class DagCompletedNode(DagModel):
    node_id: int
    slot_name: str
    slot_value: bool | str
    evidence_refs: list[str] = Field(default_factory=list, max_length=64)


class DagInstance(DagModel):
    """One task's state, independent of the shared experience template."""

    instance_id: str = "default"
    experience_uri: str
    dag: Dag
    slot_values: dict[str, StrictBool | StrictStr] = Field(default_factory=dict)
    slot_evidence: dict[str, list[str]] = Field(default_factory=dict)
    executed_nodes: list[int] = Field(default_factory=list)
    current_nodes: list[int] = Field(default_factory=list)
    state: Literal["pending", "running", "completed"] = "pending"
    # Ephemeral witness edges from the latest traversal, never persisted as slot facts.
    _active_predecessors: dict[int, set[int]] = PrivateAttr(default_factory=dict)

    def merge_slot_values(
        self,
        values: dict[str, bool | str],
        slot_evidence: dict[str, list[str]] | None = None,
    ) -> None:
        by_slot = {node.slot_name: node for node in self.dag.nodes.values()}
        for name, value in values.items():
            node = by_slot.get(name)
            if node is None:
                raise ValueError(f"Unknown slot: {name}")
            if isinstance(node, (AllOfNode, AnyOfNode)):
                raise ValueError(
                    f"{node.node_type} {name} is evaluated locally, not supplied as a slot"
                )
            if value is None:
                continue
            if isinstance(node.value_schema, EnumValueSchema):
                valid = isinstance(value, str) and value in node.value_schema.choices
            else:
                valid = type(value) is bool
            if not valid:
                raise ValueError(f"Invalid value for slot {name}: {value!r}")
        for name, refs in (slot_evidence or {}).items():
            if name not in values or values[name] is None or name not in by_slot:
                raise ValueError(f"Evidence supplied for unknown slot: {name}")
            if not isinstance(refs, list) or len(refs) != len(set(refs)):
                raise ValueError(f"Invalid evidence references for slot {name}")
            if any(not isinstance(ref, str) or not ref for ref in refs):
                raise ValueError(f"Invalid evidence references for slot {name}")
        self.slot_values.update({key: value for key, value in values.items() if value is not None})
        self.slot_evidence.update(
            {key: list(value) for key, value in (slot_evidence or {}).items() if key in values}
        )

    def advance(self) -> tuple[list[DagAction], list[int]]:
        self.dag.validate_graph()
        self.merge_slot_values(self.slot_values)
        self.state = "running"
        self._active_predecessors = {}
        reached: dict[int, set[int]] = {}
        executed = set(self.executed_nodes)
        # Recompute reachability from current slot facts, not a previous frontier.
        # Only edges actually traversed on this path can satisfy either kind of join.
        processed: set[int] = set()
        current = {key for key, node in self.dag.nodes.items() if not node.predecessors}
        while True:
            finished: set[int] = set()
            candidate_successors: set[int] = set()
            for key in sorted(current):
                node = self.dag.nodes[key]
                value = self.slot_values.get(node.slot_name)
                if isinstance(node, (AllOfNode, AnyOfNode)):
                    # Reaching a join proves its incoming requirements are satisfied.
                    targets = self.dag.successors(key)
                elif value is None:
                    continue
                elif isinstance(node.slot_provider, TellAgent) and value is not True:
                    continue
                elif isinstance(node, IfElseBranch):
                    targets = node.true_branch if value else node.false_branch
                elif isinstance(node, ConditionalBranch):
                    targets = node.branch_mapping.get(value, node.default_branch)
                else:
                    # False is a known result, not missing information. A plain
                    # boolean edge still requires True; enum edges require any known label.
                    if isinstance(node.value_schema, BooleanValueSchema) and value is False:
                        targets = []
                    else:
                        targets = (
                            node.branches
                            if isinstance(node, ParallelBranch)
                            else self.dag.successors(key)
                        )
                finished.add(key)
                candidate_successors.update(targets)
                for target in targets:
                    reached.setdefault(target, set()).add(key)
            if not finished:
                break
            successors = {
                successor
                for successor in candidate_successors
                if isinstance(self.dag.nodes[successor], AnyOfNode)
                or set(self.dag.nodes[successor].predecessors).issubset(reached[successor])
            }
            for successor in successors:
                # Freeze the first sufficient witness: later alternatives need not also hold.
                parents = reached[successor]
                if isinstance(self.dag.nodes[successor], AnyOfNode):
                    parents = {min(parents)}
                self._active_predecessors.setdefault(successor, set(parents))
            self.executed_nodes.extend(sorted(finished - executed))
            executed.update(finished)
            processed.update(finished)
            current = (current | successors) - processed
        self.current_nodes = sorted(current)
        if not current:
            self.state = "completed"
        actions: list[DagAction] = []
        waiting: list[int] = []
        for key in sorted(current):
            node = self.dag.nodes[key]
            if isinstance(node, (AllOfNode, AnyOfNode)):
                continue
            if isinstance(node.slot_provider, Check):
                waiting.append(key)
            else:
                actions.append(
                    DagAction(
                        node_id=key,
                        slot_name=node.slot_name,
                        provider=node.slot_provider,
                        value_schema=node.value_schema,
                        description=node.action_description(),
                    )
                )
        return actions, waiting

    def trigger_conditions(self, node_id: int) -> list[DagTriggerCondition]:
        """Describe only ancestors of an action reached by this advance, in path order.

        AND nodes retain all required inputs; OR nodes retain one sufficient witness.
        Tell and logic nodes are traversed but never presented as external facts.
        """
        visited: set[int] = set()
        conditions: list[DagTriggerCondition] = []

        def visit(key: int) -> None:
            for parent_id in sorted(self._active_predecessors.get(key, ())):
                if parent_id in visited:
                    continue
                visited.add(parent_id)
                visit(parent_id)
                parent = self.dag.nodes[parent_id]
                if isinstance(parent, GeneralNode) and not isinstance(
                    parent.slot_provider, TellAgent
                ):
                    conditions.append(
                        _trigger_condition(parent, self.slot_values[parent.slot_name])
                    )

        visit(node_id)
        return conditions


def _trigger_condition(node: GeneralNode, value: bool | str) -> DagTriggerCondition:
    provider = node.slot_provider
    if isinstance(provider, Check):
        description = provider.check_info
    elif isinstance(provider, AskUser):
        description = f"The user's answer to: {provider.question}"
    elif isinstance(provider, CallTool):
        description = f"From successful {provider.tool_name} results: {provider.result_question}"
    else:
        raise ValueError("Advice is not an information condition")

    if isinstance(node.value_schema, EnumValueSchema):
        return DagTriggerCondition(
            description=f"{description} — {node.value_schema.choices[str(value)]}",
            operator="equals",
            values=[str(value)],
        )
    return DagTriggerCondition(
        description=description,
        operator="is_false" if value is False else "is_true",
    )
