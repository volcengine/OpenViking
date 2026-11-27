# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
"""Interpret the restricted object-reference DAG source without executing it."""

from __future__ import annotations

import ast
import io
import tokenize
from dataclasses import dataclass, field
from typing import Any

from openviking.session.memory.experience.dag import (
    DEFAULT_BRANCH_CHOICE,
    MAX_CONTENT_BYTES,
    AllOfNode,
    AnyOfNode,
    AskUser,
    BooleanValueSchema,
    CallTool,
    Check,
    ConditionalBranch,
    Dag,
    EnumValueSchema,
    GeneralNode,
    IfElseBranch,
    SlotValueSchema,
    TellAgent,
)
from openviking.telemetry import tracer

_NODE_FACTORIES = {"ask", "call", "check", "tell", "all_of", "any_of"}
_RELATION_METHODS = {"if_true", "if_false", "case", "default"}
_CONTROL_PLANE_TOOLS = {
    "ask_for_advice",
    "search_advice",
    "search_exp",
    "search_experience",
    "read_experience",
}


@dataclass(slots=True)
class _NodeDraft:
    provider: Any
    value_schema: SlotValueSchema = field(default_factory=BooleanValueSchema)
    relation_kind: str = "general"
    targets: list[tuple[str | None, _NodeDraft]] = field(default_factory=list)
    name: str | None = None


@dataclass(slots=True)
class _Workflow:
    applicability: str
    nodes: list[_NodeDraft] = field(default_factory=list)

    def bind(self, name: str, draft: _NodeDraft) -> _NodeDraft:
        if draft.name is not None:
            raise ValueError("A node must be assigned exactly once")
        draft.name = name
        self.nodes.append(draft)
        return draft

    def build(self) -> Dag:
        if not self.nodes:
            raise ValueError("Experience DAG must contain at least one node")
        ids = {draft.name: index for index, draft in enumerate(self.nodes, start=1)}
        predecessors = {draft.name: [] for draft in self.nodes}
        for source in self.nodes:
            if isinstance(source.value_schema, EnumValueSchema) and (
                any(label is None for label, _ in source.targets)
                and any(label not in {None, DEFAULT_BRANCH_CHOICE} for label, _ in source.targets)
            ):
                raise ValueError("Use all_of/any_of on selected enum path nodes, not the selector")
            seen_edges: set[tuple[str, int]] = set()
            for label, target in source.targets:
                if target.name is None:
                    raise ValueError("Every referenced node must be assigned first")
                # A join's implicit input and an explicit branch must not duplicate an edge.
                branch = label or (
                    "true"
                    if isinstance(source.value_schema, BooleanValueSchema)
                    else DEFAULT_BRANCH_CHOICE
                )
                edge = (branch, ids[target.name])
                if edge in seen_edges:
                    raise ValueError(f"Duplicate {branch} target on {source.name}: {target.name}")
                seen_edges.add(edge)
                if ids[source.name] not in predecessors[target.name]:
                    predecessors[target.name].append(ids[source.name])

        nodes = {}
        for draft in self.nodes:
            if draft.name is None:
                raise ValueError("Every node must have a source variable name")
            node_id = ids[draft.name]
            common = {
                "id": node_id,
                "predecessors": predecessors[draft.name],
                "slot_name": draft.name,
            }
            if draft.relation_kind in {"all", "any"}:
                join_type = AllOfNode if draft.relation_kind == "all" else AnyOfNode
                nodes[node_id] = join_type(**common)
                continue
            common["slot_provider"] = draft.provider
            common["value_schema"] = draft.value_schema
            if not draft.targets or isinstance(draft.provider, TellAgent):
                nodes[node_id] = GeneralNode(**common)
                continue
            targets: dict[str, list[int]] = {}
            for label, target in draft.targets:
                # Joins add positive Boolean / known-enum input edges internally.
                label = label or (
                    "true"
                    if isinstance(draft.value_schema, BooleanValueSchema)
                    else DEFAULT_BRANCH_CHOICE
                )
                targets.setdefault(label, []).append(ids[target.name])
            if isinstance(draft.value_schema, BooleanValueSchema):
                nodes[node_id] = IfElseBranch(
                    **common,
                    true_branch=targets.get("true", []),
                    false_branch=targets.get("false", []),
                )
            else:
                nodes[node_id] = ConditionalBranch(
                    **common,
                    branch_mapping={
                        label: targets
                        for label, targets in targets.items()
                        if label != DEFAULT_BRANCH_CHOICE
                    },
                    default_branch=targets.get(DEFAULT_BRANCH_CHOICE, []),
                )
        dag = Dag(applicability=self.applicability, nodes=nodes)
        dag.normalize_branch_edges()
        dag.validate_graph()
        return dag


def compile_dag(source: str) -> str:
    """Compile a complete persisted source program to internal DAG JSON."""
    return _compile_source(_normalize_source(source)).to_content()


def normalize_dag_source(source: str, _base_source: str | None = None) -> str:
    """Validate a complete standalone source program and retain that source verbatim."""
    if _base_source is not None:
        raise ValueError("Experience updates must be complete standalone DAG source")
    source = _normalize_source(source)
    try:
        _compile_source(source)
    except ValueError:
        repaired = _split_glued_statements(source)
        if repaired is None:
            raise
        _compile_source(repaired)
        # Count this fallback: frequent hits mean the editing prompt still drops newlines.
        tracer.info(
            "[dag_gate] restored lost line terminators: "
            f"count={repaired.count(chr(10)) - source.count(chr(10))}"
        )
        return repaired
    return source


def _split_glued_statements(source: str) -> str | None:
    """Restore newlines lost when a whole-line overwrite omitted its line terminator.

    A dropped terminator glues `...)` to the next line's statement (`)name = ...` or
    `)name.if_true(...)`). Only the reported syntax-error line is split, only where the
    tokenizer sees `)` directly followed by a name (never inside strings), and the caller
    still requires the whole result to compile.
    """
    # ponytail: heuristic for this one known failure shape; other syntax errors stay errors.
    for _ in range(64):
        try:
            ast.parse(source)
            return source
        except SyntaxError as exc:
            lineno = exc.lineno
        except RecursionError:
            return None
        if not lineno:
            return None
        lines = source.splitlines(keepends=True)
        offset = sum(len(line) for line in lines[: lineno - 1])
        cut = None
        try:
            tokens = list(tokenize.generate_tokens(io.StringIO(source).readline))
        except (tokenize.TokenError, SyntaxError, IndentationError):
            return None
        for left, right in zip(tokens, tokens[1:], strict=False):
            if (
                left.type == tokenize.OP
                and left.string == ")"
                and right.type == tokenize.NAME
                and left.end == right.start
                and left.end[0] == lineno
            ):
                cut = offset + left.end[1]
                break
        if cut is None:
            return None
        # Reuse the glued line's own terminator, or its predecessor's at an unterminated EOF.
        nearby = (
            lines[lineno - 1]
            if lines[lineno - 1].endswith("\n")
            else lines[lineno - 2 : lineno - 1]
        )
        newline = "\r\n" if "".join(nearby).endswith("\r\n") else "\n"
        source = source[:cut] + newline + source[cut:]
    return None


def _normalize_source(source: str) -> str:
    if not isinstance(source, str) or len(source.encode("utf-8")) > MAX_CONTENT_BYTES:
        raise ValueError("DAG source must be a string of at most 256 KiB")
    source = source.strip()
    if source.startswith("```python\n") and source.endswith("```"):
        source = source[len("```python\n") : -3].strip()
    return source


def _compile_source(source: str) -> Dag:
    try:
        tree = ast.parse(source)
    except SyntaxError as exc:
        # Show the offending line: a bare line number cannot reveal two glued statements.
        line = (exc.text or "").rstrip("\r\n")
        if len(line) > 240 and exc.offset:
            start = max(0, exc.offset - 160)
            line = ("..." if start else "") + line[start : exc.offset + 80] + "..."
        raise ValueError(
            f"Invalid DAG source: {exc}" + (f"; line text: {line}" if line else "")
        ) from exc
    except RecursionError as exc:
        raise ValueError(f"Invalid DAG source: {exc}") from exc
    if not tree.body or sum(1 for _ in ast.walk(tree)) > 12000:
        raise ValueError("DAG source is empty or too complex")

    workflow: _Workflow | None = None
    values: dict[str, _NodeDraft | _Workflow] = {}

    def literal(node: ast.AST, depth: int = 0) -> Any:
        if depth > 32:
            raise ValueError("DAG expression is too deeply nested")
        if isinstance(node, ast.Constant) and type(node.value) in (str, int, bool, type(None)):
            return node.value
        if isinstance(node, ast.List):
            return [literal(item, depth + 1) for item in node.elts]
        if isinstance(node, ast.Dict):
            if any(key is None for key in node.keys):
                raise ValueError("Dictionary unpacking is not supported")
            keys = [literal(key, depth + 1) for key in node.keys]
            if any(type(key) not in (str, int) for key in keys) or len(set(keys)) != len(keys):
                raise ValueError("Dictionary keys must be distinct strings or integers")
            return dict(
                zip(keys, [literal(value, depth + 1) for value in node.values], strict=True)
            )
        if isinstance(node, ast.Name) and node.id in values:
            return values[node.id]
        raise ValueError(f"Unsupported DAG expression: {type(node).__name__}")

    def call_factory(node: ast.Call) -> _Workflow | _NodeDraft:
        if not isinstance(node.func, ast.Name):
            raise ValueError("DAG factories require a supported factory name")
        name = node.func.id
        allowed = {"choices"} if name in {"check", "ask", "call"} else set()
        if name == "call":
            allowed.add("result")
        keywords = {}
        for keyword in node.keywords:
            if keyword.arg not in allowed or keyword.arg in keywords:
                raise ValueError(f"Unsupported or repeated {name} keyword: {keyword.arg}")
            keywords[keyword.arg] = literal(keyword.value)
        schema = (
            EnumValueSchema(choices=keywords["choices"])
            if "choices" in keywords
            else BooleanValueSchema()
        )
        args = [literal(arg) for arg in node.args]
        if name == "workflow":
            if len(args) != 1 or not isinstance(args[0], str):
                raise ValueError("workflow requires one applicability string")
            return _Workflow(applicability=args[0])
        if name in {"all_of", "any_of"}:
            if not args or not all(isinstance(arg, _NodeDraft) for arg in args):
                raise ValueError(f"{name} requires one or more node variables")
            if len({id(arg) for arg in args}) != len(args):
                raise ValueError(f"{name} inputs must be distinct")
            result = _NodeDraft(provider=None, relation_kind=name.removesuffix("_of"))
            for arg in args:
                arg.targets.append((None, result))
            return result
        if name == "ask":
            if len(args) != 1 or not isinstance(args[0], str):
                raise ValueError("ask requires one question string")
            return _NodeDraft(provider=AskUser(question=args[0]), value_schema=schema)
        if name == "call":
            if not 1 <= len(args) <= 2 or not all(isinstance(value, str) for value in args):
                raise ValueError(
                    "call requires tool_name and optional parameter suggestion strings"
                )
            if args[0] in _CONTROL_PLANE_TOOLS:
                raise ValueError(f"{args[0]} is a memory control-plane operation, not a DAG action")
            result = keywords.get("result")
            if not isinstance(result, str) or not result.strip():
                raise ValueError(
                    "call requires result= with a question about successful tool results"
                )
            return _NodeDraft(
                provider=CallTool(
                    tool_name=args[0],
                    param_suggest=args[1] if len(args) == 2 else "",
                    result_question=result,
                ),
                value_schema=schema,
            )
        if name == "check":
            if len(args) != 1 or not isinstance(args[0], str):
                raise ValueError("check requires one condition string")
            return _NodeDraft(provider=Check(check_info=args[0]), value_schema=schema)
        if name == "tell":
            if len(args) != 1 or not isinstance(args[0], str):
                raise ValueError("tell requires one instruction string")
            return _NodeDraft(provider=TellAgent(instruction=args[0]))
        raise ValueError(f"Unsupported DAG factory: {name}")

    def relation(node: ast.Call) -> None:
        if not isinstance(node.func, ast.Attribute) or not isinstance(node.func.value, ast.Name):
            raise ValueError("Only node relation methods are allowed")
        source = values.get(node.func.value.id)
        method = node.func.attr
        if method == "then":
            raise ValueError(
                ".then() is removed; use if_true/if_false for boolean values, "
                "case/default for enum values, or if_true after all_of/any_of/tell"
            )
        if not isinstance(source, _NodeDraft) or method not in _RELATION_METHODS or node.keywords:
            raise ValueError("Unsupported DAG relation")
        args = [literal(arg) for arg in node.args]
        deterministic = source.relation_kind in {"all", "any"} or isinstance(
            source.provider, TellAgent
        )
        if deterministic and method != "if_true":
            raise ValueError("all_of, any_of and tell support only deterministic if_true exits")
        if method in {"if_true", "if_false"}:
            if not isinstance(source.value_schema, BooleanValueSchema):
                raise ValueError("if_true/if_false require a boolean value schema")
            label, targets = ("true" if method == "if_true" else "false"), args
        elif method == "default":
            if not isinstance(source.value_schema, EnumValueSchema):
                raise ValueError("default requires an enum value schema")
            label, targets = DEFAULT_BRANCH_CHOICE, args
        else:
            if not isinstance(source.value_schema, EnumValueSchema) or len(args) < 2:
                raise ValueError("case requires an enum node, label and target node(s)")
            label, targets = args[0], args[1:]
            if not isinstance(label, str) or label not in source.value_schema.choices:
                raise ValueError(f"Undeclared enum branch label: {label}")
        if not targets or not all(isinstance(target, _NodeDraft) for target in targets):
            raise ValueError(f"{method} requires one or more target node variables")
        if len({id(target) for target in targets}) != len(targets):
            raise ValueError(f"Duplicate {method} target")
        for target in targets:
            if any(
                old_label == label and old_target is target
                for old_label, old_target in source.targets
            ):
                raise ValueError(f"Duplicate {method} target")
        source.targets.extend((label, target) for target in targets)

    for statement in tree.body:
        try:
            if isinstance(statement, ast.Assign):
                if len(statement.targets) != 1 or not isinstance(statement.targets[0], ast.Name):
                    raise ValueError("Only simple variable assignments are allowed")
                name = statement.targets[0].id
                if name.startswith("_") or name in values:
                    raise ValueError(f"Reserved or repeated variable: {name}")
                if not isinstance(statement.value, ast.Call):
                    raise ValueError("Assignments must call workflow or a node factory")
                result = call_factory(statement.value)
                if name == "dag":
                    if not isinstance(result, _Workflow) or workflow is not None:
                        raise ValueError("Source must begin with dag = workflow(...)")
                    workflow = result
                    values[name] = result
                else:
                    if workflow is None or not isinstance(result, _NodeDraft):
                        raise ValueError("Declare dag = workflow(...) before node variables")
                    values[name] = workflow.bind(name, result)
            elif isinstance(statement, ast.Expr) and isinstance(statement.value, ast.Call):
                relation(statement.value)
            else:
                raise ValueError("Only node declarations and relation calls are allowed")
        except (ValueError, TypeError) as exc:
            raise ValueError(f"DAG source line {statement.lineno}: {exc}") from exc
    if workflow is None:
        raise ValueError("DAG source must begin with dag = workflow(...)")
    return workflow.build()
