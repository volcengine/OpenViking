# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""SMT-LIB 2.6 IR models and Z3-backed execution state for experience memory."""

from __future__ import annotations

import json
import re
from collections.abc import Mapping
from typing import Annotated, Any, Literal

from pydantic import (
    BaseModel,
    ConfigDict,
    Field,
    PrivateAttr,
    StrictBool,
    StrictInt,
    StrictStr,
    field_validator,
    model_validator,
)

MAX_NODES = 256
MAX_CONTENT_BYTES = 256 * 1024
MAX_EVIDENCE_SUMMARY_CHARS = 16 * 1024
DEFAULT_BRANCH_CHOICE = "__default__"
_TRUNCATION_MARKER = "\n...[truncated]...\n"
_SLOT_NAME_PATTERN = r"^[A-Za-z][A-Za-z0-9_]*$"
_PROBE_TOOL_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_.-]*$")
_VALID_CHECKPOINTS = frozenset({"user_message", "before_action", "before_reply"})


def validate_probe_spec(probe: str) -> str:
    if not isinstance(probe, str) or not probe or probe != probe.strip():
        raise ValueError("StateProbe spec must be a non-empty trimmed string")
    kind, sep, target = probe.partition(":")
    if not sep or not target:
        raise ValueError(
            f"Invalid probe spec {probe!r}; expected pending_tool:<name|*>, "
            "tool_called:<name>, or checkpoint:<user_message|before_action|before_reply>"
        )
    if kind == "pending_tool":
        if target != "*" and not _PROBE_TOOL_RE.match(target):
            raise ValueError(f"Invalid pending_tool target in probe spec {probe!r}")
        return probe
    if kind == "tool_called":
        if not _PROBE_TOOL_RE.match(target):
            raise ValueError(f"Invalid tool_called target in probe spec {probe!r}")
        return probe
    if kind == "checkpoint":
        if target not in _VALID_CHECKPOINTS:
            raise ValueError(
                f"Invalid checkpoint kind {target!r} in probe spec {probe!r}; "
                f"expected one of {sorted(_VALID_CHECKPOINTS)}"
            )
        return probe
    raise ValueError(
        f"Unsupported probe prefix {kind!r} in {probe!r}; expected pending_tool, "
        "tool_called, or checkpoint"
    )


def _extract_tool_call_names(message: dict[str, Any]) -> list[str]:
    names: list[str] = []
    for call in message.get("tool_calls") or ():
        if not isinstance(call, dict):
            continue
        func = call.get("function")
        name = func.get("name") if isinstance(func, dict) else call.get("name")
        if isinstance(name, str) and name:
            names.append(name)
    content = message.get("content")
    if isinstance(content, list):
        for part in content:
            if isinstance(part, dict) and part.get("type") in ("tool_use", "tool_call"):
                name = part.get("name")
                if isinstance(name, str) and name:
                    names.append(name)
    return names


def _has_nonblank_content(message: dict[str, Any]) -> bool:
    content = message.get("content")
    if isinstance(content, str):
        return bool(content.strip())
    if isinstance(content, list):
        return any(
            isinstance(part, dict)
            and part.get("type") not in ("tool_use", "tool_call")
            and str(part.get("text") or "").strip()
            for part in content
        )
    return False


def _normalize_probe_state(
    state: Any,
) -> tuple[list[dict[str, Any]], dict[str, Any] | None, str | None]:
    if isinstance(state, list):
        messages = [msg for msg in state if isinstance(msg, dict)]
        return messages, (messages[-1] if messages else None), None
    if isinstance(state, dict):
        checkpoint = state.get("checkpoint") if isinstance(state.get("checkpoint"), str) else None
        if any(key in state for key in ("context", "history", "current")):
            ctx_msgs = [m for m in (state.get("context") or ()) if isinstance(m, dict)]
            hist_msgs = [m for m in (state.get("history") or ()) if isinstance(m, dict)]
            cur = state.get("current") if isinstance(state.get("current"), dict) else None
            messages = [*ctx_msgs, *hist_msgs, *([cur] if cur is not None else [])]
            return messages, cur, checkpoint
        if isinstance(state.get("messages"), list):
            messages = [msg for msg in state["messages"] if isinstance(msg, dict)]
            return messages, (messages[-1] if messages else None), checkpoint
        if "role" in state:
            return [state], state, checkpoint
        return [], None, checkpoint
    return [], None, None


def evaluate_state_probe(probe: str, state: Any) -> bool:
    """Deterministically evaluate a runtime state probe over conversation state."""
    validate_probe_spec(probe)
    kind, _, target = probe.partition(":")
    messages, current, explicit_checkpoint = _normalize_probe_state(state)

    if kind == "pending_tool":
        if current is None or current.get("role") != "assistant":
            return False
        pending = _extract_tool_call_names(current)
        return bool(pending) if target == "*" else (target in pending)

    if kind == "tool_called":
        call_id_to_name: dict[str, str] = {}
        for msg in messages:
            if msg.get("role") == "assistant":
                for call in msg.get("tool_calls") or ():
                    if not isinstance(call, dict):
                        continue
                    call_id = call.get("id")
                    func = call.get("function")
                    name = func.get("name") if isinstance(func, dict) else call.get("name")
                    if isinstance(call_id, str) and call_id and isinstance(name, str) and name:
                        call_id_to_name[call_id] = name
        for msg in messages:
            if msg.get("role") != "tool":
                continue
            if msg.get("name") == target:
                return True
            tool_call_id = msg.get("tool_call_id")
            if isinstance(tool_call_id, str) and call_id_to_name.get(tool_call_id) == target:
                return True
        return False

    # checkpoint:<kind>
    if explicit_checkpoint in _VALID_CHECKPOINTS:
        return explicit_checkpoint == target
    if current is None:
        return False
    role = current.get("role")
    if target == "user_message":
        return role == "user"
    pending = _extract_tool_call_names(current) if role == "assistant" else []
    if target == "before_action":
        return role == "assistant" and bool(pending)
    if target == "before_reply":
        return (
            role == "assistant"
            and not pending
            and _has_nonblank_content(current)
            and current.get("delivered_to_user") is not True
        )
    return False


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


class StateProbe(DagModel):
    type: Literal["probe"] = "probe"
    probe: str = Field(min_length=1)

    @field_validator("probe")
    @classmethod
    def _check_probe(cls, probe: str) -> str:
        return validate_probe_spec(probe)


SlotProvider = Annotated[
    CallTool | AskUser | Check | TellAgent | StateProbe,
    Field(discriminator="type"),
]


class BooleanValueSchema(DagModel):
    type: Literal["boolean"] = "boolean"


def _validate_enum_choices(choices: dict[str, str]) -> dict[str, str]:
    for label, description in choices.items():
        if not label.strip() or label != label.strip():
            raise ValueError("Enum labels must be nonempty and have no surrounding whitespace")
        if label in {DEFAULT_BRANCH_CHOICE, "__unknown__"}:
            raise ValueError(f"Reserved enum label: {label}")
        if not description.strip():
            raise ValueError(f"Enum choice {label!r} must describe its meaning")
    return choices


class EnumValueSchema(DagModel):
    type: Literal["enum"] = "enum"
    choices: dict[str, str] = Field(min_length=1, max_length=MAX_NODES)

    @field_validator("choices")
    @classmethod
    def validate_choices(cls, choices: dict[str, str]) -> dict[str, str]:
        return _validate_enum_choices(choices)


class IntValueSchema(DagModel):
    type: Literal["int"] = "int"


SlotValueSchema = Annotated[
    BooleanValueSchema | EnumValueSchema | IntValueSchema,
    Field(discriminator="type"),
]

SortKind = Literal["kleene", "bool", "int", "enum"]


class SmtEnumSpec(DagModel):
    unknown_variant: str = Field(min_length=1)
    choices: dict[str, str] = Field(min_length=1, max_length=MAX_NODES)

    @field_validator("choices")
    @classmethod
    def validate_choices(cls, choices: dict[str, str]) -> dict[str, str]:
        return _validate_enum_choices(choices)


class SmtVariableSpec(DagModel):
    name: str = Field(pattern=_SLOT_NAME_PATTERN)
    sort: str = Field(min_length=1)
    sort_kind: SortKind
    provider: SlotProvider
    value_schema: SlotValueSchema
    node_id: int = Field(gt=0, strict=True)

    @property
    def slot_name(self) -> str:
        return self.name

    @property
    def slot_provider(self) -> SlotProvider:
        return self.provider


class SmtDefineSpec(DagModel):
    name: str = Field(pattern=_SLOT_NAME_PATTERN)
    params: list[tuple[str, str]] = Field(default_factory=list)
    return_sort: str = Field(min_length=1)
    body: str = Field(min_length=1)


class SmtAssertionSpec(DagModel):
    rule_id: str = Field(pattern=_SLOT_NAME_PATTERN)
    expr: str = Field(min_length=1)
    slot_name: str = Field(pattern=_SLOT_NAME_PATTERN)
    resolves_var: str | None = None
    provider: SlotProvider
    value_schema: SlotValueSchema = Field(default_factory=BooleanValueSchema)
    node_id: int = Field(gt=0, strict=True)
    referenced_vars: list[str] = Field(default_factory=list)


class GeneralNode(DagModel):
    id: int = Field(gt=0, strict=True)
    predecessors: list[int] = Field(default_factory=list, max_length=MAX_NODES)
    node_type: Literal["GeneralNode"] = "GeneralNode"
    slot_name: str = Field(pattern=_SLOT_NAME_PATTERN)
    slot_provider: SlotProvider
    value_schema: SlotValueSchema = Field(default_factory=BooleanValueSchema)
    sort_kind: SortKind | None = None

    @model_validator(mode="after")
    def _ensure_sort_kind(self) -> GeneralNode:
        if self.sort_kind is None:
            if isinstance(self.value_schema, EnumValueSchema):
                self.sort_kind = "enum"
            elif isinstance(self.value_schema, IntValueSchema):
                self.sort_kind = "int"
            else:
                self.sort_kind = "kleene"
        return self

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
        elif isinstance(provider, StateProbe):
            description = f"Probe runtime state: {provider.probe}"
        else:
            description = f"Check the context: {provider.check_info}"
        if isinstance(self.value_schema, EnumValueSchema):
            description += "\nAllowed values: " + "; ".join(
                f"{label}: {meaning}" for label, meaning in self.value_schema.choices.items()
            )
        return description


# Retained for import compatibility with downstream runtime modules prior to #5 migration.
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
    id: int = Field(gt=0, strict=True)
    predecessors: list[int] = Field(min_length=1, max_length=MAX_NODES)
    node_type: Literal["AllOfNode"] = "AllOfNode"
    slot_name: str = Field(pattern=_SLOT_NAME_PATTERN)


class AnyOfNode(DagModel):
    id: int = Field(gt=0, strict=True)
    predecessors: list[int] = Field(min_length=1, max_length=MAX_NODES)
    node_type: Literal["AnyOfNode"] = "AnyOfNode"
    slot_name: str = Field(pattern=_SLOT_NAME_PATTERN)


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
    """Compiled SMT-LIB 2.6 Experience IR with a 1-based GeneralNode view."""

    version: Literal[1] = 1
    format: Literal["smt2"] = "smt2"
    applicability: str = ""
    smt_source: str = ""
    enums: dict[str, SmtEnumSpec] = Field(default_factory=dict)
    variables: list[SmtVariableSpec] = Field(default_factory=list, max_length=MAX_NODES)
    defines: list[SmtDefineSpec] = Field(default_factory=list, max_length=MAX_NODES)
    assertions: list[SmtAssertionSpec] = Field(default_factory=list, max_length=MAX_NODES)
    nodes: dict[int, GeneralNode] = Field(default_factory=dict, max_length=MAX_NODES)
    refuted: dict[str, str] = Field(default_factory=dict)
    _ir_verified: bool = PrivateAttr(default=False)

    def set_applicability(self, applicability: str) -> None:
        if not isinstance(applicability, str) or not applicability.strip():
            raise ValueError("applicability must be a non-empty string")
        self.applicability = applicability

    def successors(self, node_id: int) -> list[int]:
        return sorted(key for key, node in self.nodes.items() if node_id in node.predecessors)

    def normalize_branch_edges(self) -> None:
        return None

    def action_slots(self) -> dict[str, tuple[SlotProvider, SlotValueSchema]]:
        """Return exposed action slots: explicit :tell/:ask_action/:call_action and gated :ask/:call."""
        slots: dict[str, tuple[SlotProvider, SlotValueSchema]] = {}
        for assertion in self.assertions:
            slots.setdefault(assertion.slot_name, (assertion.provider, assertion.value_schema))
        return slots

    def validate_graph(self) -> None:
        from openviking.session.memory.experience.smt import validate_smt_dag

        validate_smt_dag(self)

    def to_content(self) -> str:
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
        dag.validate_graph()
        return dag


class DagTriggerCondition(DagModel):
    """One predicate in an action's minimal causal core; the list is conjunctive."""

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
    slot_value: StrictBool | StrictInt | StrictStr
    evidence_refs: list[str] = Field(default_factory=list, max_length=64)


class DagInstance(DagModel):
    """One task's state evaluated against the compiled SMT-LIB 2.6 specification via Z3."""

    instance_id: str = "default"
    experience_uri: str
    dag: Dag
    slot_values: dict[str, StrictBool | StrictInt | StrictStr] = Field(default_factory=dict)
    slot_evidence: dict[str, list[str]] = Field(default_factory=dict)
    executed_nodes: list[int] = Field(default_factory=list)
    current_nodes: list[int] = Field(default_factory=list)
    completed_nodes: list[DagCompletedNode] = Field(default_factory=list)
    state: Literal["pending", "running", "completed"] = "pending"

    def merge_slot_values(
        self,
        values: Mapping[str, bool | int | str | None],
        slot_evidence: Mapping[str, list[str]] | None = None,
    ) -> None:
        by_slot = {node.slot_name: node for node in self.dag.nodes.values()}
        for name, value in values.items():
            node = by_slot.get(name)
            if node is None:
                raise ValueError(f"Unknown slot: {name}")
            if value is None:
                continue
            if isinstance(node.value_schema, EnumValueSchema):
                valid = type(value) is str and value in node.value_schema.choices
            elif isinstance(node.value_schema, IntValueSchema):
                valid = type(value) is int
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
        from openviking.session.memory.experience.smt import advance_smt_instance

        self.dag.validate_graph()
        self.merge_slot_values(self.slot_values)
        return advance_smt_instance(self)

    def trigger_conditions(self, node_id: int) -> list[DagTriggerCondition]:
        from openviking.session.memory.experience.smt import smt_trigger_conditions

        self.dag.validate_graph()
        self.merge_slot_values(self.slot_values)
        return smt_trigger_conditions(self, node_id)
