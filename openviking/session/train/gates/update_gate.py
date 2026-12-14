# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Backtest an Experience DAG update on this run's Trajectories before it is written.

Experience reaches the agent only through delivered advice, so a Trajectory whose
delivered advice set would not change under the new DAG keeps its recorded result.
Each Trajectory is read from its final execution snapshot (recorded slot values) and the
delivered advice slots of its ``action_scores``; there is no per-step replay:

- a0: advice under the old DAG d0. When the Trajectory ran on d0 itself this is the recorded
  delivery; otherwise d0 is advanced on the recorded values.
- a1: d1 advanced on the same values. A delivered advice proves its ancestors held when it
  was delivered, so each one adds an evaluation with those ancestor values forced (final
  values alone miss early-dialogue advice).
- Both are calibrated on the Trajectory's own version d_tau: advice this view emits on d_tau
  but history never delivered is removed, delivered advice it misses is restored.
- p: difference of (slot, advice text) between a1 and a0; delivery steps are ignored.

Values are cached per (Trajectory, node content hash): unchanged nodes reuse recorded
answers; new or rewritten information nodes are asked in one decide call per Trajectory
(state = the Trajectory content). A judge scores sampled changed Trajectories; with
score = (alpha*sum(gain) - beta*sum(loss)) / N the update is accepted if score > 0, held as
neutral (not written) if score == 0 within
SCORE_EPSILON, and rejected if score < 0.

Before the backtest, new or reworded rule pairs that Z3 shows can fire together are sent to the
judge once; a contradictory pair rejects the update. A non-equivalent change that no Trajectory
exercises is held as neutral; with no backtest Trajectory at all it is accepted unjudged. Reports distinguish unchanged compiled DAG definitions
from changed definitions with no advice difference observed in the available Trajectory views.

Unlike the offline validation, the judge receives no gold actions: only the stored
evaluation evidence, the Trajectory content and its result.
"""

from __future__ import annotations

import asyncio
import hashlib
import json
from dataclasses import dataclass, field
from typing import Any, Awaitable, Callable, ClassVar

from openviking.models.vlm.llm import parse_json_from_response
from openviking.session.memory.dataclass import MemoryFile
from openviking.session.memory.experience.dag import (
    MAX_EVIDENCE_SUMMARY_CHARS,
    Dag,
    DagInstance,
    StateProbe,
)
from openviking.session.memory.experience.smt import (
    co_firing_rule_pairs,
    grounding_hash,
    relevant_unassigned_variables,
    solve_delivery_witness,
)
from openviking.session.memory.experience.state import serialize_state
from openviking.session.train.domain import PolicySet, PolicyUpdatePlan
from openviking.session.train.gates.experience_replay import (
    _advance,
    _compile,
    _info_slots,
    _proven_dag_equivalent,
    _valid_values,
)
from openviking.session.train.interfaces import SemanticGradient
from openviking_cli.utils import get_logger
from openviking_cli.utils.config.memory_config import ExperienceUpdateGateConfig

logger = get_logger(__name__)

REJECTED_KEY = "update_gate_rejected"
NEUTRAL_KEY = "update_gate_neutral"
REPORT_KEY = "update_gate"
SCORE_EPSILON = 1e-9

node_hash = grounding_hash


def _experience_name(uri: str) -> str:
    return uri.rstrip("/").rsplit("/", 1)[-1].removesuffix(".md")


def _infos(dag: Dag) -> list[Any]:
    info_names = _info_slots(dag)
    return [node for _, node in sorted(dag.nodes.items()) if node.slot_name in info_names]


def _action_texts(dag: Dag) -> dict[str, str]:
    """Advice text per slot, the same rule as recorded deliveries (instruction or description)."""
    return {
        node.slot_name: str(
            getattr(node.slot_provider, "instruction", None) or node.action_description()
        ).strip()
        for node in dag.nodes.values()
        if hasattr(node, "slot_provider")
    }


def forced_ancestor_values(
    dag: Dag, slot: str, recorded_values: dict[str, Any] | None = None
) -> dict[str, bool | int | str]:
    """Variable values of a Z3 witness snapshot that triggers ``slot`` on ``dag``."""
    if not dag.smt_source.strip():
        return {}
    valid_recorded = _valid_values(dag, recorded_values or {}, set())
    witness = solve_delivery_witness(dag, slot, valid_recorded)
    return witness if witness is not None else {}


@dataclass(slots=True)
class BacktestTrajectory:
    id: str
    task: str
    reward: float
    exp_oid: str | None
    slot_values: dict[str, Any]
    delivered: list[str]
    content: str
    evaluation: Any = None
    scored: frozenset[str] = frozenset()  # slots with an explicit useful / not_useful score


def backtest_trajectory(memory: MemoryFile, experience_uri: str) -> BacktestTrajectory | None:
    """Read the final execution snapshot of one Experience from a Trajectory memory."""
    fields = memory.extra_fields
    name = _experience_name(experience_uri)
    execution = (fields.get("experience_execution") or {}).get(name)
    if not isinstance(execution, dict):
        return None  # the Experience never ran here
    actions = [
        action
        for group in fields.get("action_scores") or []
        if isinstance(group, dict)
        and _experience_name(str(group.get("experience_uri") or "")) == name
        for action in group.get("actions") or []
        if isinstance(action, dict) and action.get("slot_name")
    ]
    delivered = [str(action["slot_name"]) for action in actions]
    evaluation = fields.get("evaluation") or {}
    passed = evaluation.get("passed") if isinstance(evaluation, dict) else None
    if passed is None:
        passed = fields.get("outcome") == "success"
    return BacktestTrajectory(
        id=str(memory.uri),
        task=serialize_state(fields.get("task_spec"))
        if fields.get("task_spec")
        else str(memory.uri),
        reward=1.0 if passed else 0.0,
        exp_oid=execution.get("exp_oid"),
        slot_values=dict(execution.get("slot_values") or {}),
        delivered=list(dict.fromkeys(delivered)),
        content=memory.content or "",
        evaluation={"evaluation": evaluation, "feedback": fields.get("feedback")},
        scored=frozenset(
            str(action["slot_name"]) for action in actions if action.get("score") in (1, -1)
        ),
    )


def advice_diff(a0: dict[str, str], a1: dict[str, str]) -> list[dict[str, Any]]:
    """p: added / removed / rewritten advice by slot and text."""
    out = []
    for slot in sorted(set(a0) | set(a1)):
        old, new = a0.get(slot), a1.get(slot)
        kind = "added" if old is None else "removed" if new is None else "rewritten"
        if old != new:
            out.append({"slot": slot, "type": kind, "old_text": old, "new_text": new})
    return out


_ABSOLUTE_PROMPT = """You evaluate an agent Trajectory that already ran.
Experience affects the agent only through injected advice ([Experience Reminder]).
Two advice versions are compared: A0 (old) and A1 (new). They differ only on the items in
`diff`; all other advice is identical. Estimate the probability that the task succeeds if the
agent ran with A1 (p1) and with A0 (p0). The recorded result r was obtained with the historical
advice; if A0 equals the historical advice, p0 should agree with r.
Advice is only a reminder and may be ignored; when the difference is irrelevant to the decisive
writes or judgments of this task, p1 should be close to p0.
No gold/expected actions are provided: rely on the evaluation evidence, the Trajectory and r.
Return only JSON: {"p1": <0..1>, "p0": <0..1>, "reason": "<one sentence>", "key_step": <string or null>}"""

_PAIRWISE_PROMPT = """You evaluate an agent Trajectory that already ran.
Experience affects the agent only through injected advice ([Experience Reminder]).
Two advice versions X and Y are compared; they differ only on the items in `diff`, all other
advice is identical. The recorded result r was obtained with the historical advice.
Which version makes the task more likely to succeed? Advice is only a reminder and may be
ignored; when the difference is irrelevant to the decisive writes or judgments, answer tie.
No gold/expected actions are provided: rely on the evaluation evidence, the Trajectory and r.
Return only JSON: {"winner": "X"|"Y"|"tie", "confidence": <0..1>, "reason": "<one sentence>", "key_step": <string or null>}"""


_CONFLICT_PROMPT = """You check an agent guidance specification for contradictory instructions.
Each pair lists two rules whose instructions can be delivered to the agent at the same time,
with the trigger formula of each rule. A pair conflicts only if, in some situation where both
trigger, following one instruction necessarily violates the other. Different focus, overlap or
redundancy is not a conflict.
Return JSON only: {"conflicts": [{"rules": ["<rule_a>", "<rule_b>"], "reason": "<one sentence>"}]}
with an empty list when no pair conflicts."""


def x_is_new(trajectory_id: str) -> bool:
    """Fixed, logged position of the new version in pairwise prompts."""
    return int(hashlib.sha1(trajectory_id.encode()).hexdigest()[0], 16) % 2 == 0


def gain_and_loss(
    mode: str, judgment: dict[str, Any], reward: float, same_version: bool, trajectory_id: str
) -> tuple[float, float]:
    """Asymmetric terms of one Trajectory (design section 3)."""
    if mode == "pairwise":
        winner = judgment.get("winner")
        confidence = float(judgment.get("confidence") or 0)
        if winner not in ("X", "Y"):
            return 0.0, 0.0
        new_wins = (winner == "X") == x_is_new(trajectory_id)
        return (confidence, 0.0) if new_wins else (0.0, confidence)
    p1 = min(max(float(judgment["p1"]), 0.0), 1.0)
    delta = p1 - min(max(float(judgment.get("p0", reward)), 0.0), 1.0)
    if same_version:
        # Measured against the judge's own p0, so an "irrelevant" p1 == p0 < 1 is no loss;
        # the recorded r still fixes the side: a success can only lose, a failure only gain.
        return (max(delta, 0.0), 0.0) if reward < 1 else (0.0, max(0.0, -delta))
    return (max(delta, 0.0), max(0.0, -delta))


def gate_score(gains: list[float], losses: list[float], n: int, alpha: float, beta: float) -> float:
    return (alpha * sum(gains) - beta * sum(losses)) / n if n else 0.0


def gate_verdict(score: float) -> str:
    if abs(score) < SCORE_EPSILON:
        return "neutral"
    return "accept" if score > 0 else "reject"


def sample_for_slots(
    affected: dict[str, list[BacktestTrajectory]], per_slot: int, per_outcome: int
) -> list[BacktestTrajectory]:
    """Per changed slot: <= per_outcome failures and successes, distinct tasks first.

    Trajectories that scored the slot go first so the evidence behind the old advice is judged.
    """
    chosen: dict[str, BacktestTrajectory] = {}
    for slot in sorted(affected):
        ordered = sorted(
            affected[slot],
            key=lambda t: (slot not in t.scored, hashlib.sha1(t.id.encode()).hexdigest()),
        )
        picked: list[BacktestTrajectory] = []
        for distinct in (True, False):
            for trajectory in ordered:
                if len(picked) >= per_slot or trajectory in picked:
                    continue
                same = [p for p in picked if (p.reward >= 1) == (trajectory.reward >= 1)]
                if len(same) >= per_outcome:
                    continue
                if distinct and any(p.task == trajectory.task for p in picked):
                    continue
                picked.append(trajectory)
        chosen.update((t.id, t) for t in picked)
    return [chosen[key] for key in sorted(chosen)]


@dataclass(slots=True)
class ExperienceUpdateGate:
    """PolicyUpdateGate: empty the plan (and say why) when an update scores <= 0."""

    ENABLED: ClassVar[bool] = True

    config: ExperienceUpdateGateConfig
    trajectories: list[MemoryFile]
    decider: Any  # ExperienceDagDecider-compatible decide(instances, state=...)
    judge: Any  # VLM with get_completion_async
    load_content: Callable[[str, str], Awaitable[str | None]]  # (experience_uri, exp_oid)
    slot_cache: dict[tuple[str, str], Any] = field(default_factory=dict)
    judge_cache: dict[str, dict[str, Any]] = field(default_factory=dict)
    counts: dict[str, int] = field(
        default_factory=lambda: {
            "decide_calls": 0,
            "judge_calls": 0,
            "judge_cache_hits": 0,
            "conflict_calls": 0,
        }
    )
    _versions: dict[tuple[str, str], tuple[str, Dag] | None] = field(default_factory=dict)
    # Gain already credited per Trajectory by written updates of this learning pass. The judge
    # anchors p0 on the recorded failure even when an earlier chunk already wrote the fix, so
    # without this every later chunk touching the same slot is credited the same fix again.
    credited: dict[str, float] = field(default_factory=dict)

    async def validate(
        self,
        plan: PolicyUpdatePlan,
        gradients: list[SemanticGradient],
        policy_set: PolicySet,
        context: Any,
    ) -> PolicyUpdatePlan:
        del gradients, context
        if not self.config.enabled:
            return plan
        reports = []
        for item in plan.items:
            if item.kind != "upsert" or item.memory_type != "experiences" or not item.target_uri:
                continue
            current = next((p for p in policy_set.policies if p.uri == item.target_uri), None)
            before = (
                item.before_content
                if item.before_content is not None
                else (current.content if current else None)
            )
            if before is None or item.after_content is None:
                continue  # ponytail: a new Experience has no old advice to compare against
            reports.append(await self.evaluate(item.target_uri, before, item.after_content))
            r = reports[-1]
            logger.warning(
                "Experience update gate %s: %s score=%s conflicts=%d reason=%s",
                r.get("verdict"),
                item.target_uri,
                r.get("score"),
                len(r.get("conflicts") or []),
                r.get("reason", ""),
            )
        metadata = {**plan.metadata, REPORT_KEY: reports}
        verdicts = {r["verdict"] for r in reports}
        # Reject wins over neutral; either way nothing in this plan is written.
        held = (
            REJECTED_KEY if "reject" in verdicts else NEUTRAL_KEY if "neutral" in verdicts else None
        )
        if held is not None:
            metadata[held] = True
            return PolicyUpdatePlan(
                items=[], metadata=metadata, read_policy_uris=plan.read_policy_uris
            )
        return PolicyUpdatePlan(
            items=plan.items, metadata=metadata, read_policy_uris=plan.read_policy_uris
        )

    def credit(self, reports: list[dict[str, Any]]) -> None:
        """Credit accepted gains once the update is written; a replanned validate must not."""
        for report in reports:
            if report.get("verdict") != "accept":
                continue
            for row in report.get("judged") or []:
                if "error" not in row:
                    tid = row["trajectory"]
                    self.credited[tid] = self.credited.get(tid, 0.0) + row["gain"]

    async def _dag_tau(self, uri: str, oid: str | None, d0_content: str, d0: Dag) -> Dag | None:
        if oid is None:
            return None
        if (uri, oid) not in self._versions:
            content = await self.load_content(uri, oid)
            self._versions[(uri, oid)] = (
                None
                if content is None
                else (content, d0 if content == d0_content else _compile(content))
            )
        version = self._versions[(uri, oid)]
        if version is None:
            return None
        content, dag = version
        return d0 if content == d0_content else dag

    def _emit(self, uri: str, dag: Dag, values: dict[str, Any]) -> tuple[dict[str, str], set[int]]:
        return _advance(uri, dag, _valid_values(dag, values, set()))

    async def advice_sets(
        self, uri: str, trajectory: BacktestTrajectory, d_tau: Dag, d0: Dag, d1: Dag
    ) -> tuple[dict[str, str], dict[str, str]]:
        """(a0, a1) as {slot: advice text} for one Trajectory."""
        valid_recorded_tau = _valid_values(d_tau, trajectory.slot_values, set())
        for node in _infos(d_tau):  # seed: recorded final answers; absent = asked, unknown
            if (
                isinstance(node.slot_provider, StateProbe)
                and node.slot_name not in valid_recorded_tau
            ):
                continue
            self.slot_cache.setdefault(
                (trajectory.id, node_hash(node)), valid_recorded_tau.get(node.slot_name)
            )
        # One evaluation on the final values, plus one per delivered advice with a Z3 witness
        # snapshot that triggers it under d_tau (preferring recorded values) and any Mode B
        # action variable left unset (emitted only while its result is unknown).
        moments: list[dict[str, Any]] = [{}]
        for s in trajectory.delivered:
            matching = [a for a in d_tau.assertions if a.slot_name == s]
            if not matching:
                continue
            witness = solve_delivery_witness(d_tau, s, valid_recorded_tau)
            if witness is None:
                continue
            resolves_vars = {a.resolves_var for a in matching if a.resolves_var is not None}
            moment: dict[str, Any] = {}
            for var in d_tau.variables:
                h = node_hash(var)
                if var.name in witness:
                    moment[h] = witness[var.name]
                elif var.name in resolves_vars or var.name in valid_recorded_tau:
                    moment[h] = None
            moments.append(moment)

        def emitted(dag: Dag) -> tuple[dict[str, str], list[Any]]:
            """Advice over all moments, and uncached nodes some moment's frontier waits on."""
            nodes = [(n, node_hash(n)) for n in _infos(dag)]
            cache = {h: self.slot_cache.get((trajectory.id, h)) for _, h in nodes}
            missing = [
                n
                for n, h in nodes
                if not isinstance(n.slot_provider, StateProbe)
                and (trajectory.id, h) not in self.slot_cache
            ]
            missing_names = {n.slot_name for n in missing}
            ids = {n.id for n in missing}
            out: dict[str, str] = {}
            need_names: set[str] = set()
            for forced in moments:
                values = {}
                for node, key in nodes:
                    value = forced[key] if key in forced else cache[key]
                    if value is not None:
                        values[node.slot_name] = value
                valid_vals = _valid_values(dag, values, set())
                actions, frontier = _advance(uri, dag, valid_vals)
                out.update(actions)
                if missing_names:
                    if dag.smt_source.strip():
                        need_names |= relevant_unassigned_variables(dag, valid_vals) & missing_names
                    elif frontier & ids:
                        need_names |= {dag.nodes[nid].slot_name for nid in (frontier & ids)}
            return out, [n for n in missing if n.slot_name in need_names]

        targets = [d1] if d_tau is d0 else [d1, d0]
        asks = [(dag, missing) for dag in targets for missing in [emitted(dag)[1]] if missing]
        if asks:
            await self._ask(uri, trajectory, asks)

        tau_texts = _action_texts(d_tau)
        delivered = {s: tau_texts[s] for s in trajectory.delivered if s in tau_texts}
        # The final-snapshot view is calibrated on d_tau itself: what it emits there but history
        # never delivered is removed, and delivered advice it misses is restored, on both sides.
        replayed = set(emitted(d_tau)[0].items())
        extra, lost = replayed - set(delivered.items()), set(delivered.items()) - replayed
        self.counts["calibrated_extra"] = self.counts.get("calibrated_extra", 0) + len(extra)
        self.counts["calibrated_lost"] = self.counts.get("calibrated_lost", 0) + len(lost)

        def calibrate(actions: dict[str, str], dag: Dag) -> dict[str, str]:
            texts = _action_texts(dag)
            out = {s: x for s, x in actions.items() if (s, x) not in extra}
            out.update({s: x for s, x in lost if texts.get(s) == x})
            return out

        a1 = calibrate(emitted(d1)[0], d1)
        a0 = delivered if d_tau is d0 else calibrate(emitted(d0)[0], d0)
        return a0, a1

    async def _ask(
        self, uri: str, trajectory: BacktestTrajectory, asks: list[tuple[Dag, list[Any]]]
    ) -> None:
        """One decide call per Trajectory for the uncached information nodes of d1 (and d0).

        A node shared by both DAGs is asked once; each DAG is its own instance because a
        rewritten node keeps its slot name.
        """
        seen: set[str] = set()
        parts = []
        for index, (dag, nodes) in enumerate(asks):
            fresh = [n for n in nodes if node_hash(n) not in seen]
            seen.update(node_hash(n) for n in fresh)
            if fresh:
                ask = Dag(applicability=dag.applicability, nodes={n.id: n for n in fresh})
                parts.append((f"{uri}#{index}" if len(asks) > 1 else uri, fresh, ask))
        self.counts["decide_calls"] += 1
        try:
            values = await self.decider.decide(
                [DagInstance(experience_uri=key, dag=ask) for key, _, ask in parts],
                state={"trajectory": trajectory.content[: self.config.max_state_chars]},
            )
        except Exception:
            return  # A failed call is not an answer; leave slots uncached for a later evaluation.
        if not isinstance(values, dict):
            return
        for key, nodes, ask in parts:
            answered = values.get(key, {})
            if not isinstance(answered, dict):
                continue
            valid = _valid_values(ask, answered, set())
            for node in nodes:
                name = node.slot_name
                if name not in answered or answered[name] is None or name in valid:
                    self.slot_cache[(trajectory.id, node_hash(node))] = valid.get(name)

    async def evaluate(self, uri: str, before: str, after: str) -> dict[str, Any]:
        d0, d1 = _compile(before), _compile(after)
        dag_changed = d0.model_dump(mode="json", exclude={"smt_source"}) != d1.model_dump(
            mode="json", exclude={"smt_source"}
        )
        smt_equivalent = True if not dag_changed else _proven_dag_equivalent(d0, d1)
        report: dict[str, Any] = {
            "target_uri": uri,
            "verdict": "accept",
            "score": None,
            # Definition equality (excluding raw smt_source formatting/comments).
            "dag_changed": dag_changed,
            "smt_equivalent": smt_equivalent,
        }
        pool = [t for m in self.trajectories if (t := backtest_trajectory(m, uri)) is not None]
        report["trajectories"] = len(pool)
        if smt_equivalent:
            report["changed_trajectories"] = 0
            report["judged"] = []
            report["reason"] = (
                "SMT rules logically equivalent with unchanged applicability; no judge evaluation"
                if dag_changed
                else "compiled DAG unchanged; no judge evaluation"
            )
            return {**report, "calls": dict(self.counts)}
        conflicts = await self._rule_conflicts(d0, d1)
        if conflicts:
            report.update(
                verdict="reject",
                changed_trajectories=0,
                judged=[],
                conflicts=conflicts,
                candidate_content=after,
                reason="rules that can fire together give contradictory instructions",
            )
            return {**report, "calls": dict(self.counts)}
        # Trajectories are independent (slot_cache is keyed by Trajectory id), so their
        # decide/judge calls run concurrently; gather keeps the serial result order.
        limit = asyncio.Semaphore(self.config.max_concurrency)

        async def replay(trajectory: BacktestTrajectory) -> tuple | None:
            async with limit:
                d_tau = await self._dag_tau(uri, trajectory.exp_oid, before, d0)
                if d_tau is None:
                    return None
                a0, a1 = await self.advice_sets(uri, trajectory, d_tau, d0, d1)
            p = advice_diff(a0, a1)
            return (trajectory, d_tau is d0, p, a0, a1) if p else None

        changed: list[tuple[BacktestTrajectory, bool, list[dict[str, Any]], dict, dict]] = [
            row for row in await asyncio.gather(*map(replay, pool)) if row is not None
        ]
        report["changed_trajectories"] = len(changed)
        if not changed:
            report["judged"] = []
            if not pool:
                report["reason"] = "no backtest Trajectory available; DAG changes were not judged"
                return {**report, "calls": dict(self.counts)}
            # Not SMT-equivalent yet no Trajectory exercises the difference: the change only
            # affects unverified states, so hold it until some Trajectory covers them.
            report["verdict"] = "neutral"
            report["candidate_content"] = after
            report["reason"] = (
                "no advice difference observed in the available Trajectory views; "
                "non-equivalent change only affects uncovered states, held"
            )
            return {**report, "calls": dict(self.counts)}
        affected: dict[str, list[BacktestTrajectory]] = {}
        by_id = {t.id: (t, same, p, a0, a1) for t, same, p, a0, a1 in changed}
        for trajectory, _, p, _, _ in changed:
            for item in p:
                affected.setdefault(item["slot"], []).append(trajectory)
        sampled = sample_for_slots(
            affected, self.config.max_trajectories_per_slot, self.config.max_per_outcome
        )

        async def judge(trajectory: BacktestTrajectory) -> dict[str, Any] | None:
            _, same, p, a0, a1 = by_id[trajectory.id]
            async with limit:
                return await self._judge(trajectory, same, p, a0, a1)

        judgments = await asyncio.gather(*map(judge, sampled))
        gains, losses, judged = [], [], []
        for trajectory, judgment in zip(sampled, judgments, strict=True):
            _, same, p, a0, a1 = by_id[trajectory.id]
            if judgment is None:
                judged.append({"trajectory": trajectory.id, "error": "judge failed"})
                continue
            raw_gain, loss = gain_and_loss(
                self.config.judge_mode, judgment, trajectory.reward, same, trajectory.id
            )
            already = self.credited.get(trajectory.id, 0.0)
            gain = max(0.0, raw_gain - already)
            gains.append(gain)
            losses.append(loss)
            judged.append(
                {
                    "trajectory": trajectory.id,
                    "reward": trajectory.reward,
                    "slots": sorted({item["slot"] for item in p}),
                    "gain": gain,
                    "loss": loss,
                    **({"raw_gain": raw_gain, "credited_before": already} if already else {}),
                    "reason": str(judgment.get("reason") or "")[:300],
                    # Raw judge estimates, so a verdict can be audited after the run.
                    **{
                        k: judgment[k]
                        for k in ("p0", "p1", "winner", "confidence")
                        if k in judgment
                    },
                    **(
                        {"x_is_new": x_is_new(trajectory.id)}
                        if self.config.judge_mode == "pairwise"
                        else {}
                    ),
                }
            )
        score = gate_score(gains, losses, len(pool), self.config.alpha, self.config.beta)
        report.update(
            score=score,
            verdict=gate_verdict(score),
            judge_mode=self.config.judge_mode,
            alpha=self.config.alpha,
            beta=self.config.beta,
            slots={slot: len(ts) for slot, ts in sorted(affected.items())},
            judged=judged,
        )
        if report["verdict"] != "accept":
            # Not written anywhere else; kept so a counterfactual rollout can test it.
            report["candidate_content"] = after
        return {**report, "calls": dict(self.counts)}

    async def _rule_conflicts(self, d0: Dag, d1: Dag) -> list[dict[str, Any]]:
        """Co-firing rule pairs of d1 that are new or reworded and that the judge finds contradictory."""
        t0, t1 = _action_texts(d0), _action_texts(d1)
        old_pairs = set(co_firing_rule_pairs(d0))
        pairs = [
            (a, b)
            for a, b in co_firing_rule_pairs(d1)
            if (a, b) not in old_pairs or t0.get(a) != t1[a] or t0.get(b) != t1[b]
        ]
        if not pairs:
            return []
        exprs = {a.rule_id: a.expr for a in d1.assertions}
        data = {
            "pairs": [
                {
                    "rules": [a, b],
                    "instructions": [t1[a], t1[b]],
                    "triggers": [exprs[a], exprs[b]],
                }
                for a, b in pairs
            ]
        }
        messages = [
            {"role": "system", "content": _CONFLICT_PROMPT},
            {"role": "user", "content": json.dumps(data, ensure_ascii=False, sort_keys=True)},
        ]
        key = hashlib.sha1(serialize_state(["conflicts", messages]).encode()).hexdigest()
        if key in self.judge_cache:
            self.counts["judge_cache_hits"] += 1
            parsed = self.judge_cache[key]
        else:
            self.counts["conflict_calls"] += 1
            try:
                response = await self.judge.get_completion_async(
                    messages=messages, thinking=False, max_tokens=2048
                )
                parsed = parse_json_from_response(response)
            except Exception:
                return []  # ponytail: fail open; the backtest still judges the update
            if not isinstance(parsed, dict) or not isinstance(parsed.get("conflicts"), list):
                return []
            self.judge_cache[key] = parsed
        allowed = {frozenset(p) for p in pairs}
        return [
            {"rules": list(c["rules"]), "reason": str(c.get("reason", ""))}
            for c in parsed["conflicts"]
            if isinstance(c, dict)
            and isinstance(c.get("rules"), list)
            and frozenset(map(str, c["rules"])) in allowed
        ]

    async def _judge(
        self,
        trajectory: BacktestTrajectory,
        same_version: bool,
        p: list[dict[str, Any]],
        a0: dict[str, str],
        a1: dict[str, str],
    ) -> dict[str, Any] | None:
        mode = self.config.judge_mode
        data: dict[str, Any] = {
            "evaluation_evidence": trajectory.evaluation,
            "recorded_result_r": trajectory.reward,
            "trajectory": trajectory.content[: self.config.max_state_chars],
            "historical_advice_slots": trajectory.delivered,
        }
        if mode == "pairwise":
            new_is_x = x_is_new(trajectory.id)
            x, y = (a1, a0) if new_is_x else (a0, a1)
            data |= {
                "X_advice": x,
                "Y_advice": y,
                "diff": [
                    {
                        "slot": d["slot"],
                        "X": d["new_text" if new_is_x else "old_text"],
                        "Y": d["old_text" if new_is_x else "new_text"],
                    }
                    for d in p
                ],
            }
            prompt = _PAIRWISE_PROMPT
        else:
            data |= {
                "A0_advice": a0,
                "A1_advice": a1,
                "A0_equals_historical_advice": same_version,
                "diff": p,
            }
            prompt = _ABSOLUTE_PROMPT
        try:
            messages = [
                {"role": "system", "content": prompt},
                {
                    "role": "user",
                    "content": json.dumps(data, ensure_ascii=False, default=str, sort_keys=True),
                },
            ]
            # A replan may retain the same diff while changing its applicable advice or evidence.
            key = hashlib.sha1(serialize_state([trajectory.id, messages]).encode()).hexdigest()
            if key in self.judge_cache:
                self.counts["judge_cache_hits"] += 1
                return self.judge_cache[key]
            self.counts["judge_calls"] += 1
            response = await self.judge.get_completion_async(
                messages=messages,
                thinking=False,
                max_tokens=2048,
            )
            parsed = parse_json_from_response(response)
        except Exception:
            return None
        if not isinstance(parsed, dict):
            return None
        valid = (
            parsed.get("winner") in ("X", "Y", "tie")
            and isinstance(parsed.get("confidence"), (int, float))
            if mode == "pairwise"
            else isinstance(parsed.get("p1"), (int, float))
        )
        if not valid:
            return None
        self.judge_cache[key] = parsed
        return parsed


def rejection_evidence(report: dict[str, Any]) -> dict[str, Any]:
    """Compact reason attached to rejected Trajectories for the next merge."""
    worst = sorted(
        (j for j in report.get("judged", []) if "error" not in j),
        key=lambda j: j["gain"] - j["loss"],
    )[:5]
    summary = {
        "score": report.get("score"),
        "conflicts": report.get("conflicts"),
        "slots": report.get("slots"),
        "evidence": [
            {
                "trajectory": j["trajectory"],
                "slots": j["slots"],
                "loss": j["loss"],
                "reason": j["reason"],
            }
            for j in worst
        ],
    }
    return {
        "id": "experience_update_gate:rejection",
        "kind": "experience_update_gate",
        "summary": (
            "A previous Experience update merged from these Trajectories was rejected by the "
            "backtest gate (score < 0 or contradictory co-firing rules). Avoid repeating the "
            "harmful advice changes: " + json.dumps(summary, ensure_ascii=False, default=str)
        )[:MAX_EVIDENCE_SUMMARY_CHARS],
    }
