# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Pure SMT-LIB 2.6 compiler, formal non-vacuity gate, and Z3 solving kernel."""

from __future__ import annotations

import hashlib
import json
import re
from dataclasses import dataclass
from functools import lru_cache
from typing import Any

import z3

from openviking.session.memory.experience.dag import (
    MAX_CONTENT_BYTES,
    MAX_NODES,
    AskUser,
    BooleanValueSchema,
    CallTool,
    Check,
    Dag,
    DagAction,
    DagCompletedNode,
    DagInstance,
    DagTriggerCondition,
    EnumValueSchema,
    GeneralNode,
    IntValueSchema,
    SlotProvider,
    SlotValueSchema,
    SmtAssertionSpec,
    SmtDefineSpec,
    SmtEnumSpec,
    SmtVariableSpec,
    SortKind,
    StateProbe,
    TellAgent,
)

MAX_SMT_TOKENS = 20_000
MAX_SMT_DEPTH = 64
Z3_TIMEOUT_MS = 2_000

CONTROL_PLANE_TOOLS = frozenset(
    {
        "ask_for_advice",
        "search_advice",
        "search_exp",
        "search_experience",
        "read_experience",
    }
)

_ALLOWED_TOP_COMMANDS = frozenset(
    {
        "set-logic",
        "set-option",
        "set-info",
        "declare-datatypes",
        "declare-const",
        "define-fun",
        "assert",
    }
)

_FORBIDDEN_SYMBOLS = frozenset(
    {
        "check-sat",
        "check-sat-assuming",
        "get-model",
        "get-value",
        "get-unsat-core",
        "get-unsat-assumptions",
        "get-proof",
        "get-assertions",
        "get-assignment",
        "get-info",
        "get-option",
        "echo",
        "eval",
        "exit",
        "reset",
        "reset-assertions",
        "push",
        "pop",
        "define-fun-rec",
        "define-funs-rec",
        "declare-fun",
        "declare-sort",
        "define-sort",
        "forall",
        "exists",
    }
)

_ALLOWED_OPTIONS: dict[str, frozenset[str]] = {
    ":produce-models": frozenset({"true", "false"}),
    ":produce-unsat-cores": frozenset({"true", "false"}),
}


class _SmtLimitError(ValueError):
    """Raised when SMT-LIB source exceeds lexical token or nesting depth limits."""

_IDENT_RE = re.compile(r"^[A-Za-z][A-Za-z0-9_]*$")
_SMT_SYMBOL_RE = re.compile(r"^[A-Za-z0-9~!@$%^&*_\-+=<>.?/]+$")
_NUMERAL_RE = re.compile(r"^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?$")


@dataclass(frozen=True, slots=True)
class _StrLit:
    value: str


SExpr = str | _StrLit | list["SExpr"]


@dataclass(frozen=True, slots=True)
class _ParsedSmtProgram:
    canonical_source: str
    dag: Dag
    has_kleene: bool
    has_ack_decl: bool
    header_commands: tuple[str, ...]
    domain_exprs: tuple[SExpr, ...]
    assertion_exprs: tuple[SExpr, ...]
    define_exprs: tuple[tuple[str, tuple[tuple[str, str], ...], str, SExpr], ...]


def _unique_json_pairs(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
    out: dict[str, Any] = {}
    for key, value in pairs:
        if key in out:
            raise ValueError(f"Duplicate JSON key in SMT metadata: {key!r}")
        out[key] = value
    return out


def _loads_json_dict(raw: str, *, context: str) -> dict[str, Any]:
    try:
        parsed = json.loads(raw, object_pairs_hook=_unique_json_pairs)
    except ValueError as exc:
        raise ValueError(f"Invalid JSON in {context}: {exc}") from exc
    if not isinstance(parsed, dict):
        raise ValueError(f"Expected JSON object in {context}")
    return parsed


def _parse_call_provider(raw: str, *, context: str) -> CallTool:
    payload = _loads_json_dict(raw, context=context)
    extra = set(payload) - {"tool_name", "param_suggest", "result_question"}
    if extra:
        raise ValueError(f"Unsupported keys in {context}: {sorted(extra)}")
    tool_name = payload.get("tool_name")
    param_suggest = payload.get("param_suggest", "")
    result_question = payload.get("result_question")
    if not isinstance(tool_name, str) or not tool_name.strip():
        raise ValueError(f"{context} requires a non-empty string 'tool_name'")
    if tool_name in CONTROL_PLANE_TOOLS:
        raise ValueError(f"{tool_name} is a memory control-plane operation, not a DAG action")
    if not isinstance(param_suggest, str):
        raise ValueError(f"{context} 'param_suggest' must be a string")
    if not isinstance(result_question, str) or not result_question.strip():
        raise ValueError(f"{context} requires a non-empty string 'result_question'")
    return CallTool(
        tool_name=tool_name,
        param_suggest=param_suggest,
        result_question=result_question,
    )


def _rewrite_c_escaped_quotes_in_strings(src: str) -> str:
    """Canonicalize C-style `\\"` inside string literals to SMT-LIB 2.6 `""`."""
    out: list[str] = []
    i, n = 0, len(src)
    while i < n:
        ch = src[i]
        if ch == ";":
            j = src.find("\n", i)
            if j == -1:
                out.append(src[i:])
                break
            out.append(src[i : j + 1])
            i = j + 1
        elif ch == "|":
            j = src.find("|", i + 1)
            if j == -1:
                return src
            out.append(src[i : j + 1])
            i = j + 1
        elif ch == '"':
            out.append('"')
            i += 1
            while i < n:
                c = src[i]
                if c == "\\" and i + 1 < n:
                    nxt = src[i + 1]
                    if nxt == '"':
                        out.append('""')
                        i += 2
                        continue
                    if nxt == "\\":
                        out.append("\\")
                        i += 2
                        continue
                if c == '"':
                    if i + 1 < n and src[i + 1] == '"':
                        out.append('""')
                        i += 2
                        continue
                    out.append('"')
                    i += 1
                    break
                out.append(c)
                i += 1
        else:
            out.append(ch)
            i += 1
    return "".join(out)


def _normalize_raw_source(source: str) -> str:
    if not isinstance(source, str) or len(source.encode("utf-8")) > MAX_CONTENT_BYTES:
        raise ValueError("SMT source must be a string of at most 256 KiB")
    text = source.strip()
    for fence in ("```smt2\n", "```smt\n"):
        if text.startswith(fence) and text.endswith("```"):
            text = text[len(fence) : -3].strip()
            break
    if not text:
        raise ValueError("SMT source must not be empty")
    if '\\"' in text:
        try:
            _parse_sexprs(text)
        except _SmtLimitError:
            raise
        except ValueError:
            text = _rewrite_c_escaped_quotes_in_strings(text)
    if len(text.encode("utf-8")) > MAX_CONTENT_BYTES:
        raise ValueError("SMT source must be a string of at most 256 KiB")
    return text


def _decode_smt_string(inner: str) -> str:
    out: list[str] = []
    i, n = 0, len(inner)
    while i < n:
        ch = inner[i]
        if ch == '"' and i + 1 < n and inner[i + 1] == '"':
            out.append('"')
            i += 2
        elif inner[i : i + 3] == "\\u{":
            end = inner.find("}", i + 3)
            if end != -1 and 1 <= end - (i + 3) <= 5:
                try:
                    out.append(chr(int(inner[i + 3 : end], 16)))
                    i = end + 1
                    continue
                except ValueError:
                    pass
            out.append(ch)
            i += 1
        else:
            out.append(ch)
            i += 1
    return "".join(out)


def _encode_smt_string(value: str) -> str:
    return '"' + value.replace('"', '""') + '"'


def _render_sexpr(expr: SExpr) -> str:
    if isinstance(expr, _StrLit):
        return _encode_smt_string(expr.value)
    if isinstance(expr, str):
        return expr
    return "(" + " ".join(_render_sexpr(item) for item in expr) + ")"


def _parse_sexprs(source: str) -> list[SExpr]:
    """Tokenize and parse SMT-LIB 2.6 S-expressions under strict token and depth limits."""
    tokens: list[str | _StrLit] = []
    i, n = 0, len(source)
    while i < n:
        ch = source[i]
        if ch in " \t\r\n":
            i += 1
            continue
        if ch == ";":
            j = source.find("\n", i)
            if j == -1:
                break
            i = j + 1
            continue
        if ch in "()":
            tokens.append(ch)
            i += 1
        elif ch == '"':
            start = i + 1
            i += 1
            closed = False
            while i < n:
                if source[i] == '"':
                    if i + 1 < n and source[i + 1] == '"':
                        i += 2
                        continue
                    inner = source[start:i]
                    i += 1
                    closed = True
                    tokens.append(_StrLit(_decode_smt_string(inner)))
                    break
                i += 1
            if not closed:
                raise ValueError("Unterminated string literal in SMT source")
        elif ch == "|":
            end = source.find("|", i + 1)
            if end == -1:
                raise ValueError("Unterminated quoted symbol in SMT source")
            body = source[i + 1 : end]
            if "\\" in body or not body:
                raise ValueError(f"Invalid quoted symbol |{body}| in SMT source")
            tokens.append(f"|{body}|")
            i = end + 1
        else:
            start = i
            while i < n and source[i] not in ' \t\r\n();"':
                if source[i] == "|":
                    raise ValueError("Unexpected '|' inside bare SMT token")
                i += 1
            atom = source[start:i]
            if atom.startswith(":"):
                if len(atom) < 2 or not _SMT_SYMBOL_RE.match(atom[1:]):
                    raise ValueError(f"Invalid SMT keyword {atom!r}")
            elif not (_NUMERAL_RE.match(atom) or _SMT_SYMBOL_RE.match(atom)):
                raise ValueError(f"Invalid SMT token {atom!r}")
            tokens.append(atom)
        if len(tokens) > MAX_SMT_TOKENS:
            raise _SmtLimitError(f"SMT source exceeds maximum token limit ({MAX_SMT_TOKENS})")

    stack: list[list[SExpr]] = [[]]
    for tok in tokens:
        if tok == "(":
            if len(stack) > MAX_SMT_DEPTH:
                raise _SmtLimitError(
                    f"SMT source exceeds maximum S-expression nesting depth ({MAX_SMT_DEPTH})"
                )
            new_list: list[SExpr] = []
            stack[-1].append(new_list)
            stack.append(new_list)
        elif tok == ")":
            if len(stack) == 1:
                raise ValueError("Unmatched ')' in SMT source")
            stack.pop()
        else:
            stack[-1].append(tok)
    if len(stack) != 1:
        raise ValueError("Unclosed '(' in SMT source")
    top = stack[0]
    if not top or any(not isinstance(item, list) or not item for item in top):
        raise ValueError("SMT source must consist of non-empty top-level S-expression commands")
    return top


def _validate_and_collect_refs(
    expr: SExpr,
    *,
    bound: frozenset[str],
    var_names: frozenset[str],
    define_deps: dict[str, set[str]],
    forbid_self: str | None = None,
) -> set[str]:
    """Check an expression for banned constructs and collect transitively referenced state vars."""
    if isinstance(expr, _StrLit):
        return set()
    if isinstance(expr, str):
        if expr in _FORBIDDEN_SYMBOLS:
            raise ValueError(f"Forbidden SMT construct {expr!r}")
        if forbid_self is not None and expr == forbid_self:
            raise ValueError(f"Recursive define-fun {forbid_self!r} is not allowed")
        if expr in bound:
            return set()
        if expr in var_names:
            return {expr}
        if expr in define_deps:
            return set(define_deps[expr])
        return set()

    if not expr:
        raise ValueError("Empty S-expression () is not allowed in SMT formulas")
    head = expr[0]
    if isinstance(head, str):
        if head in _FORBIDDEN_SYMBOLS:
            raise ValueError(f"Forbidden SMT construct {head!r}")
        if head == "!":
            raise ValueError("Nested (! ... :named ...) annotations are only allowed at top-level assert")
        if head == "let":
            if len(expr) != 3 or not isinstance(expr[1], list) or not expr[1]:
                raise ValueError("Malformed (let ((var val) ...) body) expression")
            refs: set[str] = set()
            local_names: set[str] = set()
            for binding in expr[1]:
                if (
                    not isinstance(binding, list)
                    or len(binding) != 2
                    or not isinstance(binding[0], str)
                    or binding[0].startswith(":")
                ):
                    raise ValueError("Malformed let binding in SMT expression")
                bname = binding[0]
                if bname in local_names or bname == "_ack" or bname.startswith("__"):
                    raise ValueError(f"Invalid or duplicate let binding variable {bname!r}")
                local_names.add(bname)
                refs |= _validate_and_collect_refs(
                    binding[1],
                    bound=bound,
                    var_names=var_names,
                    define_deps=define_deps,
                    forbid_self=forbid_self,
                )
            refs |= _validate_and_collect_refs(
                expr[2],
                bound=bound | local_names,
                var_names=var_names,
                define_deps=define_deps,
                forbid_self=forbid_self,
            )
            return refs

    refs = set()
    for sub in expr:
        refs |= _validate_and_collect_refs(
            sub,
            bound=bound,
            var_names=var_names,
            define_deps=define_deps,
            forbid_self=forbid_self,
        )
    return refs


def _contains_symbol(expr: SExpr, symbol: str, bound: frozenset[str] = frozenset()) -> bool:
    if isinstance(expr, _StrLit):
        return False
    if isinstance(expr, str):
        return expr == symbol and expr not in bound
    if expr and expr[0] == "let" and len(expr) == 3 and isinstance(expr[1], list):
        if any(
            isinstance(b, list) and len(b) == 2 and _contains_symbol(b[1], symbol, bound)
            for b in expr[1]
        ):
            return True
        locals_ = frozenset(
            b[0] for b in expr[1] if isinstance(b, list) and len(b) == 2 and isinstance(b[0], str)
        )
        return _contains_symbol(expr[2], symbol, bound | locals_)
    return any(_contains_symbol(sub, symbol, bound) for sub in expr)


def _match_auto_resolves(
    expr: SExpr,
    variables_by_name: dict[str, SmtVariableSpec],
    enums: dict[str, SmtEnumSpec],
) -> str | None:
    """Detect `(not (= <var> <UnknownCtor>))` or `(=> <pre> (not (= <var> <UnknownCtor>)))`."""
    target = expr
    if isinstance(expr, list) and len(expr) >= 3 and expr[0] in ("=>", "implies"):
        target = expr[-1]

    pair: tuple[SExpr, SExpr] | None = None
    if (
        isinstance(target, list)
        and len(target) == 2
        and target[0] == "not"
        and isinstance(target[1], list)
        and len(target[1]) == 3
        and target[1][0] == "="
    ):
        pair = (target[1][1], target[1][2])
    elif isinstance(target, list) and len(target) == 3 and target[0] == "distinct":
        pair = (target[1], target[2])

    if pair is None:
        return None
    lhs, rhs = pair
    if not isinstance(lhs, str) or not isinstance(rhs, str):
        return None

    for cand_var, cand_unk in ((lhs, rhs), (rhs, lhs)):
        var_spec = variables_by_name.get(cand_var)
        if var_spec is None or not isinstance(var_spec.provider, (AskUser, CallTool)):
            continue
        expected_unk: str | None = None
        if var_spec.sort_kind == "kleene":
            expected_unk = "KUnknown"
        elif var_spec.sort_kind == "enum":
            expected_unk = enums[var_spec.sort].unknown_variant
        if expected_unk is not None and cand_unk == expected_unk:
            return cand_var
    return None


@lru_cache(maxsize=256)
def _parse_and_verify_smt(canonical_source: str) -> _ParsedSmtProgram:
    commands = _parse_sexprs(canonical_source)

    applicabilities: list[str] = []
    raw_choices: dict[str, str] = {}
    raw_var_groundings: dict[str, tuple[str, str]] = {}
    raw_rule_actions: dict[str, tuple[str, str]] = {}
    raw_refuted: dict[str, str] = {}

    declared_datatypes: dict[str, list[str]] = {}
    all_symbols: set[str] = set()
    has_ack_decl = False
    has_set_logic = False
    raw_vars: list[tuple[str, str]] = []
    raw_defines: list[tuple[str, list[tuple[str, str]], str, SExpr]] = []
    domain_exprs: list[SExpr] = []
    named_asserts: list[tuple[str, SExpr]] = []
    header_commands: list[str] = []

    def reserve_symbol(sym: str, kind: str) -> None:
        if sym in _FORBIDDEN_SYMBOLS or sym in ("Bool", "Int", "Real", "String", "true", "false"):
            raise ValueError(f"Reserved SMT symbol cannot be declared as {kind}: {sym!r}")
        if sym.startswith("__"):
            raise ValueError(f"Identifier {sym!r} uses reserved '__' prefix")
        if sym in all_symbols:
            raise ValueError(f"Duplicate SMT symbol declaration: {sym!r}")
        all_symbols.add(sym)

    for cmd_sexpr in commands:
        assert isinstance(cmd_sexpr, list) and cmd_sexpr
        cmd = cmd_sexpr[0]
        if not isinstance(cmd, str) or cmd not in _ALLOWED_TOP_COMMANDS:
            raise ValueError(f"Unsupported or forbidden top-level SMT command: {cmd!r}")

        if cmd == "set-logic":
            if (
                has_set_logic
                or len(cmd_sexpr) != 2
                or not isinstance(cmd_sexpr[1], str)
                or not _IDENT_RE.match(cmd_sexpr[1])
            ):
                raise ValueError("Expected at most one (set-logic <LOGIC>) command")
            has_set_logic = True
            header_commands.append(_render_sexpr(cmd_sexpr))

        elif cmd == "set-option":
            if (
                len(cmd_sexpr) != 3
                or not isinstance(cmd_sexpr[1], str)
                or not cmd_sexpr[1].startswith(":")
                or not isinstance(cmd_sexpr[2], str)
            ):
                raise ValueError("Malformed (set-option :<option> <value>) command")
            allowed_vals = _ALLOWED_OPTIONS.get(cmd_sexpr[1])
            if allowed_vals is None or cmd_sexpr[2] not in allowed_vals:
                raise ValueError(
                    f"Unsupported or forbidden SMT option: {cmd_sexpr[1]} {cmd_sexpr[2]}"
                )

        elif cmd == "set-info":
            if (
                len(cmd_sexpr) != 3
                or not isinstance(cmd_sexpr[1], str)
                or not cmd_sexpr[1].startswith(":")
                or not isinstance(cmd_sexpr[2], _StrLit)
            ):
                raise ValueError("Expected (set-info :<keyword> \"<string>\")")
            kw = cmd_sexpr[1]
            val = cmd_sexpr[2].value
            if kw == ":applicability":
                applicabilities.append(val)
            elif kw.startswith(":choices-"):
                sort_name = kw.removeprefix(":choices-")
                if not sort_name or sort_name in raw_choices:
                    raise ValueError(f"Invalid or duplicate {kw} metadata")
                raw_choices[sort_name] = val
            elif kw.startswith((":check-", ":ask-", ":call-", ":probe-")):
                prefix, _, target_var = kw[1:].partition("-")
                if not target_var or target_var in raw_var_groundings:
                    raise ValueError(f"Invalid or duplicate grounding metadata {kw}")
                raw_var_groundings[target_var] = (prefix, val)
            elif kw.startswith((":tell-", ":ask_action-", ":call_action-", ":resolves-")):
                prefix, _, target_rule = kw[1:].partition("-")
                if not target_rule or target_rule in raw_rule_actions:
                    raise ValueError(f"Invalid or duplicate action metadata {kw}")
                raw_rule_actions[target_rule] = (prefix, val)
            elif kw.startswith(":refuted-"):
                name = kw.removeprefix(":refuted-")
                if not name or name in raw_refuted or not val.strip():
                    raise ValueError(f"Invalid or duplicate refuted metadata {kw}")
                raw_refuted[name] = val
            elif kw.startswith(":trace-"):
                pass  # ponytail: system-rendered footprint, regenerated from action_feedback
            else:
                raise ValueError(f"Unsupported set-info keyword: {kw}")

        elif cmd == "declare-datatypes":
            if (
                len(cmd_sexpr) != 3
                or not isinstance(cmd_sexpr[1], list)
                or not isinstance(cmd_sexpr[2], list)
                or not cmd_sexpr[1]
                or len(cmd_sexpr[1]) != len(cmd_sexpr[2])
            ):
                raise ValueError("Malformed (declare-datatypes ((<Sort> 0)) (((<Ctor>) ...)))")
            for sort_decl, ctor_group in zip(cmd_sexpr[1], cmd_sexpr[2], strict=True):
                if (
                    not isinstance(sort_decl, list)
                    or len(sort_decl) != 2
                    or not isinstance(sort_decl[0], str)
                    or sort_decl[1] != "0"
                ):
                    raise ValueError("Only arity-0 enum datatypes are supported in declare-datatypes")
                sort_name = sort_decl[0]
                if not _IDENT_RE.match(sort_name):
                    raise ValueError(f"Invalid datatype sort name {sort_name!r}")
                reserve_symbol(sort_name, "datatype")
                if not isinstance(ctor_group, list) or not ctor_group:
                    raise ValueError(f"Datatype {sort_name!r} must declare constructors")
                ctors: list[str] = []
                for ctor_item in ctor_group:
                    if isinstance(ctor_item, str):
                        cname = ctor_item
                    elif (
                        isinstance(ctor_item, list)
                        and len(ctor_item) == 1
                        and isinstance(ctor_item[0], str)
                    ):
                        cname = ctor_item[0]
                    else:
                        raise ValueError(
                            f"Datatype {sort_name!r} only supports nullary enum constructors"
                        )
                    if not _IDENT_RE.match(cname):
                        raise ValueError(f"Invalid constructor name {cname!r} in {sort_name!r}")
                    reserve_symbol(cname, "constructor")
                    ctors.append(cname)
                declared_datatypes[sort_name] = ctors
            header_commands.append(_render_sexpr(cmd_sexpr))

        elif cmd == "declare-const":
            if (
                len(cmd_sexpr) != 3
                or not isinstance(cmd_sexpr[1], str)
                or not isinstance(cmd_sexpr[2], str)
            ):
                raise ValueError("Expected (declare-const <name> <Sort>) with a scalar/enum sort")
            vname, vsort = cmd_sexpr[1], cmd_sexpr[2]
            if vname == "_ack":
                if vsort != "Bool":
                    raise ValueError("Reserved symbol _ack must be declared with sort Bool")
                if has_ack_decl:
                    raise ValueError("Duplicate declaration of _ack")
                has_ack_decl = True
                all_symbols.add("_ack")
            else:
                if not _IDENT_RE.match(vname):
                    raise ValueError(f"Invalid state variable name {vname!r}")
                reserve_symbol(vname, "variable")
                raw_vars.append((vname, vsort))
            header_commands.append(_render_sexpr(cmd_sexpr))

        elif cmd == "define-fun":
            if (
                len(cmd_sexpr) != 5
                or not isinstance(cmd_sexpr[1], str)
                or not isinstance(cmd_sexpr[2], list)
                or not isinstance(cmd_sexpr[3], str)
            ):
                raise ValueError("Malformed (define-fun <name> ((<p> <Sort>) ...) <RetSort> <body>)")
            fname, raw_params, ret_sort, body = (
                cmd_sexpr[1],
                cmd_sexpr[2],
                cmd_sexpr[3],
                cmd_sexpr[4],
            )
            if not _IDENT_RE.match(fname):
                raise ValueError(f"Invalid define-fun name {fname!r}")
            reserve_symbol(fname, "define-fun")
            params: list[tuple[str, str]] = []
            seen_params: set[str] = set()
            for p in raw_params:
                if (
                    not isinstance(p, list)
                    or len(p) != 2
                    or not isinstance(p[0], str)
                    or not isinstance(p[1], str)
                    or not _IDENT_RE.match(p[0])
                    or p[0] in seen_params
                ):
                    raise ValueError(f"Malformed parameter list in define-fun {fname!r}")
                seen_params.add(p[0])
                params.append((p[0], p[1]))
            raw_defines.append((fname, params, ret_sort, body))
            header_commands.append(_render_sexpr(cmd_sexpr))

        elif cmd == "assert":
            if len(cmd_sexpr) != 2:
                raise ValueError("Expected (assert <expr>) or (assert (! <expr> :named <rule_id>))")
            inner = cmd_sexpr[1]
            if isinstance(inner, list) and inner and inner[0] == "!":
                if (
                    len(inner) != 4
                    or inner[2] != ":named"
                    or not isinstance(inner[3], str)
                    or not _IDENT_RE.match(inner[3])
                ):
                    raise ValueError("Malformed named assertion; expected (assert (! <expr> :named <rule_id>))")
                rule_id = inner[3]
                reserve_symbol(rule_id, "named assertion")
                named_asserts.append((rule_id, inner[1]))
            else:
                domain_exprs.append(inner)

    if len(applicabilities) != 1 or not applicabilities[0].strip():
        raise ValueError("SMT source must declare exactly one non-empty (set-info :applicability \"...\")")
    applicability = applicabilities[0]

    if not named_asserts:
        raise ValueError("SMT source must contain at least one :named assertion")
    if len(raw_vars) + len(named_asserts) > MAX_NODES:
        raise ValueError(
            f"SMT source exceeds MAX_NODES ({MAX_NODES}): "
            f"{len(raw_vars)} variables + {len(named_asserts)} named assertions"
        )

    # Validate datatypes & :choices-<Sort>
    has_kleene = "Kleene" in declared_datatypes
    if has_kleene:
        if set(declared_datatypes["Kleene"]) != {"KTrue", "KFalse", "KUnknown"} or len(
            declared_datatypes["Kleene"]
        ) != 3:
            raise ValueError("Datatype Kleene must declare exact constructors (KTrue, KFalse, KUnknown)")
        if "Kleene" in raw_choices:
            raise ValueError(":choices-Kleene is not allowed; Kleene is the built-in 3-valued sort")

    enums: dict[str, SmtEnumSpec] = {}
    for sort_name, ctors in declared_datatypes.items():
        if sort_name == "Kleene":
            continue
        if sort_name not in raw_choices:
            raise ValueError(f"Declared enum datatype {sort_name!r} is missing :choices-{sort_name}")
        choices_raw = _loads_json_dict(raw_choices[sort_name], context=f":choices-{sort_name}")
        if not choices_raw or any(
            type(k) is not str or type(v) is not str for k, v in choices_raw.items()
        ):
            raise ValueError(f":choices-{sort_name} must be a non-empty string-to-string JSON object")
        ctor_set = set(ctors)
        unknown_keys = set(choices_raw) - ctor_set
        if unknown_keys:
            raise ValueError(
                f":choices-{sort_name} references undeclared constructors: {sorted(unknown_keys)}"
            )
        remaining = [c for c in ctors if c not in choices_raw]
        if len(remaining) != 1:
            raise ValueError(
                f"Enum datatype {sort_name!r} must declare exactly 1 unknown constructor "
                f"outside :choices-{sort_name}, found {remaining}"
            )
        enums[sort_name] = SmtEnumSpec(unknown_variant=remaining[0], choices=choices_raw)

    dangling_choices = set(raw_choices) - set(enums)
    if dangling_choices:
        raise ValueError(f":choices-* metadata for undeclared enum sort(s): {sorted(dangling_choices)}")

    # Validate variables & 1:1 groundings
    declared_var_names = {vname for vname, _ in raw_vars}
    if "_ack" in raw_var_groundings:
        raise ValueError("Reserved symbol _ack must not have grounding metadata")
    dangling_groundings = set(raw_var_groundings) - declared_var_names
    if dangling_groundings:
        raise ValueError(
            f"Grounding metadata references undeclared variable(s): {sorted(dangling_groundings)}"
        )

    variables: list[SmtVariableSpec] = []
    variables_by_name: dict[str, SmtVariableSpec] = {}
    for idx, (vname, vsort) in enumerate(raw_vars, start=1):
        if vname not in raw_var_groundings:
            raise ValueError(
                f"State variable {vname!r} is missing mandatory 1:1 grounding set-info "
                "(:check-, :ask-, :call-, or :probe-)"
            )
        sort_kind: SortKind
        value_schema: SlotValueSchema
        if vsort == "Kleene":
            if not has_kleene:
                raise ValueError(f"Variable {vname!r} uses Kleene without declaring Kleene datatype")
            sort_kind = "kleene"
            value_schema = BooleanValueSchema()
        elif vsort == "Bool":
            sort_kind = "bool"
            value_schema = BooleanValueSchema()
        elif vsort == "Int":
            sort_kind = "int"
            value_schema = IntValueSchema()
        elif vsort in enums:
            sort_kind = "enum"
            value_schema = EnumValueSchema(choices=dict(enums[vsort].choices))
        else:
            raise ValueError(
                f"Unsupported sort {vsort!r} on variable {vname!r}; "
                "expected Kleene, Bool, Int, or a declared Enum"
            )

        g_prefix, g_val = raw_var_groundings[vname]
        provider: SlotProvider
        if g_prefix == "check":
            if not g_val.strip():
                raise ValueError(f":check-{vname} must not be empty")
            provider = Check(check_info=g_val)
        elif g_prefix == "ask":
            if not g_val.strip():
                raise ValueError(f":ask-{vname} must not be empty")
            provider = AskUser(question=g_val)
        elif g_prefix == "call":
            provider = _parse_call_provider(g_val, context=f":call-{vname}")
        elif g_prefix == "probe":
            if sort_kind not in ("bool", "kleene"):
                raise ValueError(
                    f":probe-{vname} requires Bool or Kleene sort, got {vsort!r}"
                )
            provider = StateProbe(probe=g_val)
        else:
            raise ValueError(f"Unsupported grounding prefix {g_prefix!r}")

        spec = SmtVariableSpec(
            name=vname,
            sort=vsort,
            sort_kind=sort_kind,
            provider=provider,
            value_schema=value_schema,
            node_id=idx,
        )
        variables.append(spec)
        variables_by_name[vname] = spec

    var_names_frozen = frozenset(variables_by_name)
    var_order = {v.name: i for i, v in enumerate(variables)}

    # Validate define-fun bodies (non-recursive, quantifier-free) and compute transitive var deps
    define_deps: dict[str, set[str]] = {}
    defines: list[SmtDefineSpec] = []
    define_exprs: list[tuple[str, tuple[tuple[str, str], ...], str, SExpr]] = []
    for fname, params, ret_sort, body in raw_defines:
        valid_sorts = {"Bool", "Int"} | set(declared_datatypes)
        if ret_sort not in valid_sorts or any(psort not in valid_sorts for _, psort in params):
            raise ValueError(f"define-fun {fname!r} uses unsupported sort")
        param_names = frozenset(pname for pname, _ in params)
        deps = _validate_and_collect_refs(
            body,
            bound=param_names,
            var_names=var_names_frozen,
            define_deps=define_deps,
            forbid_self=fname,
        )
        define_deps[fname] = deps
        defines.append(
            SmtDefineSpec(
                name=fname,
                params=params,
                return_sort=ret_sort,
                body=_render_sexpr(body),
            )
        )
        define_exprs.append((fname, tuple(params), ret_sort, body))

    nullary_bool_defines = {d.name for d in defines if not d.params and d.return_sort == "Bool"}
    bad_refuted = set(raw_refuted) - nullary_bool_defines
    if bad_refuted:
        raise ValueError(
            f":refuted-* must name a declared nullary Bool define-fun: {sorted(bad_refuted)}"
        )

    # Validate unnamed domain assertions
    for dom_expr in domain_exprs:
        _validate_and_collect_refs(
            dom_expr,
            bound=frozenset(),
            var_names=var_names_frozen,
            define_deps=define_deps,
        )
        if _contains_symbol(dom_expr, "_ack"):
            raise ValueError(
                "Unnamed domain assertions must not reference _ack; "
                "use (assert (! ... :named <rule_id>)) for action rules"
            )

    # Validate named assertions and Mode A / Mode B action bindings
    declared_rule_ids = {rule_id for rule_id, _ in named_asserts}
    dangling_actions = set(raw_rule_actions) - declared_rule_ids
    if dangling_actions:
        raise ValueError(
            f"Action metadata references undeclared :named assertion(s): {sorted(dangling_actions)}"
        )

    assertions: list[SmtAssertionSpec] = []
    assertion_exprs: list[SExpr] = []
    next_explicit_node_id = len(variables) + 1
    resolves_predecessors: dict[str, set[int]] = {}

    for rule_id, phi_expr in named_asserts:
        refs = _validate_and_collect_refs(
            phi_expr,
            bound=frozenset(),
            var_names=var_names_frozen,
            define_deps=define_deps,
        )
        ordered_refs = sorted(refs, key=var_order.__getitem__)
        action_meta = raw_rule_actions.get(rule_id)

        resolves_var: str | None = None
        if action_meta is not None:
            a_prefix, a_val = action_meta
            if a_prefix == "tell":
                if not a_val.strip():
                    raise ValueError(f":tell-{rule_id} must not be empty")
                act_provider: SlotProvider = TellAgent(instruction=a_val)
                act_schema: SlotValueSchema = BooleanValueSchema()
                slot_name = rule_id
                node_id = next_explicit_node_id
                next_explicit_node_id += 1
            elif a_prefix == "ask_action":
                if not a_val.strip():
                    raise ValueError(f":ask_action-{rule_id} must not be empty")
                act_provider = AskUser(question=a_val)
                act_schema = BooleanValueSchema()
                slot_name = rule_id
                node_id = next_explicit_node_id
                next_explicit_node_id += 1
            elif a_prefix == "call_action":
                act_provider = _parse_call_provider(a_val, context=f":call_action-{rule_id}")
                act_schema = BooleanValueSchema()
                slot_name = rule_id
                node_id = next_explicit_node_id
                next_explicit_node_id += 1
            elif a_prefix == "resolves":
                target_var = a_val.strip()
                var_spec = variables_by_name.get(target_var)
                if var_spec is None or not isinstance(var_spec.provider, (AskUser, CallTool)):
                    raise ValueError(
                        f":resolves-{rule_id} must reference a declared :ask- or :call- variable, "
                        f"got {a_val!r}"
                    )
                resolves_var = target_var
                slot_name = var_spec.name
                act_provider = var_spec.provider
                act_schema = var_spec.value_schema
                node_id = var_spec.node_id
            else:
                raise ValueError(f"Unsupported action metadata prefix {a_prefix!r}")
        else:
            auto_var = _match_auto_resolves(phi_expr, variables_by_name, enums)
            if auto_var is None:
                raise ValueError(
                    f"Named assertion {rule_id!r} requires an action binding "
                    "(:tell-, :ask_action-, :call_action-, or :resolves-)"
                )
            var_spec = variables_by_name[auto_var]
            resolves_var = auto_var
            slot_name = var_spec.name
            act_provider = var_spec.provider
            act_schema = var_spec.value_schema
            node_id = var_spec.node_id

        if resolves_var is not None:
            preds = resolves_predecessors.setdefault(resolves_var, set())
            for rname in ordered_refs:
                if rname != resolves_var:
                    preds.add(variables_by_name[rname].node_id)

        assertions.append(
            SmtAssertionSpec(
                rule_id=rule_id,
                expr=_render_sexpr(phi_expr),
                slot_name=slot_name,
                resolves_var=resolves_var,
                provider=act_provider,
                value_schema=act_schema,
                node_id=node_id,
                referenced_vars=ordered_refs,
            )
        )
        assertion_exprs.append(phi_expr)

    # Build 1-based nodes: grounded variables first, then explicit Mode A action assertions
    nodes: dict[int, GeneralNode] = {}
    for var_spec in variables:
        preds_sorted = sorted(resolves_predecessors.get(var_spec.name, ()))
        nodes[var_spec.node_id] = GeneralNode(
            id=var_spec.node_id,
            predecessors=preds_sorted,
            slot_name=var_spec.name,
            slot_provider=var_spec.provider,
            value_schema=var_spec.value_schema,
            sort_kind=var_spec.sort_kind,
        )
    for assertion in assertions:
        if assertion.resolves_var is not None:
            continue
        preds_sorted = [variables_by_name[rname].node_id for rname in assertion.referenced_vars]
        nodes[assertion.node_id] = GeneralNode(
            id=assertion.node_id,
            predecessors=preds_sorted,
            slot_name=assertion.slot_name,
            slot_provider=assertion.provider,
            value_schema=assertion.value_schema,
            sort_kind="bool",
        )

    if len(nodes) > MAX_NODES:
        raise ValueError(f"Compiled SMT DAG exceeds {MAX_NODES} nodes")

    # Step 4: Native Z3 syntax & sort check on exact canonical_source
    ctx = z3.Context()
    raw_solver = z3.Solver(ctx=ctx)
    raw_solver.set("timeout", Z3_TIMEOUT_MS)
    try:
        raw_solver.from_string(canonical_source)
    except z3.Z3Exception as exc:
        raise ValueError(f"Z3 rejected SMT-LIB 2.6 source: {exc}") from exc

    # Step 5 & 6: Global Domain Consistency & Per-Rule Non-Vacuity Gate
    gate_lines = list(header_commands)
    if not has_ack_decl:
        gate_lines.append("(declare-const _ack Bool)")
    gate_lines.append("(declare-const __dom Bool)")
    if domain_exprs:
        dom_conj = "(and " + " ".join(_render_sexpr(d) for d in domain_exprs) + ")"
    else:
        dom_conj = "true"
    gate_lines.append(f"(assert (= __dom {dom_conj}))")
    for idx, assertion in enumerate(assertions):
        gate_lines.append(f"(declare-const __phi_{idx} Bool)")
        gate_lines.append(f"(assert (= __phi_{idx} {assertion.expr}))")
    refuted_names = sorted(raw_refuted)
    for ridx, rname in enumerate(refuted_names):
        gate_lines.append(f"(declare-const __ref_{ridx} Bool)")
        gate_lines.append(f"(assert (= __ref_{ridx} {rname}))")

    gate_ctx = z3.Context()
    gate_solver = z3.Solver(ctx=gate_ctx)
    gate_solver.set("timeout", Z3_TIMEOUT_MS)
    try:
        gate_solver.from_string("\n".join(gate_lines))
    except z3.Z3Exception as exc:
        raise ValueError(f"Z3 verification harness failed: {exc}") from exc

    z_dom = z3.Bool("__dom", ctx=gate_ctx)
    z_ack = z3.Bool("_ack", ctx=gate_ctx)
    if gate_solver.check(z_dom, z_ack) != z3.sat:
        raise ValueError("Inconsistent unnamed domain assertions in SMT source")

    for idx, assertion in enumerate(assertions):
        z_phi = z3.Bool(f"__phi_{idx}", ctx=gate_ctx)
        res = gate_solver.check(z_dom, z_ack == False, z3.Not(z_phi))  # noqa: E712
        if res == z3.unsat:
            raise ValueError(
                f"Unreachable/dead SMT rule '{assertion.rule_id}': condition can never trigger"
            )
        if res != z3.sat:
            raise ValueError(
                f"SMT rule '{assertion.rule_id}' non-vacuity check failed with status {res}"
            )

    # Refuted-overlap gate: a rule must not re-deliver a refuted instruction inside its region.
    refuted_by_text: dict[str, list[int]] = {}
    for ridx, rname in enumerate(refuted_names):
        refuted_by_text.setdefault(" ".join(raw_refuted[rname].split()), []).append(ridx)
    for idx, assertion in enumerate(assertions):
        if not isinstance(assertion.provider, TellAgent):
            continue
        for ridx in refuted_by_text.get(" ".join(assertion.provider.instruction.split()), ()):
            z_phi = z3.Bool(f"__phi_{idx}", ctx=gate_ctx)
            z_ref = z3.Bool(f"__ref_{ridx}", ctx=gate_ctx)
            res = gate_solver.check(z_dom, z_ack == False, z3.Not(z_phi), z_ref)  # noqa: E712
            if res == z3.unsat:
                continue
            witness = ""
            if res == z3.sat:
                model = gate_solver.model()
                witness = ", ".join(
                    f"{d.name()}={model[d]}"
                    for d in model.decls()
                    if d.name() in assertion.referenced_vars
                )
            raise ValueError(
                f"SMT rule '{assertion.rule_id}' repeats the instruction of refuted route "
                f"'{refuted_names[ridx]}' under an overlapping condition (e.g. {witness or res}); "
                "change the instruction, or narrow the condition so it cannot hold "
                "together with the refuted condition"
            )

    dag = Dag(
        applicability=applicability,
        smt_source=canonical_source,
        enums=enums,
        variables=variables,
        defines=defines,
        assertions=assertions,
        nodes=nodes,
        refuted=dict(raw_refuted),
    )
    dag._ir_verified = True
    return _ParsedSmtProgram(
        canonical_source=canonical_source,
        dag=dag,
        has_kleene=has_kleene,
        has_ack_decl=has_ack_decl,
        header_commands=tuple(header_commands),
        domain_exprs=tuple(domain_exprs),
        assertion_exprs=tuple(assertion_exprs),
        define_exprs=tuple(define_exprs),
    )


def compile_smt_dag(source: str) -> Dag:
    """Compile and formally verify a standalone SMT-LIB 2.6 Experience specification."""
    canonical = _normalize_raw_source(source)
    parsed = _parse_and_verify_smt(canonical)
    copy_dag = parsed.dag.model_copy(deep=True)
    copy_dag._ir_verified = True
    return copy_dag


def compile_dag(source: str) -> str:
    """Compile a standalone SMT-LIB 2.6 source program into internal Dag JSON."""
    return compile_smt_dag(source).to_content()


compile_smt = compile_dag


def normalize_dag_source(source: str, _base_source: str | None = None) -> str:
    """Validate standalone SMT-LIB 2.6 source and return normalized source preserving lines."""
    if _base_source is not None:
        raise ValueError("Experience updates must be complete standalone SMT-LIB 2.6 source")
    canonical = _normalize_raw_source(source)
    _parse_and_verify_smt(canonical)
    return canonical


normalize_smt_source = normalize_dag_source


def _atoms(expr: SExpr) -> set[str]:
    if isinstance(expr, str):
        return {expr}
    if isinstance(expr, list):
        return set().union(*(_atoms(e) for e in expr)) if expr else set()
    return set()


def _declaration_index(commands: list[SExpr]) -> tuple[dict[str, int], dict[str, list[int]]]:
    """Map each declared symbol to its command index, and each symbol to its metadata commands."""
    decls: dict[str, int] = {}
    infos: dict[str, list[int]] = {}
    for idx, cmd in enumerate(commands):
        head = cmd[0] if isinstance(cmd, list) and cmd else None
        if head in ("declare-const", "define-fun"):
            decls[cmd[1]] = idx
        elif head == "declare-datatypes":
            for sort_decl, ctors in zip(cmd[1], cmd[2]):
                decls[sort_decl[0]] = idx
                for ctor in ctors:
                    decls[ctor if isinstance(ctor, str) else ctor[0]] = idx
        elif head == "set-info" and isinstance(cmd[1], str):
            for prefix in (":check-", ":ask-", ":call-", ":probe-", ":choices-"):
                if cmd[1].startswith(prefix):
                    infos.setdefault(cmd[1].removeprefix(prefix), []).append(idx)
    return decls, infos


def refuted_rule_snippet(before: str, after: str, rule_id: str, name: str, text: str) -> str | None:
    """Render a rule's trigger condition from `before` as a refuted route appendable to `after`."""
    old_cmds = _parse_sexprs(_normalize_raw_source(before))
    new_cmds = _parse_sexprs(_normalize_raw_source(after))
    expr = next(
        (
            c[1][1]
            for c in old_cmds
            if isinstance(c, list) and c[:1] == ["assert"] and isinstance(c[1], list)
            and c[1][:1] == ["!"] and c[1][-1] == rule_id
        ),
        None,
    )
    if expr is None:
        return None
    if isinstance(expr, list) and len(expr) == 3 and expr[0] == "=>" and expr[2] == "_ack":
        cond = expr[1]
    else:
        cond = ["not", _rename_sexpr(expr, {"_ack": "false"}, "__refuted")]
    old_decls, old_infos = _declaration_index(old_cmds)
    new_decls, _ = _declaration_index(new_cmds)
    needed: set[int] = set()
    pending = _atoms(cond)
    seen: set[str] = set()
    while pending:
        sym = pending.pop()
        if sym in seen or sym not in old_decls or sym == "_ack":
            continue
        seen.add(sym)
        idx = old_decls[sym]
        if sym in new_decls:
            if _render_sexpr(new_cmds[new_decls[sym]]) != _render_sexpr(old_cmds[idx]):
                return None
            continue
        needed.add(idx)
        needed.update(old_infos.get(sym, ()))
        pending |= _atoms(old_cmds[idx][2:])
    lines = [_render_sexpr(old_cmds[i]) for i in sorted(needed)]
    lines.append(f"(define-fun {name} () Bool {_render_sexpr(cond)})")
    lines.append(f"(set-info :refuted-{name} {_encode_smt_string(text)})")
    snippet = "\n".join(lines)
    try:
        compile_smt_dag(after.rstrip() + "\n" + snippet)
    except ValueError:
        return None
    return snippet

def validate_smt_dag(dag: Dag) -> None:
    """Verify that a Dag model matches its compiled and formally verified SMT-LIB 2.6 source."""
    if not isinstance(dag.smt_source, str) or not dag.smt_source.strip():
        raise ValueError("Experience Dag requires non-empty smt_source")
    canonical = _normalize_raw_source(dag.smt_source)
    expected = _parse_and_verify_smt(canonical).dag
    if (
        dag.applicability != expected.applicability
        or dag.enums != expected.enums
        or dag.variables != expected.variables
        or dag.defines != expected.defines
        or dag.assertions != expected.assertions
        or dag.nodes != expected.nodes
        or dag.refuted != expected.refuted
    ):
        raise ValueError("Dag IR fields are out of sync with compiled smt_source")
    dag._ir_verified = True


def _smt_value_literal(
    var: SmtVariableSpec,
    value: bool | int | str | None,
    enums: dict[str, SmtEnumSpec],
) -> str | None:
    if value is None:
        if var.sort_kind == "kleene":
            return "KUnknown"
        if var.sort_kind == "enum":
            return enums[var.sort].unknown_variant
        return None
    if var.sort_kind == "kleene":
        if type(value) is not bool:
            return None
        return "KTrue" if value else "KFalse"
    if var.sort_kind == "bool":
        if type(value) is not bool:
            return None
        return "true" if value else "false"
    if var.sort_kind == "int":
        if type(value) is not int:
            return None
        return str(value) if value >= 0 else f"(- {-value})"
    if var.sort_kind == "enum":
        if type(value) is not str or value not in enums[var.sort].choices:
            return None
        return value
    return None


def _base_harness_lines(parsed: _ParsedSmtProgram) -> list[str]:
    lines = list(parsed.header_commands)
    if not parsed.has_ack_decl:
        lines.append("(declare-const _ack Bool)")
    lines.append("(declare-const __dom Bool)")
    if parsed.domain_exprs:
        dom_conj = "(and " + " ".join(_render_sexpr(d) for d in parsed.domain_exprs) + ")"
    else:
        dom_conj = "true"
    lines.append(f"(assert (= __dom {dom_conj}))")
    for idx, assertion in enumerate(parsed.dag.assertions):
        lines.append(f"(declare-const __track_{idx} Bool)")
        lines.append(f"(assert (= __track_{idx} {assertion.expr}))")
    return lines


def _is_action_completed(
    assertion: SmtAssertionSpec, slot_values: dict[str, bool | int | str]
) -> bool:
    if assertion.resolves_var is not None:
        return assertion.resolves_var in slot_values
    if isinstance(assertion.provider, TellAgent):
        return slot_values.get(assertion.slot_name) is True
    return assertion.slot_name in slot_values


def advance_smt_instance(instance: DagInstance) -> tuple[list[DagAction], list[int]]:
    """Advance DagInstance via Z3 iterative unsat_core and compute waiting context variables."""
    parsed = _parse_and_verify_smt(_normalize_raw_source(instance.dag.smt_source))
    dag = instance.dag
    slot_values = instance.slot_values

    lines = _base_harness_lines(parsed)
    for var in dag.variables:
        lit = _smt_value_literal(var, slot_values.get(var.name), dag.enums)
        if lit is not None:
            lines.append(f"(assert (= {var.name} {lit}))")

    ctx = z3.Context()
    solver = z3.Solver(ctx=ctx)
    solver.set("timeout", Z3_TIMEOUT_MS)
    solver.set("core.minimize", True)
    solver.from_string("\n".join(lines))

    z_dom = z3.Bool("__dom", ctx=ctx)
    z_ack = z3.Bool("_ack", ctx=ctx)
    solver.add(z_dom)
    solver.add(z_ack == False)  # noqa: E712

    track_to_idx: dict[z3.BoolRef, int] = {}
    active_tracks: list[z3.BoolRef] = []
    for idx, assertion in enumerate(dag.assertions):
        if _is_action_completed(assertion, slot_values):
            continue
        t_ref = z3.Bool(f"__track_{idx}", ctx=ctx)
        track_to_idx[t_ref] = idx
        active_tracks.append(t_ref)

    triggered_indices: set[int] = set()
    while active_tracks and solver.check(*active_tracks) == z3.unsat:
        core = list(solver.unsat_core())
        if not core:
            break
        if len(core) == 1:
            triggered_indices.add(track_to_idx[core[0]])
        else:
            for t_ref in core:
                if solver.check(t_ref) == z3.unsat:
                    triggered_indices.add(track_to_idx[t_ref])
        core_set = set(core)
        active_tracks = [t for t in active_tracks if t not in core_set]

    actions_by_node: dict[int, DagAction] = {}
    for idx in sorted(triggered_indices):
        assertion = dag.assertions[idx]
        if _is_action_completed(assertion, slot_values):
            continue
        node = dag.nodes[assertion.node_id]
        actions_by_node.setdefault(
            assertion.node_id,
            DagAction(
                node_id=assertion.node_id,
                slot_name=assertion.slot_name,
                provider=assertion.provider,
                value_schema=assertion.value_schema,
                description=node.action_description(),
            ),
        )
    actions = [actions_by_node[nid] for nid in sorted(actions_by_node)]

    # Waiting context variables: unassigned Check/StateProbe vars that can trigger a remaining
    # uncompleted assertion while keeping unassigned AskUser/CallTool vars at Unknown.
    unassigned_context_vars = {
        var.name: var
        for var in dag.variables
        if var.name not in slot_values and isinstance(var.provider, (Check, StateProbe))
    }
    waiting_ids: set[int] = set()
    if unassigned_context_vars:
        wait_lines = _base_harness_lines(parsed)
        for var in dag.variables:
            if var.name in slot_values:
                lit = _smt_value_literal(var, slot_values[var.name], dag.enums)
            elif isinstance(var.provider, (Check, StateProbe)):
                lit = None
            else:
                lit = _smt_value_literal(var, None, dag.enums)
            if lit is not None:
                wait_lines.append(f"(assert (= {var.name} {lit}))")

        w_ctx = z3.Context()
        w_solver = z3.Solver(ctx=w_ctx)
        w_solver.set("timeout", Z3_TIMEOUT_MS)
        w_solver.from_string("\n".join(wait_lines))
        w_solver.add(z3.Bool("__dom", ctx=w_ctx))
        w_solver.add(z3.Bool("_ack", ctx=w_ctx) == False)  # noqa: E712

        for idx, assertion in enumerate(dag.assertions):
            if idx in triggered_indices or _is_action_completed(assertion, slot_values):
                continue
            cand_vars = [v for v in assertion.referenced_vars if v in unassigned_context_vars]
            if not cand_vars:
                continue
            t_ref = z3.Bool(f"__track_{idx}", ctx=w_ctx)
            if w_solver.check(z3.Not(t_ref)) == z3.sat:
                for vname in cand_vars:
                    waiting_ids.add(unassigned_context_vars[vname].node_id)

    waiting = sorted(waiting_ids)

    # Update executed_nodes, completed_nodes, current_nodes, state
    finished: set[int] = set()
    for var in dag.variables:
        if var.name in slot_values:
            finished.add(var.node_id)
    for assertion in dag.assertions:
        if assertion.resolves_var is None and _is_action_completed(assertion, slot_values):
            finished.add(assertion.node_id)

    kept_executed = [nid for nid in instance.executed_nodes if nid in finished]
    seen_executed = set(kept_executed)
    kept_executed.extend(sorted(finished - seen_executed))
    instance.executed_nodes = kept_executed

    instance.completed_nodes = [
        DagCompletedNode(
            node_id=nid,
            slot_name=dag.nodes[nid].slot_name,
            slot_value=slot_values[dag.nodes[nid].slot_name],
            evidence_refs=instance.slot_evidence.get(dag.nodes[nid].slot_name, []),
        )
        for nid in instance.executed_nodes
        if not isinstance(dag.nodes[nid].slot_provider, TellAgent)
    ]

    instance.current_nodes = sorted({action.node_id for action in actions} | set(waiting))
    instance.state = "running" if instance.current_nodes else "completed"
    return actions, waiting


def _format_trigger_condition(
    var: SmtVariableSpec, value: bool | int | str
) -> DagTriggerCondition:
    provider = var.provider
    if isinstance(provider, Check):
        description = provider.check_info
    elif isinstance(provider, AskUser):
        description = f"The user's answer to: {provider.question}"
    elif isinstance(provider, CallTool):
        description = f"From successful {provider.tool_name} results: {provider.result_question}"
    elif isinstance(provider, StateProbe):
        description = f"Runtime state probe: {provider.probe}"
    else:
        raise ValueError("Advice is not an information condition")

    if isinstance(var.value_schema, EnumValueSchema):
        return DagTriggerCondition(
            description=f"{description} — {var.value_schema.choices[str(value)]}",
            operator="equals",
            values=[str(value)],
        )
    if isinstance(var.value_schema, IntValueSchema):
        return DagTriggerCondition(
            description=f"{description} = {value}",
            operator="equals",
            values=[str(value)],
        )
    return DagTriggerCondition(
        description=description,
        operator="is_false" if value is False else "is_true",
    )


def smt_trigger_conditions(instance: DagInstance, node_id: int) -> list[DagTriggerCondition]:
    """Extract minimal sufficient causal core of assigned variables for a triggered node."""
    dag = instance.dag
    if node_id not in dag.nodes:
        return []
    candidate_indices = [
        idx for idx, assertion in enumerate(dag.assertions) if assertion.node_id == node_id
    ]
    if not candidate_indices:
        return []

    parsed = _parse_and_verify_smt(_normalize_raw_source(dag.smt_source))
    slot_values = instance.slot_values
    lines = _base_harness_lines(parsed)

    assigned_vars: list[SmtVariableSpec] = []
    for var in dag.variables:
        if var.name in slot_values:
            lit = _smt_value_literal(var, slot_values[var.name], dag.enums)
            assert lit is not None
            lines.append(f"(declare-const __fact_{var.name} Bool)")
            lines.append(f"(assert (=> __fact_{var.name} (= {var.name} {lit})))")
            assigned_vars.append(var)
        else:
            lit = _smt_value_literal(var, None, dag.enums)
            if lit is not None:
                lines.append(f"(assert (= {var.name} {lit}))")

    ctx = z3.Context()
    solver = z3.Solver(ctx=ctx)
    solver.set("timeout", Z3_TIMEOUT_MS)
    solver.from_string("\n".join(lines))
    solver.add(z3.Bool("__dom", ctx=ctx))
    solver.add(z3.Bool("_ack", ctx=ctx) == False)  # noqa: E712

    fact_refs = {var.name: z3.Bool(f"__fact_{var.name}", ctx=ctx) for var in assigned_vars}
    all_facts = [fact_refs[var.name] for var in assigned_vars]

    best_core: set[z3.BoolRef] | None = None
    for idx in candidate_indices:
        t_ref = z3.Bool(f"__track_{idx}", ctx=ctx)
        if solver.check(t_ref, *all_facts) != z3.unsat:
            continue
        core_refs = set(all_facts)
        # Deterministic 1-minimal deletion in reverse declaration order prefers earlier witnesses.
        for var in reversed(assigned_vars):
            f_ref = fact_refs[var.name]
            if f_ref in core_refs and solver.check(t_ref, *(core_refs - {f_ref})) == z3.unsat:
                core_refs = core_refs - {f_ref}
        if best_core is None or len(core_refs) < len(best_core):
            best_core = core_refs

    if best_core is None:
        return []

    return [
        _format_trigger_condition(var, slot_values[var.name])
        for var in assigned_vars
        if fact_refs[var.name] in best_core
    ]


def grounding_hash(node_or_var: GeneralNode | SmtVariableSpec) -> str:
    """Compute variable-name-independent SHA-1 of (sort_kind, provider_json, value_schema_json)."""
    provider = node_or_var.slot_provider
    value_schema = node_or_var.value_schema
    sort_kind = node_or_var.sort_kind
    if sort_kind is None:
        if isinstance(value_schema, EnumValueSchema):
            sort_kind = "enum"
        elif isinstance(value_schema, IntValueSchema):
            sort_kind = "int"
        else:
            sort_kind = "kleene"
    payload = json.dumps(
        [
            sort_kind,
            provider.model_dump(mode="json"),
            value_schema.model_dump(mode="json"),
        ],
        ensure_ascii=False,
        sort_keys=True,
        separators=(",", ":"),
    )
    return hashlib.sha1(payload.encode("utf-8")).hexdigest()


def relevant_unassigned_variables(
    dag: Dag, known_values: dict[str, bool | int | str]
) -> set[str]:
    """Return unassigned variable names belonging to assertions that can still violate under known_values."""
    parsed = _parse_and_verify_smt(_normalize_raw_source(dag.smt_source))
    lines = _base_harness_lines(parsed)
    valid_known: dict[str, bool | int | str] = {}
    for var in dag.variables:
        if var.name in known_values and known_values[var.name] is not None:
            lit = _smt_value_literal(var, known_values[var.name], dag.enums)
            if lit is not None:
                lines.append(f"(assert (= {var.name} {lit}))")
                valid_known[var.name] = known_values[var.name]

    ctx = z3.Context()
    solver = z3.Solver(ctx=ctx)
    solver.set("timeout", Z3_TIMEOUT_MS)
    solver.from_string("\n".join(lines))
    solver.add(z3.Bool("__dom", ctx=ctx))
    solver.add(z3.Bool("_ack", ctx=ctx) == False)  # noqa: E712

    relevant: set[str] = set()
    for idx, assertion in enumerate(dag.assertions):
        if _is_action_completed(assertion, valid_known):
            continue
        unassigned_refs = [v for v in assertion.referenced_vars if v not in valid_known]
        if not unassigned_refs:
            continue
        t_ref = z3.Bool(f"__track_{idx}", ctx=ctx)
        if solver.check(z3.Not(t_ref)) == z3.sat:
            relevant.update(unassigned_refs)
    return relevant


def _rename_sexpr(
    expr: SExpr,
    symbol_map: dict[str, str],
    local_prefix: str,
    bound_map: dict[str, str] | None = None,
) -> SExpr:
    bound = bound_map or {}
    if isinstance(expr, _StrLit):
        return expr
    if isinstance(expr, str):
        if expr in bound:
            return bound[expr]
        return symbol_map.get(expr, expr)
    if expr and expr[0] == "let" and len(expr) == 3 and isinstance(expr[1], list):
        new_bindings: list[SExpr] = []
        next_bound = dict(bound)
        for item in expr[1]:
            assert isinstance(item, list) and len(item) == 2 and isinstance(item[0], str)
            b_orig = item[0]
            b_new = f"{local_prefix}_let{len(bound)}_{b_orig}"
            new_val = _rename_sexpr(item[1], symbol_map, local_prefix, bound)
            new_bindings.append([b_new, new_val])
            next_bound[b_orig] = b_new
        return ["let", new_bindings, _rename_sexpr(expr[2], symbol_map, local_prefix, next_bound)]
    return [_rename_sexpr(sub, symbol_map, local_prefix, bound) for sub in expr]


def co_firing_rule_pairs(dag: Dag) -> list[tuple[str, str]]:
    """Mode A rule pairs that share a condition variable and some domain state triggers together."""
    rules = [
        (idx, a) for idx, a in enumerate(dag.assertions) if a.resolves_var is None
    ]
    # ponytail: pairs over disjoint variables are independent concerns and skipped; drop this
    # filter if cross-concern contradictions show up.
    candidates = [
        (i, a, j, b)
        for n, (i, a) in enumerate(rules)
        for j, b in rules[n + 1 :]
        if set(a.referenced_vars) & set(b.referenced_vars)
    ]
    if not candidates:
        return []
    parsed = _parse_and_verify_smt(_normalize_raw_source(dag.smt_source))
    ctx = z3.Context()
    solver = z3.Solver(ctx=ctx)
    solver.set("timeout", Z3_TIMEOUT_MS)
    solver.from_string("\n".join(_base_harness_lines(parsed)))
    base = [z3.Bool("__dom", ctx=ctx), z3.Bool("_ack", ctx=ctx) == False]  # noqa: E712
    return [
        (a.rule_id, b.rule_id)
        for i, a, j, b in candidates
        if solver.check(
            *base,
            z3.Not(z3.Bool(f"__track_{i}", ctx=ctx)),
            z3.Not(z3.Bool(f"__track_{j}", ctx=ctx)),
        )
        == z3.sat
    ]


def separating_condition(
    dag: Dag,
    positives: list[tuple[str, dict[str, Any]]],
    negatives: list[tuple[str, dict[str, Any]]],
    max_terms: int = 3,
) -> tuple[str | None, list[tuple[str, str]]]:
    """Smallest DNF over recorded value atoms true on every positive and no negative sample.

    Returns (condition, []) on success, (None, clashes) when a positive and a negative sample
    agree on every usable variable, and (None, []) when no DNF within max_terms exists.
    """
    samples = [values for _, values in (*positives, *negatives)]
    # ponytail: Int variables are skipped; add threshold atoms if Int conditions matter.
    usable = [
        v
        for v in dag.variables
        if v.sort_kind in ("kleene", "bool", "enum")
        and 2 * sum(v.name in s for s in samples) >= len(samples)
    ]

    def row(values: dict[str, Any]) -> tuple[str, ...]:
        return tuple(_smt_value_literal(v, values.get(v.name), dag.enums) or "?" for v in usable)

    pos = [row(values) for _, values in positives]
    neg = [row(values) for _, values in negatives]
    clashes = [
        (pid, nid)
        for (pid, _), prow in zip(positives, pos, strict=True)
        for (nid, _), nrow in zip(negatives, neg, strict=True)
        if prow == nrow
    ]
    if clashes:
        return None, clashes
    lits = [
        (k, c, eq)
        for k, c in sorted({(k, r[k]) for r in (*pos, *neg) for k in range(len(usable))})
        if c != "?"
        for eq in (True, False)
    ]
    ctx = z3.Context()
    opt = z3.Optimize(ctx=ctx)
    opt.set("timeout", Z3_TIMEOUT_MS)
    active = [z3.Bool(f"a{t}", ctx=ctx) for t in range(max_terms)]
    sel = [[z3.Bool(f"s{t}_{i}", ctx=ctx) for i in range(len(lits))] for t in range(max_terms)]

    def holds(t: int, r: tuple[str, ...]) -> z3.BoolRef:
        # A term holds on a sample iff it is active and selects no literal false there.
        return z3.And(
            [active[t]]
            + [z3.Not(sel[t][i]) for i, (k, c, eq) in enumerate(lits) if (r[k] == c) != eq]
        )

    for r in pos:
        opt.add(z3.Or([holds(t, r) for t in range(max_terms)]))
    for r in neg:
        opt.add(*[z3.Not(holds(t, r)) for t in range(max_terms)])
    opt.minimize(z3.Sum([z3.If(s, 1, 0) for term in sel for s in term]))
    if opt.check() != z3.sat:
        return None, []
    model = opt.model()
    terms = []
    for t in range(max_terms):
        if not z3.is_true(model.eval(active[t], model_completion=True)):
            continue
        atoms = [
            f"(= {usable[k].name} {c})" if eq else f"(not (= {usable[k].name} {c}))"
            for i, (k, c, eq) in enumerate(lits)
            if z3.is_true(model.eval(sel[t][i], model_completion=True))
        ]
        terms.append(atoms[0] if len(atoms) == 1 else "(and " + " ".join(atoms) + ")")
    return (terms[0] if len(terms) == 1 else "(or " + " ".join(terms) + ")"), []


def smt_rules_equivalent(dag_a: Dag, dag_b: Dag) -> bool:
    """Verify action slot/provider/schema identity and Z3 logical equivalence of trigger formulas."""
    slots_a = dag_a.action_slots()
    slots_b = dag_b.action_slots()
    if slots_a != slots_b:
        return False

    parsed_a = _parse_and_verify_smt(_normalize_raw_source(dag_a.smt_source))
    parsed_b = _parse_and_verify_smt(_normalize_raw_source(dag_b.smt_source))

    lines: list[str] = ["(set-logic ALL)"]
    if parsed_a.has_kleene or parsed_b.has_kleene:
        lines.append("(declare-datatypes ((Kleene 0)) (((KTrue) (KFalse) (KUnknown))))")

    # Canonicalize enums by choices JSON signature so renamed enum sorts/unknown ctors unify.
    enum_registry: dict[str, tuple[str, str, dict[str, str]]] = {}

    def register_enum(spec: SmtEnumSpec) -> tuple[str, str, dict[str, str]]:
        sig = json.dumps(spec.choices, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
        if sig not in enum_registry:
            idx = len(enum_registry)
            sort_sym = f"__CEnum_{idx}"
            unk_sym = f"__CEnumUnk_{idx}"
            choice_map = {label: f"__CEnum_{idx}_{i}" for i, label in enumerate(sorted(spec.choices))}
            ctors = " ".join(f"({c})" for c in [unk_sym, *choice_map.values()])
            lines.append(f"(declare-datatypes (({sort_sym} 0)) (({ctors})))")
            enum_registry[sig] = (sort_sym, unk_sym, choice_map)
        return enum_registry[sig]

    def canon_sort(vsort: str, enums: dict[str, SmtEnumSpec]) -> str:
        if vsort in ("Kleene", "Bool", "Int"):
            return vsort
        return register_enum(enums[vsort])[0]

    # Pair grounded variables across dag_a and dag_b by grounding_hash (matching identical names first).
    by_gh_a: dict[str, list[SmtVariableSpec]] = {}
    for v in dag_a.variables:
        by_gh_a.setdefault(grounding_hash(v), []).append(v)
    by_gh_b: dict[str, list[SmtVariableSpec]] = {}
    for v in dag_b.variables:
        by_gh_b.setdefault(grounding_hash(v), []).append(v)

    var_sym_a: dict[str, str] = {}
    var_sym_b: dict[str, str] = {}
    declared_canon_vars: set[str] = set()

    def declare_var(cname: str, csort: str) -> None:
        if cname not in declared_canon_vars:
            declared_canon_vars.add(cname)
            lines.append(f"(declare-const {cname} {csort})")

    all_ghs = sorted(set(by_gh_a) | set(by_gh_b))
    for gh in all_ghs:
        list_a = list(by_gh_a.get(gh, ()))
        list_b = list(by_gh_b.get(gh, ()))
        names_b = {v.name: v for v in list_b}
        pair_idx = 0
        rem_a: list[SmtVariableSpec] = []
        for va in list_a:
            vb = names_b.pop(va.name, None)
            if vb is not None:
                cname = f"__gvar_{gh[:12]}_{pair_idx}"
                pair_idx += 1
                declare_var(cname, canon_sort(va.sort, dag_a.enums))
                var_sym_a[va.name] = cname
                var_sym_b[vb.name] = cname
            else:
                rem_a.append(va)
        rem_b = [v for v in list_b if v.name in names_b]
        for va, vb in zip(rem_a, rem_b, strict=False):
            cname = f"__gvar_{gh[:12]}_{pair_idx}"
            pair_idx += 1
            declare_var(cname, canon_sort(va.sort, dag_a.enums))
            var_sym_a[va.name] = cname
            var_sym_b[vb.name] = cname
        for va in rem_a[len(rem_b) :]:
            cname = f"__avar_{va.name}"
            declare_var(cname, canon_sort(va.sort, dag_a.enums))
            var_sym_a[va.name] = cname
        for vb in rem_b[len(rem_a) :]:
            cname = f"__bvar_{vb.name}"
            declare_var(cname, canon_sort(vb.sort, dag_b.enums))
            var_sym_b[vb.name] = cname

    def emit_dag_side(
        tag: str,
        parsed: _ParsedSmtProgram,
        var_syms: dict[str, str],
    ) -> dict[str, str]:
        dag = parsed.dag
        sym_map: dict[str, str] = {"_ack": "false", **var_syms}
        var_unk_expr: dict[str, str] = {}
        for enum_spec in dag.enums.values():
            _, unk_sym, choice_map = register_enum(enum_spec)
            sym_map[enum_spec.unknown_variant] = unk_sym
            sym_map.update(choice_map)
        for v in dag.variables:
            if v.sort_kind == "kleene":
                var_unk_expr[v.name] = f"(= {var_syms[v.name]} KUnknown)"
            elif v.sort_kind == "enum":
                _, unk_sym, _ = register_enum(dag.enums[v.sort])
                var_unk_expr[v.name] = f"(= {var_syms[v.name]} {unk_sym})"

        for fname, params, ret_sort, body in parsed.define_exprs:
            new_fname = f"__{tag}_fn_{fname}"
            sym_map[fname] = new_fname
            bound_params = {pname: f"__{tag}_p_{pname}" for pname, _ in params}
            param_sig = " ".join(
                f"({bound_params[pname]} {canon_sort(psort, dag.enums)})"
                for pname, psort in params
            )
            renamed_body = _rename_sexpr(body, sym_map, f"__{tag}_{fname}", bound_params)
            lines.append(
                f"(define-fun {new_fname} ({param_sig}) {canon_sort(ret_sort, dag.enums)} "
                f"{_render_sexpr(renamed_body)})"
            )

        dom_sym = f"__{tag}_dom"
        lines.append(f"(declare-const {dom_sym} Bool)")
        if parsed.domain_exprs:
            dom_parts = [
                _render_sexpr(_rename_sexpr(d, sym_map, f"__{tag}_dom_{i}"))
                for i, d in enumerate(parsed.domain_exprs)
            ]
            lines.append(f"(assert (= {dom_sym} (and {' '.join(dom_parts)})))")
        else:
            lines.append(f"(assert (= {dom_sym} true))")

        slot_disjuncts: dict[str, list[str]] = {slot: [] for slot in slots_a}
        for idx, (assertion, phi_sexpr) in enumerate(
            zip(dag.assertions, parsed.assertion_exprs, strict=True)
        ):
            renamed_phi = _render_sexpr(_rename_sexpr(phi_sexpr, sym_map, f"__{tag}_a_{idx}"))
            viol = f"(not {renamed_phi})"
            if assertion.resolves_var is not None and assertion.resolves_var in var_unk_expr:
                viol = f"(and {viol} {var_unk_expr[assertion.resolves_var]})"
            slot_disjuncts[assertion.slot_name].append(viol)

        trig_syms: dict[str, str] = {}
        for s_idx, slot in enumerate(slots_a):
            tsym = f"__{tag}_trig_{s_idx}"
            lines.append(f"(declare-const {tsym} Bool)")
            disj = "(or " + " ".join(slot_disjuncts[slot]) + ")"
            lines.append(f"(assert (= {tsym} (and {dom_sym} {disj})))")
            trig_syms[slot] = tsym
        return trig_syms

    trigs_a = emit_dag_side("a", parsed_a, var_sym_a)
    trigs_b = emit_dag_side("b", parsed_b, var_sym_b)

    ctx = z3.Context()
    solver = z3.Solver(ctx=ctx)
    solver.set("timeout", Z3_TIMEOUT_MS)
    solver.from_string("\n".join(lines))

    for slot in slots_a:
        ta = z3.Bool(trigs_a[slot], ctx=ctx)
        tb = z3.Bool(trigs_b[slot], ctx=ctx)
        if solver.check(z3.Xor(ta, tb)) != z3.unsat:
            return False
    return True


def solve_delivery_witness(
    dag: Dag,
    slot_name: str,
    recorded_values: dict[str, bool | int | str],
) -> dict[str, bool | int | str] | None:
    """Solve via z3.Optimize for a variable snapshot triggering slot_name with maximal match to recorded_values."""
    parsed = _parse_and_verify_smt(_normalize_raw_source(dag.smt_source))
    matching_indices = [
        idx for idx, assertion in enumerate(dag.assertions) if assertion.slot_name == slot_name
    ]
    if not matching_indices:
        return None

    resolves_vars = {
        dag.assertions[idx].resolves_var
        for idx in matching_indices
        if dag.assertions[idx].resolves_var is not None
    }

    lines = _base_harness_lines(parsed)
    variables_by_name = {v.name: v for v in dag.variables}

    soft_recorded_syms: list[str] = []
    soft_unknown_syms: list[str] = []

    for var in dag.variables:
        if var.name in resolves_vars:
            unk_lit = _smt_value_literal(var, None, dag.enums)
            if unk_lit is not None:
                lines.append(f"(assert (= {var.name} {unk_lit}))")
            continue

        if var.name in recorded_values and recorded_values[var.name] is not None:
            rec_lit = _smt_value_literal(var, recorded_values[var.name], dag.enums)
            if rec_lit is not None:
                sym = f"__rec_{var.name}"
                lines.append(f"(declare-const {sym} Bool)")
                lines.append(f"(assert (= {sym} (= {var.name} {rec_lit})))")
                soft_recorded_syms.append(sym)

        if var.sort_kind in ("kleene", "enum"):
            unk_lit = _smt_value_literal(var, None, dag.enums)
            assert unk_lit is not None
            usym = f"__unk_{var.name}"
            lines.append(f"(declare-const {usym} Bool)")
            lines.append(f"(assert (= {usym} (= {var.name} {unk_lit})))")
            soft_unknown_syms.append(usym)

    ctx = z3.Context()
    opt = z3.Optimize(ctx=ctx)
    opt.set("timeout", Z3_TIMEOUT_MS)
    opt.from_string("\n".join(lines))

    opt.add(z3.Bool("__dom", ctx=ctx))
    opt.add(z3.Bool("_ack", ctx=ctx) == False)  # noqa: E712
    opt.add(z3.Or([z3.Not(z3.Bool(f"__track_{idx}", ctx=ctx)) for idx in matching_indices]))

    for sym in soft_recorded_syms:
        opt.add_soft(z3.Bool(sym, ctx=ctx), weight=100)
    for usym in soft_unknown_syms:
        opt.add_soft(z3.Bool(usym, ctx=ctx), weight=1)

    if opt.check() != z3.sat:
        return None

    model = opt.model()
    decl_values = {d.name(): model[d] for d in model.decls()}

    candidate_witness: dict[str, bool | int | str] = {}
    unrecorded_bool_int: list[str] = []

    for var in dag.variables:
        if var.name in resolves_vars:
            continue
        if var.sort_kind == "kleene":
            val_ref = decl_values.get(var.name)
            sval = str(val_ref) if val_ref is not None else "KUnknown"
            if sval == "KTrue":
                candidate_witness[var.name] = True
            elif sval == "KFalse":
                candidate_witness[var.name] = False
        elif var.sort_kind == "enum":
            val_ref = decl_values.get(var.name)
            unk = dag.enums[var.sort].unknown_variant
            sval = str(val_ref) if val_ref is not None else unk
            if sval in dag.enums[var.sort].choices:
                candidate_witness[var.name] = sval
        elif var.sort_kind == "bool":
            evaluated = model.eval(z3.Bool(var.name, ctx=ctx), model_completion=True)
            candidate_witness[var.name] = bool(z3.is_true(evaluated))
            if var.name not in recorded_values:
                unrecorded_bool_int.append(var.name)
        elif var.sort_kind == "int":
            evaluated = model.eval(z3.Int(var.name, ctx=ctx), model_completion=True)
            candidate_witness[var.name] = int(evaluated.as_long())
            if var.name not in recorded_values:
                unrecorded_bool_int.append(var.name)

    # Prune unrecorded Bool/Int variables that are not needed to force slot_name to trigger.
    if unrecorded_bool_int:
        check_lines = _base_harness_lines(parsed)
        for vname, val in candidate_witness.items():
            var = variables_by_name[vname]
            lit = _smt_value_literal(var, val, dag.enums)
            assert lit is not None
            check_lines.append(f"(declare-const __w_{vname} Bool)")
            check_lines.append(f"(assert (=> __w_{vname} (= {vname} {lit})))")
        for var in dag.variables:
            if var.name not in candidate_witness and var.sort_kind in ("kleene", "enum"):
                unk_lit = _smt_value_literal(var, None, dag.enums)
                assert unk_lit is not None
                check_lines.append(f"(assert (= {var.name} {unk_lit}))")

        c_ctx = z3.Context()
        c_solver = z3.Solver(ctx=c_ctx)
        c_solver.set("timeout", Z3_TIMEOUT_MS)
        c_solver.from_string("\n".join(check_lines))
        c_solver.add(z3.Bool("__dom", ctx=c_ctx))
        c_solver.add(z3.Bool("_ack", ctx=c_ctx) == False)  # noqa: E712

        active_w = {vname: z3.Bool(f"__w_{vname}", ctx=c_ctx) for vname in candidate_witness}
        trig_idx = next(
            (
                idx
                for idx in matching_indices
                if c_solver.check(z3.Bool(f"__track_{idx}", ctx=c_ctx), *active_w.values())
                == z3.unsat
            ),
            None,
        )
        if trig_idx is not None:
            t_ref = z3.Bool(f"__track_{trig_idx}", ctx=c_ctx)
            for vname in reversed(unrecorded_bool_int):
                trial_assumptions = [ref for k, ref in active_w.items() if k != vname]
                if c_solver.check(t_ref, *trial_assumptions) == z3.unsat:
                    del active_w[vname]
                    del candidate_witness[vname]

    return candidate_witness
