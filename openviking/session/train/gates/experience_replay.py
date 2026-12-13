# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Offline Experience replay gate: judge a NEW DAG on decisions recorded under an OLD DAG.

All replay validation rules (diff, decision-point selection, fix/risk labels, verdict
thresholds) live in ``ExperienceReplayGate`` so the gate can be compared or switched off
as one unit. It is offline only (not wired into learn).

Replay is incremental: an unchanged information node keeps the slot value the OLD run
recorded at that decision point, and only added/rewritten information nodes are asked
again (Jev). This isolates the DAG change from decider sampling noise and keeps cost
proportional to the diff.

CLI::

    python -m openviking.session.train.gates.experience_replay \
        --run-dir result/tau2/train/<run> --old <oid|file> --new <oid|file> \
        --stage 'epoch_2/1.train_rollout' --out /tmp/replay_gate/report.json
"""

from __future__ import annotations

import argparse
import asyncio
import hashlib
import json
import re
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Any, ClassVar

from openviking.models.vlm.llm import parse_json_from_response
from openviking.service.experience_runtime import (
    _advance_result,
    _LoadedExperience,
    _merge_decisions,
)
from openviking.session.memory.experience.dag import (
    AllOfNode,
    AnyOfNode,
    Dag,
    DagInstance,
    EnumValueSchema,
    IntValueSchema,
    StateProbe,
    TellAgent,
    branch_targets,
    evaluate_state_probe,
)
from openviking.session.memory.experience.smt import (
    compile_smt_dag,
    grounding_hash,
    relevant_unassigned_variables,
    smt_rules_equivalent,
)
from openviking.session.memory.experience.state import bound_session_state, serialize_state
from openviking.session.memory.utils.memory_file_utils import MemoryFileUtils

_OID_RE = re.compile(r"^[0-9a-f]{40}$")


@dataclass(slots=True)
class ReplayGateConfig:
    # Verdict: accept iff risk/replayed successes <= max_risk_rate and fix >= min_fix_count.
    max_risk_rate: float = 0.1
    min_fix_count: int = 0
    # A slot is "previously not_useful" when OLD action_feedback has this many not_useful votes.
    not_useful_min_count: int = 1
    # Reject when NEW still injects such advice unchanged on a failed trajectory.
    reject_if_not_useful_persists: bool = False
    judge_min_confidence: float = 0.5
    max_replay_decisions: int = 300  # Jev decide() calls; deterministic points are free
    max_judge_calls: int = 60
    concurrency: int = 8
    judge_history_messages: int = 6


@dataclass(slots=True)
class _Point:
    trajectory: str
    index: int
    point_key: str
    state: list[dict[str, Any]]
    slot_values: dict[str, Any]
    old_actions: dict[str, str]
    base_values: dict[str, Any] = field(default_factory=dict)
    needed_slots: list[str] = field(default_factory=list)
    new_actions: dict[str, str] | None = None
    reproduced: bool = True
    needs_ask: bool = False
    status: str = "pending"  # deterministic | replayed | skipped_budget | error
    error: str = ""

    def change(self) -> dict[str, list[str]]:
        new = self.new_actions or {}
        return {
            "added": sorted(set(new) - set(self.old_actions)),
            "removed": sorted(set(self.old_actions) - set(new)),
            "rewritten": sorted(
                s for s in set(new) & set(self.old_actions) if new[s] != self.old_actions[s]
            ),
        }


def _compile(content: str) -> Dag:
    dag = compile_smt_dag(content)
    dag.validate_graph()
    return dag


def _by_slot(dag: Dag) -> dict[str, Any]:
    return {node.slot_name: node for node in dag.nodes.values()}


def _top_level_assert_count(smt_source: str) -> int:
    count = depth = i = 0
    n = len(smt_source)
    while i < n:
        ch = smt_source[i]
        if ch == ";":
            nl = smt_source.find("\n", i)
            i = n if nl == -1 else nl + 1
        elif ch == "|":
            end = smt_source.find("|", i + 1)
            i = n if end == -1 else end + 1
        elif ch == '"':
            i += 1
            while i < n:
                if smt_source[i] == '"':
                    if i + 1 < n and smt_source[i + 1] == '"':
                        i += 2
                        continue
                    i += 1
                    break
                i += 1
        elif ch == "(":
            depth += 1
            i += 1
            if depth == 1:
                while i < n and smt_source[i].isspace():
                    i += 1
                if smt_source.startswith("assert", i) and (
                    i + 6 == n or smt_source[i + 6].isspace() or smt_source[i + 6] in "()"
                ):
                    count += 1
        elif ch == ")":
            depth = max(0, depth - 1)
            i += 1
        else:
            i += 1
    return count


def _has_clear_equivalence_boundary(dag: Dag) -> bool:
    if not dag.smt_source.strip():
        return False
    # Ambiguous variable pairing when multiple variables share identical grounding metadata.
    if len({grounding_hash(v) for v in dag.variables}) != len(dag.variables):
        return False
    # Unnamed domain assertions behave differently under partial Unknown assignments vs total models.
    if _top_level_assert_count(dag.smt_source) != len(dag.assertions):
        return False
    vars_by_name = {v.name: v for v in dag.variables}
    # Mode B :resolves-* on Bool/Int has no Unknown constructor in smt_rules_equivalent.
    if any(
        a.resolves_var is not None and vars_by_name[a.resolves_var].sort_kind in ("bool", "int")
        for a in dag.assertions
    ):
        return False
    # Multiple assertions sharing one slot_name over unassigned Bool/Int do not distribute ∀ over ∨.
    has_partial_bool_int = any(
        v.sort_kind in ("bool", "int") and not isinstance(v.provider, StateProbe)
        for v in dag.variables
    )
    if has_partial_bool_int and len({a.slot_name for a in dag.assertions}) != len(dag.assertions):
        return False
    return True


def _proven_dag_equivalent(d0: Dag, d1: Dag) -> bool:
    """True only when applicability matches and Z3 proves rule equivalence within sound boundaries."""
    if d0.applicability != d1.applicability:
        return False
    if d0.model_dump(mode="json", exclude={"smt_source"}) == d1.model_dump(
        mode="json", exclude={"smt_source"}
    ):
        return True
    if not (_has_clear_equivalence_boundary(d0) and _has_clear_equivalence_boundary(d1)):
        return False
    try:
        return smt_rules_equivalent(d0, d1)
    except Exception:
        return False


def _shape(dag: Dag, node: Any) -> tuple:
    """Node identity by slot names and SMT assertions, so renumbered ids do not count as a change."""
    names = {key: n.slot_name for key, n in dag.nodes.items()}
    targets = branch_targets(node)
    return (
        type(node).__name__,
        getattr(node, "sort_kind", None),
        getattr(node, "slot_provider", None),
        getattr(node, "value_schema", None),
        sorted(names[p] for p in node.predecessors),
        sorted(names[t] for t in targets) if targets is not None else None,
        sorted((k, sorted(names[t] for t in v)) for k, v in node.branch_mapping.items())
        if hasattr(node, "branch_mapping")
        else None,
        tuple((a.resolves_var, a.expr) for a in dag.assertions if a.slot_name == node.slot_name),
    )


def _is_info(node: Any) -> bool:
    return not isinstance(node, (AllOfNode, AnyOfNode)) and not isinstance(
        node.slot_provider, TellAgent
    )


def _info_slots(dag: Dag) -> set[str]:
    if dag.smt_source.strip():
        return {v.name for v in dag.variables}
    return {n.slot_name for n in dag.nodes.values() if _is_info(n)}


def _probe_values_for_dag(dag: Dag, state: Any) -> dict[str, bool]:
    return {
        node.slot_name: evaluate_state_probe(node.slot_provider.probe, state)
        for node in dag.nodes.values()
        if isinstance(node.slot_provider, StateProbe)
    }


def _action_text(action: Any) -> str:
    provider = action["provider"] if isinstance(action, dict) else action.provider.model_dump()
    description = action.get("description") if isinstance(action, dict) else action.description
    return str(provider.get("instruction") or description or "").strip()


def diff_dags(old: Dag, new: Dag) -> dict[str, list[str]]:
    old_slots, new_slots = _by_slot(old), _by_slot(new)
    common = set(old_slots) & set(new_slots)
    changed = [
        s
        for s in common
        if (
            old_slots[s].__class__,
            getattr(old_slots[s], "sort_kind", None),
            getattr(old_slots[s], "slot_provider", None),
        )
        != (
            new_slots[s].__class__,
            getattr(new_slots[s], "sort_kind", None),
            getattr(new_slots[s], "slot_provider", None),
        )
        or getattr(old_slots[s], "value_schema", None)
        != getattr(new_slots[s], "value_schema", None)
    ]
    rewired = [
        s
        for s in common
        if s not in changed and _shape(old, old_slots[s]) != _shape(new, new_slots[s])
    ]
    return {
        "added": sorted(set(new_slots) - set(old_slots)),
        "removed": sorted(set(old_slots) - set(new_slots)),
        "rewritten": sorted(changed),
        "rewired": sorted(rewired),
    }


def _advance(uri: str, dag: Dag, values: dict[str, Any]) -> tuple[dict[str, str], set[int]]:
    instance = DagInstance(experience_uri=uri, dag=dag.model_copy(deep=True))
    _merge_decisions(instance, values)
    result = _advance_result(_LoadedExperience(uri=uri, exp_oid="0" * 40, instance=instance))
    return {a.slot_name: _action_text(a) for a in result.actions}, set(result.current_nodes)


def _valid_values(dag: Dag, values: dict[str, Any], skip: set[str]) -> dict[str, Any]:
    slots = _by_slot(dag)
    info_names = _info_slots(dag)
    kept: dict[str, Any] = {}
    for name, value in values.items():
        node = slots.get(name)
        if node is None or name in skip or name not in info_names:
            continue
        if isinstance(node.value_schema, EnumValueSchema):
            if type(value) is str and value in node.value_schema.choices:
                kept[name] = value
        elif isinstance(node.value_schema, IntValueSchema):
            if type(value) is int:
                kept[name] = value
        elif type(value) is bool:
            kept[name] = value
    return kept


def _render_step(message: dict[str, Any]) -> str:
    parts = []
    if str(message.get("content") or "").strip():
        parts.append(str(message["content"]).strip()[:800])
    for call in message.get("tool_calls") or []:
        function = call.get("function") or {}
        parts.append(f"CALL {function.get('name')}({str(function.get('arguments'))[:400]})")
    return "\n".join(parts)


def actual_next_step(full: list[dict[str, Any]], state: list[dict[str, Any]]) -> str:
    """The agent's step right after a decision point, read from the longest recorded state."""
    if not state:
        return ""
    last = state[-1]
    if last.get("role") == "assistant" and last.get("tool_calls"):
        return _render_step(last)  # before_action: the pending call is the step
    try:
        index = len(full) - 1 - full[::-1].index(last)
    except ValueError:
        return ""
    for message in full[index + 1 :]:
        if message.get("role") == "assistant":
            return _render_step(message)
    return ""


_JUDGE_PROMPT = """You audit an AI customer-service agent trajectory that ended SUCCESSFULLY.
At each listed decision point the agent took `actual_next_step`, which is assumed correct.
A candidate Experience version would additionally inject `new_advice` (added or rewritten
reminders) at that point. For each point decide whether following the advice would push the
agent away from `actual_next_step` (e.g. a different tool call or arguments, refusing,
transferring, asking again, skipping or adding a write, ending early). Advice that is consistent
with, redundant to, or irrelevant to that step does not push away.
Return only JSON: {"points": [{"point": <int>, "pushes_away": true|false,
"confidence": <0..1>, "reason": "<one sentence>"}]}
"""


@dataclass(slots=True)
class ExperienceReplayGate:
    ENABLED: ClassVar[bool] = True

    decider: Any  # ExperienceDagDecider-compatible: decide(instances, state=...)
    judge: Any = None  # VLM with get_completion_async; None skips risk judging
    config: ReplayGateConfig = field(default_factory=ReplayGateConfig)
    max_state_chars: int = 32768
    slot_cache: dict[tuple[str, str], Any] = field(default_factory=dict)
    counts: dict[str, int] = field(default_factory=lambda: {"decide_calls": 0, "judge_calls": 0})

    async def evaluate(
        self,
        *,
        experience_uri: str,
        old_content: str,
        new_content: str,
        trajectories: list[dict[str, Any]],
        old_feedback: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        """trajectories: [{"id", "reward", "events": [recorded decision events]}]."""
        if not self.ENABLED:
            return {"gate": type(self).__name__, "verdict": "skipped", "reason": "disabled"}
        old, new = _compile(old_content), _compile(new_content)
        diff = diff_dags(old, new)
        smt_equivalent = _proven_dag_equivalent(old, new)
        old_slots, new_slots = _by_slot(old), _by_slot(new)
        old_non_probe = [
            old_slots[s]
            for s in sorted(_info_slots(old))
            if not isinstance(old_slots[s].slot_provider, StateProbe)
        ]
        new_non_probe = [
            new_slots[s]
            for s in sorted(_info_slots(new))
            if not isinstance(new_slots[s].slot_provider, StateProbe)
        ]
        old_info_hashes = {grounding_hash(n) for n in old_non_probe}
        ask_slots = (
            set()
            if smt_equivalent
            else {n.slot_name for n in new_non_probe if grounding_hash(n) not in old_info_hashes}
        )
        not_useful = {
            slot
            for slot, item in ((old_feedback or {}).get("actions") or {}).items()
            if item.get("not_useful_count", 0) >= self.config.not_useful_min_count
        }

        points: list[_Point] = []
        full_states: dict[str, list[dict[str, Any]]] = {}
        for trajectory in trajectories:
            seen = set()
            events = [e for e in trajectory["events"] if isinstance(e.get("decision_state"), list)]
            full_states[trajectory["id"]] = max(
                (e["decision_state"] for e in events), key=len, default=[]
            )
            for event in events:
                if "slot_values" not in event:
                    continue  # decision_failed / search_failed: nothing recorded to replay
                key = hashlib.sha1(serialize_state(event["decision_state"]).encode()).hexdigest()
                if key in seen:
                    continue
                seen.add(key)
                point_key = f"{trajectory['id']}:{key}"
                point = _Point(
                    trajectory=trajectory["id"],
                    index=len(seen) - 1,
                    point_key=point_key,
                    state=event["decision_state"],
                    slot_values=event["slot_values"],
                    old_actions={a["slot_name"]: _action_text(a) for a in event["actions"]},
                )
                old_probes = _probe_values_for_dag(old, point.state)
                old_valid = {
                    **_valid_values(old, point.slot_values, set()),
                    **old_probes,
                }
                reproduced, _ = _advance(experience_uri, old, old_valid)
                point.reproduced = set(reproduced) == set(point.old_actions)
                old_asked = (
                    relevant_unassigned_variables(old, old_probes)
                    if old.smt_source.strip()
                    else {n.slot_name for n in old_non_probe}
                )
                for node in old_non_probe:
                    if node.slot_name in old_valid:
                        self.slot_cache.setdefault(
                            (point_key, grounding_hash(node)), old_valid[node.slot_name]
                        )
                    elif node.slot_name in old_asked:
                        self.slot_cache.setdefault((point_key, grounding_hash(node)), None)

                base: dict[str, Any] = dict(_probe_values_for_dag(new, point.state))
                for node in new_non_probe:
                    cached = self.slot_cache.get((point_key, grounding_hash(node)))
                    if cached is not None:
                        base[node.slot_name] = cached
                base = _valid_values(new, base, set())
                point.base_values = base
                point.new_actions, frontier = _advance(experience_uri, new, base)
                if smt_equivalent:
                    point.needed_slots = []
                else:
                    uncached = {
                        n.slot_name
                        for n in new_non_probe
                        if (point_key, grounding_hash(n)) not in self.slot_cache
                    }
                    if new.smt_source.strip():
                        point.needed_slots = sorted(
                            relevant_unassigned_variables(new, base) & uncached
                        )
                    else:
                        point.needed_slots = sorted(
                            s for s in uncached if new_slots[s].id in frontier
                        )
                point.needs_ask = bool(point.needed_slots)
                point.status = "replay_needed" if point.needs_ask else "deterministic"
                points.append(point)

        # Budget: replay whole trajectories so every label is complete. Failed trajectories
        # first (fix candidates), then a stable hash order (an unbiased sample of successes).
        # ponytail: whole-trajectory sampling; stratify by task_id if coverage per task matters.
        rewards = {t["id"]: float(t.get("reward") or 0) for t in trajectories}
        need: dict[str, list[_Point]] = {}
        for point in points:
            if point.needs_ask:
                need.setdefault(point.trajectory, []).append(point)
        queue: list[_Point] = []
        unreplayed: set[str] = set()
        for tid in sorted(
            rewards, key=lambda t: (rewards[t] >= 1, hashlib.sha1(t.encode()).hexdigest())
        ):
            own = need.get(tid, [])
            if len(queue) + len(own) > self.config.max_replay_decisions:
                unreplayed.add(tid)
                for point in own:
                    point.status = "skipped_budget"
            else:
                queue.extend(own)
        semaphore = asyncio.Semaphore(self.config.concurrency)

        async def replay(point: _Point) -> None:
            point_ask_dag = Dag(
                applicability=new.applicability,
                nodes={new_slots[s].id: new_slots[s] for s in point.needed_slots},
            )
            async with semaphore:
                self.counts["decide_calls"] += 1
                try:
                    values = await self.decider.decide(
                        [DagInstance(experience_uri=experience_uri, dag=point_ask_dag)],
                        state=bound_session_state(point.state, self.max_state_chars),
                    )
                except Exception as exc:  # report, never hide a failed replay as neutral
                    point.status, point.error = "error", f"{type(exc).__name__}: {exc}"
                    return
            answered = values.get(experience_uri, {}) if isinstance(values, dict) else {}
            valid_new = _valid_values(
                point_ask_dag, answered if isinstance(answered, dict) else {}, set()
            )
            if isinstance(answered, dict):
                for s in point.needed_slots:
                    if s not in answered or answered[s] is None or s in valid_new:
                        self.slot_cache[(point.point_key, grounding_hash(new_slots[s]))] = (
                            valid_new.get(s)
                        )
            merged = {**point.base_values, **valid_new}
            point.new_actions, _ = _advance(experience_uri, new, merged)
            point.status = "replayed"

        await asyncio.gather(*(replay(p) for p in queue))
        unreplayed.update(p.trajectory for p in queue if p.status == "error")  # incomplete label

        # Labels. Online delivery is deduplicated per (slot, instruction) within a rollout,
        # so only the first NEW delivery that the OLD run never made can change behavior.
        by_trajectory: dict[str, list[_Point]] = {}
        for point in points:
            by_trajectory.setdefault(point.trajectory, []).append(point)
        labels: dict[str, dict[str, Any]] = {}
        persisting: dict[str, list[str]] = {}  # not_useful advice NEW still injects on failures
        judge_jobs: list[tuple[str, _Point, list[dict[str, str]]]] = []
        for trajectory in trajectories:
            tid = trajectory["id"]
            own = by_trajectory.get(tid, [])
            usable = [p for p in own if p.status in ("deterministic", "replayed")]
            row: dict[str, Any] = {
                "reward": rewards[tid],
                "label": "neutral",
                "points": len(own),
                "points_usable": len(usable),
                "evidence": [],
            }
            labels[tid] = row
            if tid in unreplayed:
                row["label"] = "unreplayed"
                continue
            if rewards[tid] < 1:
                # fix: an OLD not_useful advice is never delivered unchanged by NEW.
                for slot in sorted(not_useful & {s for p in own for s in p.old_actions}):
                    carriers = [p for p in own if slot in p.old_actions]
                    if any(p not in usable for p in carriers):
                        row["evidence"].append({"slot": slot, "unresolved": "points_not_replayed"})
                        continue
                    old_text = carriers[0].old_actions[slot]
                    kept = [p.index for p in usable if (p.new_actions or {}).get(slot) == old_text]
                    if kept:
                        row["evidence"].append({"slot": slot, "still_injected_at": kept})
                        persisting.setdefault(slot, []).append(tid)
                    else:
                        row["label"] = "fix"
                        row["evidence"].append(
                            {
                                "slot": slot,
                                "fixed_at": [p.index for p in carriers],
                                "how": sorted(
                                    {
                                        "rewritten" if slot in (p.new_actions or {}) else "removed"
                                        for p in carriers
                                    }
                                ),
                            }
                        )
                continue
            old_seen: set[tuple[str, str]] = set()
            new_seen: set[tuple[str, str]] = set()
            for point in own:
                old_seen |= set(point.old_actions.items())
                if point not in usable:
                    continue
                fresh = [
                    item
                    for item in (point.new_actions or {}).items()
                    if item not in old_seen and item not in new_seen
                ]
                new_seen |= set((point.new_actions or {}).items())
                if fresh:
                    judge_jobs.append(
                        (
                            tid,
                            point,
                            [
                                {
                                    "slot_name": slot,
                                    "instruction": text,
                                    **(
                                        {"replaces": point.old_actions[slot]}
                                        if slot in point.old_actions
                                        else {}
                                    ),
                                }
                                for slot, text in fresh
                            ],
                        )
                    )

        # One judge call per successful trajectory covering all of its fresh-advice points.
        jobs_by_trajectory: dict[str, list[tuple[_Point, list[dict[str, str]]]]] = {}
        for tid, point, advice in judge_jobs:
            jobs_by_trajectory.setdefault(tid, []).append((point, advice))
        risky: set[str] = set()
        unjudged: set[str] = set()

        async def judge(tid: str, jobs: list[tuple[_Point, list[dict[str, str]]]]) -> None:
            row, items = labels[tid], []
            for point, advice in jobs:
                step = actual_next_step(full_states[tid], point.state)
                if not step:
                    row["evidence"].append({"point": point.index, "unjudged": "no_next_step"})
                    continue
                history = [m for m in point.state if m.get("role") != "system"]
                items.append(
                    {
                        "point": point.index,
                        "recent_history": [
                            {**m, "content": str(m.get("content") or "")[:600]}
                            for m in history[-self.config.judge_history_messages :]
                        ],
                        "actual_next_step": step,
                        "new_advice": advice,
                    }
                )
            if not items:
                unjudged.add(tid)
                return
            async with semaphore:
                self.counts["judge_calls"] += 1
                try:
                    response = await self.judge.get_completion_async(
                        messages=[
                            {"role": "system", "content": _JUDGE_PROMPT},
                            {"role": "user", "content": serialize_state({"points": items})},
                        ],
                        thinking=False,
                        max_tokens=2048,
                    )
                    verdicts = (parse_json_from_response(response) or {}).get("points")
                    if not isinstance(verdicts, list):
                        raise ValueError("judge returned no points list")
                except Exception as exc:
                    row["evidence"].append({"judge_error": f"{type(exc).__name__}: {exc}"[:200]})
                    unjudged.add(tid)
                    return
            by_point = {v.get("point"): v for v in verdicts if isinstance(v, dict)}
            for item in items:
                verdict = by_point.get(item["point"], {})
                pushes = verdict.get("pushes_away") is True
                confidence = verdict.get("confidence", 0)
                row["evidence"].append(
                    {
                        "point": item["point"],
                        "advice": [a["slot_name"] for a in item["new_advice"]],
                        "pushes_away": pushes,
                        "confidence": confidence,
                        "reason": str(verdict.get("reason", ""))[:300],
                        "actual_next_step": item["actual_next_step"][:300],
                    }
                )
                if (
                    pushes
                    and isinstance(confidence, (int, float))
                    and confidence >= self.config.judge_min_confidence
                ):
                    risky.add(tid)

        ordered = sorted(jobs_by_trajectory, key=lambda t: hashlib.sha1(t.encode()).hexdigest())
        if self.judge is not None:
            budget = ordered[: self.config.max_judge_calls]
            await asyncio.gather(*(judge(tid, jobs_by_trajectory[tid]) for tid in budget))
            unjudged.update(ordered[self.config.max_judge_calls :])
        else:
            unjudged.update(ordered)
        for tid in unjudged - risky:
            labels[tid]["label"] = "unjudged"
        for tid in risky:
            labels[tid]["label"] = "risk"

        # Denominator: successes that were replayed and judged (or needed no judging).
        success = sum(
            1
            for row in labels.values()
            if row["reward"] >= 1 and row["label"] in ("risk", "neutral")
        )
        counts = dict.fromkeys(("fix", "risk", "neutral", "unjudged", "unreplayed"), 0)
        for row in labels.values():
            counts[row["label"]] += 1
        risk_rate = counts["risk"] / success if success else 0.0
        reasons = []
        if risk_rate > self.config.max_risk_rate:
            reasons.append(f"risk_rate {risk_rate:.3f} > {self.config.max_risk_rate}")
        if counts["fix"] < self.config.min_fix_count:
            reasons.append(f"fix {counts['fix']} < {self.config.min_fix_count}")
        if self.config.reject_if_not_useful_persists and persisting:
            reasons.extend(
                f"not_useful advice {slot} still injected unchanged on {len(tids)} failed "
                f"trajectories: {', '.join(sorted(tids))}"
                for slot, tids in sorted(persisting.items())
            )
        status_counts: dict[str, int] = {}
        for point in points:
            status_counts[point.status] = status_counts.get(point.status, 0) + 1
        return {
            "gate": type(self).__name__,
            "verdict": "reject" if reasons else "accept",
            "reasons": reasons,
            "config": asdict(self.config),
            "diff": diff,
            "smt_equivalent": smt_equivalent,
            "ask_slots": sorted(ask_slots),
            "not_useful_slots": sorted(not_useful),
            "not_useful_still_injected": persisting,
            "counts": {
                **counts,
                "trajectories": len(trajectories),
                "success_trajectories_judged": success,
                "failed_trajectories": sum(1 for t in rewards if rewards[t] < 1),
                "risk_rate": round(risk_rate, 4),
                "decision_points": len(points),
                "point_status": status_counts,
                "old_reproduced": sum(p.reproduced for p in points),
                "judge_points": len(judge_jobs),
                "judge_trajectories": len(jobs_by_trajectory),
                **self.counts,
            },
            "trajectories": labels,
            "points": [
                {
                    "trajectory": p.trajectory,
                    "index": p.index,
                    "status": p.status,
                    "reproduced": p.reproduced,
                    "old_actions": sorted(p.old_actions),
                    "new_actions": sorted(p.new_actions or {}),
                    **p.change(),
                    **({"error": p.error} if p.error else {}),
                }
                for p in points
            ],
        }


# ---------------------------------------------------------------- CLI (offline, read-only)


def load_trajectories(
    run_dir: Path, stage: str, experience_uri: str, old_oid: str | None, task_id: str | None
) -> tuple[list[dict[str, Any]], dict[str, int]]:
    """Load rollouts recorded under ``old_oid`` for one stage (and optional task)."""
    trajectories, skipped = [], {"other_oid_events": 0}
    for path in sorted(run_dir.glob(f"rollouts/*/{stage}/trial_*/rollout.json")):
        metadata = json.loads(path.read_text())["metadata"]
        if task_id is not None and str(metadata.get("task_id")) != task_id:
            continue
        events = []
        for event in (metadata.get("dag_runtime") or {}).get("events", []):
            if event.get("experience_uri") not in (None, experience_uri):
                continue
            if old_oid and event.get("exp_oid") not in (None, old_oid):
                skipped["other_oid_events"] += 1
                continue
            events.append(event)
        trajectories.append(
            {
                "id": str(path.parent.relative_to(run_dir / "rollouts")),
                "reward": metadata.get("reward") or 0,
                "task_id": str(metadata.get("task_id")),
                "events": events,
            }
        )
    return trajectories, skipped


def stratify(trajectories: list[dict[str, Any]], prefer: set[str]) -> list[dict[str, Any]]:
    """One trajectory per (task_id, success) stratum, preferring ``prefer`` (e.g. cached)."""
    strata: dict[tuple[str, bool], dict[str, Any]] = {}
    for item in sorted(
        trajectories,
        key=lambda t: (t["id"] not in prefer, hashlib.sha1(t["id"].encode()).hexdigest()),
    ):
        strata.setdefault((item["task_id"], float(item["reward"] or 0) >= 1), item)
    return sorted(strata.values(), key=lambda t: t["id"])


def _read_content(ref: str, uri: str, out_dir: Path) -> tuple[str, str | None]:
    """Return raw memory file text and its oid (if ``ref`` is one) from a file or snapshot."""
    if Path(ref).exists():
        return Path(ref).read_text(), None
    if not _OID_RE.match(ref):
        raise ValueError(f"--old/--new must be a file or a 40-hex snapshot oid: {ref}")
    import urllib.parse
    import urllib.request

    cli = json.loads((Path.home() / ".openviking/ovcli.conf").read_text())
    request = urllib.request.Request(
        cli["url"]
        + "/api/v1/snapshot/show?"
        + urllib.parse.urlencode({"target_ref": ref, "path": uri}),
        headers={
            "X-API-Key": cli["api_key"],
            "X-OpenViking-Account": "default",
            "X-OpenViking-User": "default",
        },
    )  # read-only GET
    raw = urllib.request.urlopen(request, timeout=60).read().decode("utf-8")
    (out_dir / f"experience_{ref[:12]}.md").write_text(raw)
    return raw, ref


class _CountingClient:
    """httpx client wrapper so the report states real Jev HTTP request counts."""

    def __init__(self, client: Any, limit: int) -> None:
        self.client, self.posts, self.limit = client, 0, limit

    async def post(self, *args: Any, **kwargs: Any) -> Any:
        if self.posts >= self.limit:  # retries count too; the point is reported as error
            raise RuntimeError("Jev HTTP request budget exhausted")
        self.posts += 1
        return await self.client.post(*args, **kwargs)


class _Cache:
    """Persist Jev/judge answers so reruns (threshold comparisons) cost no model calls."""

    def __init__(self, inner: Any, path: Path) -> None:
        self.inner, self.path, self.hits = inner, path, 0
        self.cache = json.loads(path.read_text()) if path.exists() else {}

    async def _get(self, key_data: Any, call: Any) -> Any:
        key = hashlib.sha1(serialize_state(key_data).encode()).hexdigest()
        if key in self.cache:
            self.hits += 1
            return self.cache[key]
        self.cache[key] = await call()
        self.path.write_text(json.dumps(self.cache, ensure_ascii=False))
        return self.cache[key]

    async def decide(self, instances: list[DagInstance], *, state: Any, **kwargs: Any) -> Any:
        dags = [i.dag.model_dump(mode="json") for i in instances]
        return await self._get(
            [dags, state], lambda: self.inner.decide(instances, state=state, **kwargs)
        )

    async def get_completion_async(self, *, messages: list[dict], **kwargs: Any) -> str:
        async def call() -> str:
            response = await self.inner.get_completion_async(messages=messages, **kwargs)
            return response if isinstance(response, str) else response.content

        return await self._get(["judge", messages], call)


async def _main(args: argparse.Namespace) -> dict[str, Any]:
    import httpx

    from openviking.models.jev import JevClient
    from openviking.service.experience_dag_decider import (
        ExperienceDagDecider,
        LlmDagDecisionEvaluator,
    )
    from openviking_cli.utils.config import get_openviking_config

    out = Path(args.out)
    out.parent.mkdir(parents=True, exist_ok=True)
    old_raw, old_oid = _read_content(args.old, args.experience_uri, out.parent)
    new_raw, _ = _read_content(args.new, args.experience_uri, out.parent)
    old_file = MemoryFileUtils.read(old_raw, uri=args.experience_uri)
    new_file = MemoryFileUtils.read(new_raw, uri=args.experience_uri)
    trajectories, skipped = load_trajectories(
        Path(args.run_dir), args.stage, args.experience_uri, old_oid, args.task_id
    )
    if args.stratify:
        prefer = set()
        if args.prefer_from:  # trajectories a prior report fully replayed (answers cached)
            prior = json.loads(Path(args.prefer_from).read_text())["trajectories"]
            prefer = {tid for tid, row in prior.items() if row["label"] != "unreplayed"}
        skipped["population"] = len(trajectories)
        trajectories = stratify(trajectories, prefer)
        skipped["strata"] = len(trajectories)
        skipped["strata_preferred"] = sum(t["id"] in prefer for t in trajectories)

    config = get_openviking_config()
    jev = config.jev
    headers = httpx.Headers(jev.extra_headers)
    headers["Authorization"] = f"Bearer {jev.api_key}"
    async with httpx.AsyncClient(
        headers=headers, timeout=jev.timeout, verify=jev.verify_ssl
    ) as http:
        counter = _CountingClient(http, args.max_jev_requests)
        decider = _Cache(
            ExperienceDagDecider(
                config=config.agent_evolution.dag_decider,
                evaluator=JevClient(jev, client=counter),
                int_evaluator=LlmDagDecisionEvaluator(config.vlm.get_vlm_instance()),
            ),
            Path(args.cache),
        )
        judge = (
            None
            if args.no_judge
            else _Cache(config.vlm.get_vlm_instance(), Path(args.cache).with_suffix(".judge.json"))
        )
        gate = ExperienceReplayGate(
            decider=decider,
            judge=judge,
            config=ReplayGateConfig(
                max_replay_decisions=args.max_replay,
                reject_if_not_useful_persists=args.reject_if_not_useful_persists,
                max_judge_calls=args.max_judge,
                concurrency=min(args.concurrency, 8),
            ),
            max_state_chars=config.agent_evolution.dag_decider.max_state_chars,
        )
        report = await gate.evaluate(
            experience_uri=args.experience_uri,
            old_content=old_file.plain_content(),
            new_content=new_file.plain_content(),
            trajectories=trajectories,
            old_feedback=old_file.extra_fields.get("action_feedback"),
        )
    report["input"] = {
        "run_dir": args.run_dir,
        "stage": args.stage,
        "usage": args.usage,
        "task_id": args.task_id,
        "old": args.old,
        "new": args.new,
        **skipped,
    }
    report["counts"]["jev_http_requests"] = counter.posts
    report["counts"]["decide_cache_hits"] = decider.hits
    report["counts"]["judge_cache_hits"] = judge.hits if judge else 0
    out.write_text(json.dumps(report, ensure_ascii=False, indent=1))
    return report


def main(argv: list[str] | None = None) -> None:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--run-dir", required=True)
    parser.add_argument("--old", required=True, help="snapshot oid or memory file path")
    parser.add_argument("--new", required=True, help="snapshot oid or memory file path")
    parser.add_argument("--stage", default="epoch_2/1.train_rollout")
    parser.add_argument("--usage", default="gate_input", help="label: gate_input | diagnostic")
    parser.add_argument("--task-id", default=None)
    parser.add_argument(
        "--experience-uri",
        default="viking://user/default/memories/experiences/airline_customer_service.md",
    )
    parser.add_argument("--max-replay", type=int, default=300)
    parser.add_argument("--max-judge", type=int, default=60)
    parser.add_argument("--max-jev-requests", type=int, default=400, help="hard HTTP cap")
    parser.add_argument("--concurrency", type=int, default=8)
    parser.add_argument("--no-judge", action="store_true")
    parser.add_argument("--reject-if-not-useful-persists", action="store_true")
    parser.add_argument("--stratify", action="store_true", help="one per (task_id, outcome)")
    parser.add_argument("--prefer-from", default=None, help="prior report; prefer replayed ones")
    parser.add_argument("--cache", default="/tmp/replay_gate/decide_cache.json")
    parser.add_argument("--out", required=True)
    report = asyncio.run(_main(parser.parse_args(argv)))
    print(json.dumps({k: report[k] for k in ("verdict", "reasons", "counts")}, indent=1))


if __name__ == "__main__":
    main()
