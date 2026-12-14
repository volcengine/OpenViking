# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Experience update gate with fake decider/judge (no network)."""

from __future__ import annotations

import asyncio
import json
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from test_case_experience_pipeline import setup_observation as setup_observation
from test_external_case_learning import cases as cases  # noqa: F401  (fixture)
from test_external_case_learning import states

from openviking.session.compressor_v3 import _claim_batch_id
from openviking.session.memory.dataclass import MemoryFile
from openviking.session.train.components.trajectory_lifecycle import trajectory_archive_uri
from openviking.session.train.domain import ExperienceSet, PolicyPlanItem, PolicyUpdatePlan
from openviking.session.train.gates.experience_replay import _by_slot, _compile
from openviking.session.train.gates.update_gate import (
    NEUTRAL_KEY,
    REJECTED_KEY,
    BacktestTrajectory,
    ExperienceUpdateGate,
    backtest_trajectory,
    gain_and_loss,
    gate_score,
    gate_verdict,
    node_hash,
    rejection_evidence,
    sample_for_slots,
    x_is_new,
)
from openviking_cli.utils.config.memory_config import ExperienceUpdateGateConfig, MemoryConfig


def test_sample_for_slots_judges_trajectories_that_scored_the_slot():
    def traj(i, task, scored=()):
        return BacktestTrajectory(
            id=f"t{i}",
            task=task,
            reward=1.0,
            exp_oid=None,
            slot_values={},
            delivered=["s"],
            content="",
            scored=frozenset(scored),
        )

    unscored = [traj(i, f"other{i}") for i in range(10)]
    useful = traj(99, "lookup", scored={"s"})
    picked = sample_for_slots({"s": [*unscored, useful]}, per_slot=6, per_outcome=3)
    assert useful in picked and len(picked) == 3


URI = "viking://user/default/memories/experiences/x.md"
OID = "a" * 40
OLD = """(set-info :applicability "airline")
(declare-datatypes ((Kleene 0)) (((KTrue) (KFalse) (KUnknown))))
(declare-const modify Kleene)
(set-info :check-modify "user asks to modify")
(declare-const rules_checked Kleene)
(set-info :check-rules_checked "rules checked")
(declare-const _ack Bool)
(set-info :tell-remind_rules "basic economy can change cabin")
(assert (! (=> (and (= modify KTrue) (= rules_checked KFalse)) _ack) :named remind_rules))
"""
# Rewrites the delivered advice and adds advice behind a new check.
NEW = """(set-info :applicability "airline")
(declare-datatypes ((Kleene 0)) (((KTrue) (KFalse) (KUnknown))))
(declare-const modify Kleene)
(set-info :check-modify "user asks to modify")
(declare-const rules_checked Kleene)
(set-info :check-rules_checked "rules checked")
(declare-const wants_done Kleene)
(set-info :check-wants_done "agent is about to end the conversation")
(declare-const _ack Bool)
(set-info :tell-remind_rules "basic economy cannot change flights")
(assert (! (=> (and (= modify KTrue) (= rules_checked KFalse)) _ack) :named remind_rules))
(set-info :tell-remind_report "summarize the result before done")
(assert (! (=> (= wants_done KTrue) _ack) :named remind_report))
"""


ENUM_NEW = """(set-info :applicability "airline")
(declare-datatypes ((Kleene 0)) (((KTrue) (KFalse) (KUnknown))))
(declare-datatypes ((DoneState 0)) (((done) (continue) (DoneStateUnknown))))
(set-info :choices-DoneState "{\\"done\\": \\"Ready to finish\\", \\"continue\\": \\"Still working\\"}")
(declare-const modify Kleene)
(set-info :check-modify "user asks to modify")
(declare-const rules_checked Kleene)
(set-info :check-rules_checked "rules checked")
(declare-const wants_done DoneState)
(set-info :check-wants_done "agent is about to end the conversation")
(declare-const _ack Bool)
(set-info :tell-remind_rules "basic economy cannot change flights")
(assert (! (=> (and (= modify KTrue) (= rules_checked KFalse)) _ack) :named remind_rules))
(set-info :tell-remind_report "summarize the result before done")
(assert (! (=> (= wants_done done) _ack) :named remind_report))
"""


def trajectory(name, *, passed, values, delivered, oid=OID):
    return MemoryFile(
        uri=f"viking://user/default/memories/trajectories/x/inbox/20261104_{name}.md",
        memory_type="trajectories",
        content=f"dialogue of {name}",
        extra_fields={
            "experience_execution": {"x": {"exp_oid": oid, "slot_values": values}},
            "action_scores": [
                {"experience_uri": URI, "actions": [{"slot_name": s} for s in delivered]}
            ],
            "evaluation": {"passed": passed},
            "task_spec": {"task": name},
        },
    )


class FakeDecider:
    def __init__(self, values):
        self.values, self.calls = values, []

    async def decide(self, instances, *, state):
        self.calls.append(sorted(n.slot_name for n in instances[0].dag.nodes.values()))
        return {instances[0].experience_uri: dict(self.values)}


class FakeJudge:
    def __init__(self, by_name):
        self.by_name, self.calls = by_name, 0

    async def get_completion_async(self, *, messages, **kwargs):
        self.calls += 1
        data = json.loads(messages[1]["content"])
        name = data["trajectory"].removeprefix("dialogue of ")
        return json.dumps(self.by_name[name])


def gate(memories, judge=None, decider=None, **config):
    async def load(uri, oid):
        return OLD if oid == OID else None

    return ExperienceUpdateGate(
        config=ExperienceUpdateGateConfig(enabled=True, **config),
        trajectories=memories,
        decider=decider or FakeDecider({"wants_done": False}),
        judge=judge or FakeJudge({}),
        load_content=load,
    )


def plan(after=NEW):
    item = PolicyPlanItem(
        kind="upsert",
        memory_type="experiences",
        target_name="x",
        target_uri=URI,
        before_content=OLD,
        after_content=after,
    )
    return PolicyUpdatePlan(items=[item], metadata={"optimizer": "test"})


SUCCESS = {
    "passed": True,
    "values": {"modify": True, "rules_checked": False},
    "delivered": ["remind_rules"],
}
FAILURE = {**SUCCESS, "passed": False}


def test_score_weights_losses_by_beta():
    assert gate_score([0.3], [0.2], 10, 1, 1) == pytest.approx(0.01)
    assert gate_score([0.3], [0.2], 10, 1, 2) == pytest.approx(-0.01)
    assert gate_score([], [], 0, 1, 2) == 0.0
    # Same version: P0 = r, so a success can only lose and a failure only gain.
    assert gain_and_loss("absolute", {"p1": 0.8}, 1.0, True, "t") == (0.0, pytest.approx(0.2))
    assert gain_and_loss("absolute", {"p1": 0.3}, 0.0, True, "t") == (0.3, 0.0)
    # Judged irrelevant (p1 == p0 < 1): no loss on a success, no gain on a failure.
    assert gain_and_loss("absolute", {"p1": 0.95, "p0": 0.95}, 1.0, True, "t") == (0.0, 0.0)
    assert gain_and_loss("absolute", {"p1": 0.1, "p0": 0.1}, 0.0, True, "t") == (0.0, 0.0)
    # The recorded result still fixes the side even if p0 disagrees with it.
    assert gain_and_loss("absolute", {"p1": 0.9, "p0": 0.5}, 1.0, True, "t") == (0.0, 0.0)
    assert gain_and_loss("absolute", {"p1": 0.2, "p0": 0.5}, 0.0, True, "t") == (0.0, 0.0)
    assert gain_and_loss("absolute", {"p1": 0.4, "p0": 0.7}, 1.0, False, "t") == (
        0.0,
        pytest.approx(0.3),
    )
    winner = "X" if x_is_new("t") else "Y"
    assert gain_and_loss("pairwise", {"winner": winner, "confidence": 0.6}, 1, False, "t") == (
        0.6,
        0.0,
    )
    assert gain_and_loss("pairwise", {"winner": "tie", "confidence": 0.9}, 1, False, "t") == (0, 0)


@pytest.mark.asyncio
@pytest.mark.parametrize("beta,verdict", [(1.0, "accept"), (2.0, "reject")])
async def test_beta_decides_between_gain_and_loss(beta, verdict):
    memories = [trajectory("s", **SUCCESS), trajectory("f", **FAILURE)]
    judge = FakeJudge({"s": {"p1": 0.8, "reason": "risk"}, "f": {"p1": 0.3, "reason": "fix"}})
    g = gate(memories, judge=judge, beta=beta)
    result = await g.validate(plan(), [], ExperienceSet(URI, []), None)
    (report,) = result.metadata["update_gate"]
    assert report["verdict"] == verdict
    assert report["dag_changed"] is True
    assert report["score"] == pytest.approx((0.3 - beta * 0.2) / 2)
    assert bool(result.items) == (verdict == "accept")
    assert result.metadata.get(REJECTED_KEY, False) == (verdict == "reject")
    assert {j["trajectory"].rsplit("_", 1)[-1] for j in report["judged"]} == {"s.md", "f.md"}


def test_verdict_has_three_bands_with_a_float_tolerance():
    assert gate_verdict(1e-6) == "accept"
    assert gate_verdict(0.0) == gate_verdict(1e-12) == gate_verdict(-1e-12) == "neutral"
    assert gate_verdict(-1e-6) == "reject"


@pytest.mark.asyncio
@pytest.mark.parametrize("p1_fail,verdict", [(0.3, "accept"), (0.2, "neutral"), (0.1, "reject")])
async def test_validate_writes_only_on_accept_and_flags_neutral_apart_from_reject(p1_fail, verdict):
    # beta=1: success loses 1-0.8=0.2 (inexact float), failure gains p1; 0.2 must be neutral.
    memories = [trajectory("s", **SUCCESS), trajectory("f", **FAILURE)]
    judge = FakeJudge({"s": {"p1": 0.8}, "f": {"p1": p1_fail}})
    result = await gate(memories, judge=judge, beta=1.0).validate(
        plan(), [], ExperienceSet(URI, []), None
    )
    (report,) = result.metadata["update_gate"]
    assert report["verdict"] == verdict
    assert bool(result.items) == (verdict == "accept")
    # Only a held candidate is kept in the report; an accepted one is in the Experience history.
    assert report.get("candidate_content") == (None if verdict == "accept" else NEW)
    assert result.metadata.get(NEUTRAL_KEY, False) == (verdict == "neutral")
    assert result.metadata.get(REJECTED_KEY, False) == (verdict == "reject")


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "after",
    [
        OLD.replace("can change cabin", "cannot change flights"),
        OLD.replace("user asks to modify", "user needs to modify"),
        OLD.replace("(= rules_checked KFalse)", "(= rules_checked KTrue)"),
        OLD.replace(':applicability "airline"', ':applicability "another scope"'),
    ],
    ids=["advice", "check_provider", "branch_polarity", "applicability"],
)
async def test_unaffected_trajectories_hold_unverified_change(after):
    # Non-equivalent change that no Trajectory exercises only affects uncovered states.
    memories = [trajectory("n", passed=True, values={"modify": False}, delivered=[])]
    judge = FakeJudge({})
    g = gate(memories, judge=judge)
    g.counts["judge_calls"] = 7  # Counts are cumulative across plans, not this report's judgments.
    result = await g.validate(plan(after), [], ExperienceSet(URI, []), None)
    (report,) = result.metadata["update_gate"]
    assert not result.items and judge.calls == 0
    assert report["changed_trajectories"] == 0 and report["dag_changed"] is True
    assert report["judged"] == [] and report["calls"]["judge_calls"] == 7
    assert report["verdict"] == "neutral" and report["score"] is None
    assert report["candidate_content"] == plan(after).items[0].after_content
    assert report["reason"].startswith("no advice difference observed")
    assert result.metadata.get(NEUTRAL_KEY) and not result.metadata.get(REJECTED_KEY)


@pytest.mark.asyncio
@pytest.mark.parametrize("after", [OLD, "\n; Formatting only\n" + OLD + "\n"])
async def test_identical_compiled_dag_is_distinct_from_unobserved_changes(after):
    # Independently compiled objects and source formatting do not change the definition.
    assert _compile(OLD) is not _compile(after)
    result = await gate([trajectory("s", **SUCCESS)]).validate(
        plan(after), [], ExperienceSet(URI, []), None
    )
    (report,) = result.metadata["update_gate"]
    assert report["dag_changed"] is False
    assert report["changed_trajectories"] == 0 and report["judged"] == []
    assert report["reason"] == "compiled DAG unchanged; no judge evaluation"
    assert report["verdict"] == "accept" and report["score"] is None and result.items
    assert report["calls"]["decide_calls"] == report["calls"]["judge_calls"] == 0


@pytest.mark.asyncio
async def test_changed_dag_without_history_remains_unjudged_not_neutral():
    result = await gate([]).validate(plan(), [], ExperienceSet(URI, []), None)
    (report,) = result.metadata["update_gate"]
    assert report["dag_changed"] is True and report["trajectories"] == 0
    assert report["judged"] == [] and report["changed_trajectories"] == 0
    assert report["verdict"] == "accept" and report["score"] is None and result.items
    assert not result.metadata.get(NEUTRAL_KEY) and not result.metadata.get(REJECTED_KEY)


@pytest.mark.asyncio
async def test_same_version_a0_is_history_and_unchanged_dag_has_empty_p():
    g = gate([trajectory("s", **SUCCESS)])
    d0 = _compile(OLD)
    t = backtest_trajectory(g.trajectories[0], URI)
    a0, a1 = await g.advice_sets(URI, t, d0, d0, _compile(OLD))
    assert a0 == {"remind_rules": "basic economy can change cabin"} == a1
    assert g.counts["decide_calls"] == 0


@pytest.mark.asyncio
async def test_slot_cache_asks_new_nodes_once_and_rewrites_change_the_key():
    old, new = _compile(OLD), _compile(NEW)
    rewritten = _compile(NEW.replace('"rules checked"', '"rules were checked"'))
    assert node_hash(_by_slot(old)["modify"]) == node_hash(_by_slot(new)["modify"])
    assert node_hash(_by_slot(new)["rules_checked"]) != node_hash(
        _by_slot(rewritten)["rules_checked"]
    )
    decider = FakeDecider({"wants_done": True})
    judge = FakeJudge({"s": {"p1": 1.0, "reason": "ok"}})
    g = gate([trajectory("s", **SUCCESS)], judge=judge, decider=decider)
    await g.validate(plan(), [], ExperienceSet(URI, []), None)
    assert decider.calls == [["wants_done"]]  # recorded answers are reused, new node asked
    report = (await g.validate(plan(), [], ExperienceSet(URI, []), None)).metadata["update_gate"]
    assert decider.calls == [["wants_done"]] and judge.calls == 1  # cache hits on replan
    assert report[0]["calls"]["judge_cache_hits"] == 1
    assert report[0]["slots"] == {"remind_report": 1, "remind_rules": 1}


@pytest.mark.asyncio
async def test_slot_cache_failure_is_not_cached_or_retried_until_next_evaluation():
    decider = SimpleNamespace(
        decide=AsyncMock(
            side_effect=[RuntimeError("temporary failure"), {URI: {"wants_done": True}}]
        )
    )
    g = gate([trajectory("s", **SUCCESS)], judge=FakeJudge({"s": {"p1": 1.0}}), decider=decider)
    key = (str(g.trajectories[0].uri), node_hash(_by_slot(_compile(NEW))["wants_done"]))

    await g.validate(plan(), [], ExperienceSet(URI, []), None)
    assert decider.decide.await_count == g.counts["decide_calls"] == 1
    assert key not in g.slot_cache

    await g.validate(plan(), [], ExperienceSet(URI, []), None)
    assert decider.decide.await_count == g.counts["decide_calls"] == 2
    assert g.slot_cache[key] is True
    await g.validate(plan(), [], ExperienceSet(URI, []), None)
    assert decider.decide.await_count == 2


@pytest.mark.asyncio
@pytest.mark.parametrize("result", [{}, {URI: {}}, {URI: {"wants_done": None}}])
async def test_slot_cache_preserves_successful_unknown(result):
    decider = SimpleNamespace(decide=AsyncMock(return_value=result))
    g = gate([trajectory("s", **SUCCESS)], judge=FakeJudge({"s": {"p1": 1.0}}), decider=decider)
    key = (str(g.trajectories[0].uri), node_hash(_by_slot(_compile(NEW))["wants_done"]))

    for _ in range(2):
        await g.validate(plan(), [], ExperienceSet(URI, []), None)
    assert key in g.slot_cache and g.slot_cache[key] is None
    assert decider.decide.await_count == 1


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "after,value",
    [(NEW, True), (NEW, False), (ENUM_NEW, "done"), (ENUM_NEW, "continue")],
    ids=["bool-true", "bool-false", "enum-done", "enum-continue"],
)
async def test_slot_cache_preserves_valid_boolean_and_enum_values(after, value):
    decider = SimpleNamespace(decide=AsyncMock(return_value={URI: {"wants_done": value}}))
    g = gate([trajectory("s", **SUCCESS)], judge=FakeJudge({"s": {"p1": 1.0}}), decider=decider)
    key = (str(g.trajectories[0].uri), node_hash(_by_slot(_compile(after))["wants_done"]))

    for _ in range(2):
        await g.validate(plan(after=after), [], ExperienceSet(URI, []), None)
    assert g.slot_cache[key] == value
    assert type(g.slot_cache[key]) is type(value)
    assert decider.decide.await_count == 1


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "after,result,value",
    [
        (NEW, None, True),
        (NEW, [], True),
        (NEW, "invalid response", True),
        (NEW, {URI: None}, True),
        (NEW, {URI: []}, True),
        (NEW, {URI: {"wants_done": "true"}}, True),
        (NEW, {URI: {"wants_done": 1}}, True),
        (ENUM_NEW, {URI: {"wants_done": "invalid choice"}}, "done"),
        (ENUM_NEW, {URI: {"wants_done": True}}, "done"),
    ],
    ids=[
        "top-level-none",
        "top-level-list",
        "top-level-string",
        "uri-none",
        "uri-list",
        "bool-string",
        "bool-int",
        "enum-invalid-choice",
        "enum-bool",
    ],
)
async def test_slot_cache_invalid_result_can_be_evaluated_again(after, result, value):
    decider = SimpleNamespace(decide=AsyncMock(side_effect=[result, {URI: {"wants_done": value}}]))
    g = gate([trajectory("s", **SUCCESS)], judge=FakeJudge({"s": {"p1": 1.0}}), decider=decider)
    key = (str(g.trajectories[0].uri), node_hash(_by_slot(_compile(after))["wants_done"]))

    await g.validate(plan(after=after), [], ExperienceSet(URI, []), None)
    assert key not in g.slot_cache
    assert decider.decide.await_count == 1
    await g.validate(plan(after=after), [], ExperienceSet(URI, []), None)
    assert g.slot_cache[key] == value
    assert decider.decide.await_count == 2


@pytest.mark.asyncio
async def test_slot_cache_keeps_valid_values_when_another_slot_is_invalid():
    t = trajectory("s", **SUCCESS)
    decider = SimpleNamespace(
        decide=AsyncMock(
            side_effect=[
                {URI: {"rules_checked": "false", "wants_done": True}},
                {URI: {"rules_checked": False}},
            ]
        )
    )
    g = gate([t], decider=decider)
    d0 = _compile(OLD)
    d1 = _compile(NEW.replace('"rules checked"', '"rules were checked"'))
    slots = _by_slot(d1)
    checked_key = (str(t.uri), node_hash(slots["rules_checked"]))
    done_key = (str(t.uri), node_hash(slots["wants_done"]))
    view = backtest_trajectory(t, URI)

    await g.advice_sets(URI, view, d0, d0, d1)
    assert checked_key not in g.slot_cache
    assert g.slot_cache[done_key] is True
    assert decider.decide.await_count == 1
    await g.advice_sets(URI, view, d0, d0, d1)
    assert g.slot_cache[checked_key] is False
    assert g.slot_cache[done_key] is True
    assert decider.decide.await_count == 2
    instance = decider.decide.await_args.args[0][0]
    assert {n.slot_name for n in instance.dag.nodes.values()} == {"rules_checked"}


@pytest.mark.asyncio
async def test_slot_cache_cancellation_propagates_without_caching():
    decider = SimpleNamespace(decide=AsyncMock(side_effect=asyncio.CancelledError))
    g = gate([trajectory("s", **SUCCESS)], judge=FakeJudge({"s": {"p1": 1.0}}), decider=decider)
    key = (str(g.trajectories[0].uri), node_hash(_by_slot(_compile(NEW))["wants_done"]))

    with pytest.raises(asyncio.CancelledError):
        await g.validate(plan(), [], ExperienceSet(URI, []), None)
    assert key not in g.slot_cache
    assert decider.decide.await_count == 1
    decider.decide.side_effect = None
    decider.decide.return_value = {URI: {"wants_done": True}}
    await g.validate(plan(), [], ExperienceSet(URI, []), None)
    assert g.slot_cache[key] is True
    assert decider.decide.await_count == 2


@pytest.mark.asyncio
async def test_delivered_advice_keeps_its_triggers_although_final_values_moved_on():
    # Final values no longer reach remind_rules (rules got checked later), but it was delivered.
    t = trajectory(
        "s", passed=True, values={"modify": True, "rules_checked": True}, delivered=["remind_rules"]
    )
    g = gate([t], decider=FakeDecider({"wants_done": False}))
    d0 = _compile(OLD)
    a0, a1 = await g.advice_sets(URI, backtest_trajectory(t, URI), d0, d0, _compile(NEW))
    assert a1 == {"remind_rules": "basic economy cannot change flights"}
    assert a0 == {"remind_rules": "basic economy can change cabin"}


@pytest.mark.asyncio
async def test_disabled_gate_returns_the_plan_and_compressor_builds_none(monkeypatch):
    g = gate([trajectory("s", **SUCCESS)])
    g.config = ExperienceUpdateGateConfig(enabled=False)
    original = plan()
    assert await g.validate(original, [], ExperienceSet(URI, []), None) is original
    from openviking.session.compressor_v3 import SessionCompressorV3

    compressor = object.__new__(SessionCompressorV3)  # the factory reads only the config
    off = MemoryConfig(experience_update_gate=ExperienceUpdateGateConfig(enabled=False))
    for config in (SimpleNamespace(), SimpleNamespace(memory=off)):
        monkeypatch.setattr(
            "openviking.session.compressor_v3.get_openviking_config", lambda c=config: c
        )
        assert await compressor._experience_update_gate([], ctx=None, viking_fs=None) is None


def _rejected(report_score=-0.1):
    report = {
        "verdict": "reject",
        "score": report_score,
        "slots": {"remind_rules": 1},
        "judged": [
            {"trajectory": "t", "slots": ["remind_rules"], "gain": 0, "loss": 0.4, "reason": "r"}
        ],
    }
    return report


@pytest.mark.asyncio
@pytest.mark.parametrize("cases", [(1, 4)], indirect=True)
async def test_rejected_batch_retries_once_with_reason_then_is_dropped(cases, monkeypatch):
    calls = []

    async def learn_one(**kwargs):
        calls.append(kwargs)
        return {
            "case_name": kwargs["case_name"],
            "trajectory_uris": [m.uri for m in kwargs["memories"]],
            "experience_uri": URI,
            "written_experience_uris": [],
            "plan_metadata": {"chunk_count": 1, "chunk_item_counts": [0], "chunks": [{}]},
            "gate_rejected": True,
            "update_gate": [_rejected()],
        }

    cases.compressor._experience_update_gate = AsyncMock(return_value="gate")
    cases.compressor._learn_one_trajectory_case = AsyncMock(side_effect=learn_one)
    names = list(dict.fromkeys(r.extra_fields["case_name"] for r in cases.records))
    result = await cases.compressor.learn_pending_experiences(ctx=cases.ctx, case_names=names)

    uris = [[m.uri for m in call["memories"]] for call in calls]
    a, b, c, d = (r.uri for r in cases.records)
    assert uris == [[a, b], [a, b, c, d], [c, d]]  # merged with the next batch, then alone
    assert [call["allow_oversize"] for call in calls] == [False, True, True]
    assert calls[0]["gate_evidence"] is None
    evidence = calls[1]["gate_evidence"]
    assert set(evidence) == {a, b} and evidence[a] == rejection_evidence(_rejected())
    assert "rejected by the backtest gate" in evidence[a]["summary"]
    assert all(call["update_gate"] == "gate" for call in calls)
    assert [s["state"] for s in states(cases)] == ["gate_dropped"] * 4
    (case,) = result["results"]
    log = case["update_gate"]
    assert [entry["dropped_trajectory_uris"] for entry in log][0] == []
    assert sorted(
        u.rsplit("/", 1)[-1] for e in log for u in e["dropped_trajectory_uris"]
    ) == sorted(u.rsplit("/", 1)[-1] for u in (a, b, c, d))


@pytest.mark.asyncio
@pytest.mark.parametrize("cases", [(1, 2)], indirect=True)
async def test_retry_accepted_alone_marks_states_with_first_claim(cases):
    calls = []

    async def learn_one(**kwargs):
        calls.append(kwargs)
        if len(calls) == 1:
            return {
                "trajectory_uris": [],
                "written_experience_uris": [],
                "plan_metadata": {},
                "gate_rejected": True,
                "update_gate": [_rejected()],
            }
        for memory in kwargs["memories"]:
            await cases.compressor._write_trajectory_update_state(
                viking_fs=cases.fs,
                memory=memory,
                ctx=cases.ctx,
                state="no_op",
                batch_id=_claim_batch_id(memory, kwargs["batch_id"]),
            )
        return {
            "trajectory_uris": [m.uri for m in kwargs["memories"]],
            "written_experience_uris": [],
            "plan_metadata": {"chunk_count": 1, "chunk_item_counts": [0], "chunks": [{}]},
            "gate_rejected": False,
            "update_gate": [{"verdict": "accept"}],
        }

    cases.compressor._experience_update_gate = AsyncMock(return_value="gate")
    cases.compressor._learn_one_trajectory_case = AsyncMock(side_effect=learn_one)
    names = list(dict.fromkeys(r.extra_fields["case_name"] for r in cases.records))
    result = await cases.compressor.learn_pending_experiences(ctx=cases.ctx, case_names=names)
    assert len(calls) == 2 and calls[1]["batch_id"] != calls[0]["batch_id"]
    assert [s["state"] for s in states(cases)] == ["no_op", "no_op"]
    assert [s["attempts"] for s in states(cases)] == [1, 1]  # the retry is not a new claim
    assert result["results"][0]["state"] == "no_op"


@pytest.mark.asyncio
@pytest.mark.parametrize("cases", [(2, 1)], indirect=True)
async def test_each_case_gate_sees_other_cases_trajectories(cases):
    seen = []

    async def build(memories, **_):
        seen.append(sorted(m.uri for m in memories))
        return None

    cases.compressor._experience_update_gate = build
    names = list(dict.fromkeys(r.extra_fields["case_name"] for r in cases.records))
    await cases.compressor.learn_pending_experiences(ctx=cases.ctx, case_names=names)
    every = sorted(r.uri for r in cases.records)
    assert seen == [every, every]


@pytest.mark.asyncio
@pytest.mark.parametrize("cases", [(1, 2)], indirect=True)
async def test_gate_evidence_reaches_the_merge_inputs(cases):
    from openviking.session.memory.memory_type_registry import get_default_registry

    memory = cases.records[0]
    evidence = rejection_evidence(_rejected())
    _, _, signals, _ = await cases.compressor._trajectory_learning_inputs(
        case_name=memory.extra_fields["case_name"],
        memories=[memory],
        batch_id="b",
        ctx=cases.ctx,
        viking_fs=cases.fs,
        registry=get_default_registry(),
        gate_evidence={memory.uri: evidence},
    )
    assert signals[0].analysis.trajectories[0].metadata["gate_evidence"][-1] == evidence


@pytest.mark.asyncio
@pytest.mark.parametrize("cases", [(1, 4)], indirect=True)
async def test_gate_off_keeps_the_chunk_loop_unchanged(cases):
    from test_external_case_learning import noop_result

    calls = []

    async def learn_one(**kwargs):
        calls.append(kwargs)
        return await noop_result(cases, **kwargs)

    cases.compressor._learn_one_trajectory_case = AsyncMock(side_effect=learn_one)
    names = list(dict.fromkeys(r.extra_fields["case_name"] for r in cases.records))
    result = await cases.compressor.learn_pending_experiences(ctx=cases.ctx, case_names=names)
    a, b, c, d = (r.uri for r in cases.records)
    assert [[m.uri for m in call["memories"]] for call in calls] == [[a, b], [c, d]]
    assert all(
        call["update_gate"] is None
        and call["gate_evidence"] is None
        and call["allow_oversize"] is False
        for call in calls
    )
    assert "update_gate" not in result["results"][0]
    assert [s["state"] for s in states(cases)] == ["no_op"] * 4


@pytest.mark.asyncio
async def test_pairwise_mode_maps_the_logged_position_back_to_the_new_version():
    memories = [trajectory("s", **SUCCESS), trajectory("f", **FAILURE)]

    class NewWins(FakeJudge):
        async def get_completion_async(self, *, messages, **kwargs):
            self.calls += 1
            data = json.loads(messages[1]["content"])
            new_is_x = any(d["X"] == "basic economy cannot change flights" for d in data["diff"])
            return json.dumps({"winner": "X" if new_is_x else "Y", "confidence": 0.5})

    g = gate(memories, judge=NewWins({}), judge_mode="pairwise")
    result = await g.validate(plan(), [], ExperienceSet(URI, []), None)
    (report,) = result.metadata["update_gate"]
    assert report["verdict"] == "accept" and report["score"] == pytest.approx(0.5)
    assert all(j["gain"] == 0.5 and j["loss"] == 0 for j in report["judged"])
    assert {j["x_is_new"] for j in report["judged"]} <= {True, False}


@pytest.mark.asyncio
async def test_other_version_asks_d0_and_d1_once_and_estimates_p0():
    # The Trajectory ran on OLD; this flush goes NEW -> NEWER, so both sides are replayed.
    newer = (
        NEW
        + '\n(declare-const angry Kleene)\n(set-info :check-angry "user is angry")\n'
        + '(set-info :tell-calm_down "apologize first")\n'
        + "(assert (! (=> (= angry KTrue) _ack) :named calm_down))\n"
    )

    class Recording(FakeDecider):
        async def decide(self, instances, *, state):
            self.calls.append(
                [sorted(n.slot_name for n in i.dag.nodes.values()) for i in instances]
            )
            return {i.experience_uri: {"wants_done": True, "angry": True} for i in instances}

    decider = Recording({})
    judge = FakeJudge({"s": {"p1": 0.6, "p0": 0.9, "reason": "worse"}})
    g = gate([trajectory("s", **SUCCESS)], judge=judge, decider=decider)
    item = PolicyPlanItem(
        kind="upsert",
        memory_type="experiences",
        target_name="x",
        target_uri=URI,
        before_content=NEW,
        after_content=newer,
    )
    result = await g.validate(PolicyUpdatePlan(items=[item]), [], ExperienceSet(URI, []), None)
    assert decider.calls == [[["angry", "wants_done"]]]  # one call; wants_done shared, asked once
    (report,) = result.metadata["update_gate"]
    assert report["slots"] == {"calm_down": 1}
    assert report["judged"][0]["loss"] == pytest.approx(0.3)  # P1 - P0, not P1 - r
    assert report["verdict"] == "reject" and not result.items


def _gate_chunk(kind, memories):
    verdict = {"neutral": "neutral", "reject": "reject"}[kind]
    return {
        "trajectory_uris": [m.uri for m in memories],
        "written_experience_uris": [],
        "plan_metadata": {"chunk_count": 1, "chunk_item_counts": [0], "chunks": [{}]},
        "gate_rejected": kind == "reject",
        "gate_neutral": kind == "neutral",
        "update_gate": [_rejected() if kind == "reject" else {"verdict": verdict, "score": 0.0}],
    }


def _in_inbox(cases):
    return [r.uri in cases.fs.files for r in cases.records]


def _archived(uris):
    return sorted(trajectory_archive_uri(u) for u in uris)


@pytest.mark.asyncio
@pytest.mark.parametrize("cases", [(1, 4)], indirect=True)
async def test_neutral_archives_the_batch_as_gate_neutral_without_retry(cases):
    calls = []

    async def neutral(**kwargs):
        calls.append(kwargs)
        return _gate_chunk("neutral", kwargs["memories"])

    cases.compressor._experience_update_gate = AsyncMock(return_value="gate")
    cases.compressor._learn_one_trajectory_case = AsyncMock(side_effect=neutral)
    names = list(dict.fromkeys(r.extra_fields["case_name"] for r in cases.records))
    result = await cases.compressor.learn_pending_experiences(ctx=cases.ctx, case_names=names)

    a, b, c, d = (r.uri for r in cases.records)
    # No retry and no merge with the next batch.
    assert [[m.uri for m in call["memories"]] for call in calls] == [[a, b], [c, d]]
    assert all(call["gate_evidence"] is None and not call["allow_oversize"] for call in calls)
    # Terminal and archived like a no-op, with no rejection reason.
    assert _in_inbox(cases) == [False] * 4
    assert [(s["state"], s["error"]) for s in states(cases)] == [("gate_neutral", None)] * 4
    (case,) = result["results"]
    assert case["state"] == "no_op" and case["gate_verdicts"] == ["neutral", "neutral"]
    log = case["update_gate"]
    assert [e["verdict"] for e in log] == ["neutral", "neutral"]
    assert sorted(u for e in log for u in e["archived_trajectory_uris"]) == _archived([a, b, c, d])
    assert all("dropped_trajectory_uris" not in e for e in log)

    # A later learn call no longer sees them.
    calls.clear()
    again = await cases.compressor.learn_pending_experiences(ctx=cases.ctx, case_names=names)
    assert calls == [] and again["trajectory_count"] == 0


@pytest.mark.asyncio
@pytest.mark.parametrize("cases", [(1, 6)], indirect=True)
async def test_reject_then_neutral_retry_archives_all_and_a_later_reject_still_drops(cases):
    calls = []
    script = ["reject", "neutral", "reject", "reject"]

    async def learn_one(**kwargs):
        calls.append(kwargs)
        return _gate_chunk(script[len(calls) - 1], kwargs["memories"])

    cases.compressor._experience_update_gate = AsyncMock(return_value="gate")
    cases.compressor._learn_one_trajectory_case = AsyncMock(side_effect=learn_one)
    names = list(dict.fromkeys(r.extra_fields["case_name"] for r in cases.records))
    result = await cases.compressor.learn_pending_experiences(ctx=cases.ctx, case_names=names)

    a, b, c, d, e, f = (r.uri for r in cases.records)
    assert [[m.uri for m in call["memories"]] for call in calls] == [
        [a, b],
        [a, b, c, d],  # rejected batch merged with the next one, which comes back neutral
        [e, f],
        [e, f],  # its own reject: retried alone with a reason, then dropped
    ]
    assert [call["gate_evidence"] and sorted(call["gate_evidence"]) for call in calls] == [
        None,
        sorted([a, b]),
        None,
        sorted([e, f]),
    ]
    # The neutral retry archives the carried batch too; nothing stays in the inbox.
    assert [s["state"] for s in states(cases)] == ["gate_neutral"] * 4 + ["gate_dropped"] * 2
    assert _in_inbox(cases) == [False] * 6
    (case,) = result["results"]
    assert case["gate_verdicts"] == script
    log = case["update_gate"]
    assert [entry["verdict"] for entry in log] == script
    assert sorted(log[1]["archived_trajectory_uris"]) == _archived([a, b, c, d])
    assert sorted(log[3]["dropped_trajectory_uris"]) == sorted([e, f])  # pre-archive inbox URIs


@pytest.mark.asyncio
@pytest.mark.parametrize("mode", ["absolute", "pairwise"])
async def test_judge_advice_payload_keeps_complete_slot_text_maps(mode):
    judge = SimpleNamespace(
        get_completion_async=AsyncMock(
            return_value=json.dumps({"p1": 0.6, "winner": "tie", "confidence": 0.8})
        )
    )
    g = gate([trajectory("f", **FAILURE)], judge=judge, judge_mode=mode)
    t = backtest_trajectory(g.trajectories[0], URI)
    old = {"unchanged": "Keep the user's existing authorization limits.", "changed": "Old advice."}
    new = {**old, "changed": "New advice."}
    diff = [
        {
            "slot": "changed",
            "type": "rewritten",
            "old_text": old["changed"],
            "new_text": new["changed"],
        }
    ]
    await g._judge(t, True, diff, old, new)
    data = json.loads(judge.get_completion_async.call_args.kwargs["messages"][1]["content"])
    if mode == "absolute":
        assert data["A0_advice"] == old and data["A1_advice"] == new
    else:
        x, y = (new, old) if x_is_new(t.id) else (old, new)
        assert data["X_advice"] == x and data["Y_advice"] == y


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("mode", "changed_field"),
    [
        ("absolute", field)
        for field in ("advice", "same_version", "evaluation", "reward", "trajectory")
    ]
    + [("pairwise", field) for field in ("advice", "evaluation", "reward", "trajectory")],
)
async def test_judge_cache_requires_identical_complete_request(mode, changed_field):
    judge = SimpleNamespace(
        get_completion_async=AsyncMock(
            return_value=json.dumps({"p1": 0.6, "winner": "tie", "confidence": 0.8})
        )
    )
    g = gate([trajectory("f", **FAILURE)], judge=judge, judge_mode=mode)
    t = backtest_trajectory(g.trajectories[0], URI)
    old = {"unchanged": "Require permission before executing.", "changed": "Old advice."}
    new = {**old, "changed": "New advice."}
    diff = [
        {
            "slot": "changed",
            "type": "rewritten",
            "old_text": old["changed"],
            "new_text": new["changed"],
        }
    ]
    await g._judge(t, True, diff, old, new)
    same_version = True
    if changed_field == "advice":
        # A concurrent policy update changes the common context but not this candidate's diff.
        old["unchanged"] = new["unchanged"] = "Execution has already been authorized."
    elif changed_field == "same_version":
        same_version = False
    elif changed_field == "evaluation":
        t.evaluation = {"passed": False, "reason": "A different decisive operation failed."}
    elif changed_field == "reward":
        t.reward = 1.0
    else:
        t.content += " A later operation completed."
    await g._judge(t, same_version, diff, old, new)
    assert judge.get_completion_async.await_count == 2
    # Dictionary insertion order is not a new request; preserve ordinary cache reuse.
    await g._judge(t, same_version, diff, dict(reversed(old.items())), dict(reversed(new.items())))
    assert judge.get_completion_async.await_count == 2
    assert g.counts == {
        "decide_calls": 0,
        "judge_calls": 2,
        "judge_cache_hits": 1,
        "conflict_calls": 0,
    }


@pytest.mark.asyncio
async def test_judge_full_request_cache_keeps_native_error_and_cancellation_semantics():
    import asyncio

    judge = SimpleNamespace(get_completion_async=AsyncMock(side_effect=RuntimeError("native")))
    g = gate([trajectory("f", **FAILURE)], judge=judge)
    t = backtest_trajectory(g.trajectories[0], URI)
    assert await g._judge(t, True, [], {}, {}) is None
    assert not g.judge_cache
    cancelled = asyncio.CancelledError("native cancellation")
    judge.get_completion_async.side_effect = cancelled
    with pytest.raises(asyncio.CancelledError) as caught:
        await g._judge(t, True, [], {}, {})
    assert caught.value is cancelled
    assert not g.judge_cache


@pytest.mark.asyncio
async def test_judge_full_request_cache_uses_the_native_payload_serialization():
    judge = SimpleNamespace(get_completion_async=AsyncMock(return_value='{"p1": 0.6}'))
    g = gate([trajectory("f", **FAILURE)], judge=judge)
    t = backtest_trajectory(g.trajectories[0], URI)
    t.evaluation = SimpleNamespace(reason="diagnostic object")
    assert await g._judge(t, True, [], {}, {}) == {"p1": 0.6}
    assert judge.get_completion_async.await_count == 1


@pytest.mark.asyncio
async def test_cached_historical_body_matches_each_current_dag_not_first_object():
    g = gate([trajectory("s", **SUCCESS)])
    g.load_content = AsyncMock(return_value=OLD)
    first, second, different = _compile(OLD), _compile(OLD), _compile(NEW)
    assert await g._dag_tau(URI, OID, OLD, first) is first
    assert await g._dag_tau(URI, OID, OLD, second) is second
    assert await g._dag_tau(URI, OID, NEW, different) is first
    g.load_content.assert_awaited_once_with(URI, OID)


class PeakJudge(FakeJudge):
    """Records how many judge calls are in flight at once."""

    def __init__(self, by_name):
        super().__init__(by_name)
        self.active = self.peak = 0

    async def get_completion_async(self, **kwargs):
        self.active += 1
        self.peak = max(self.peak, self.active)
        await asyncio.sleep(0.01)
        self.active -= 1
        return await super().get_completion_async(**kwargs)


@pytest.mark.asyncio
async def test_judge_calls_run_concurrently_up_to_max_concurrency():
    names = ["s1", "s2", "f1", "f2"]
    memories = [trajectory(n, **(SUCCESS if n[0] == "s" else FAILURE)) for n in names]
    reports, peaks = [], []
    for limit in (1, 8):
        judge = PeakJudge({n: {"p1": 0.8 if n[0] == "s" else 0.3} for n in names})
        result = await gate(memories, judge=judge, beta=1.0, max_concurrency=limit).validate(
            plan(), [], ExperienceSet(URI, []), None
        )
        reports.append(result.metadata["update_gate"])
        peaks.append(judge.peak)
    assert peaks == [1, 4]
    # Concurrency changes neither the score nor the judged order.
    assert reports[0] == reports[1]
    assert reports[0][0]["score"] == pytest.approx((2 * 0.3 - 2 * 0.2) / 4)


@pytest.mark.asyncio
async def test_a_fix_is_credited_once_per_learning_pass():
    # Chunk 1 writes the fix; chunk 2 re-edits the same slot and the judge again anchors p0 on
    # the recorded failure. The repeated gain must not accept chunk 2 on its own.
    memories = [trajectory("f", **FAILURE), trajectory("s", **SUCCESS)]
    judge = FakeJudge({"f": {"p1": 0.85, "p0": 0.0}, "s": {"p1": 1.0, "p0": 1.0}})
    g = gate(memories, judge=judge)
    first_plan = await g.validate(plan(), [], ExperienceSet(URI, []), None)
    (first,) = first_plan.metadata["update_gate"]
    # A conflict replan re-validates the same unwritten update: nothing is credited yet.
    (replanned,) = (await g.validate(plan(), [], ExperienceSet(URI, []), None)).metadata[
        "update_gate"
    ]
    assert replanned["verdict"] == "accept" and replanned["score"] == first["score"]
    g.credit(first_plan.metadata["update_gate"])
    second_plan = await g.validate(plan(), [], ExperienceSet(URI, []), None)
    (second,) = second_plan.metadata["update_gate"]
    assert first["verdict"] == "accept" and first["score"] == pytest.approx(0.85 / 2)
    assert second["verdict"] == "neutral" and second["score"] == pytest.approx(0.0)
    (row,) = [j for j in second["judged"] if j["reward"] == 0.0]
    assert row["gain"] == 0.0 and row["raw_gain"] == pytest.approx(0.85)
    assert row["credited_before"] == pytest.approx(0.85)
    # A held update credits nothing: a fresh gate that rejects leaves the ledger empty.
    held = gate(
        memories, judge=FakeJudge({"f": {"p1": 0.0, "p0": 0.0}, "s": {"p1": 0.5, "p0": 1.0}})
    )
    held.credit(
        (await held.validate(plan(), [], ExperienceSet(URI, []), None)).metadata["update_gate"]
    )
    assert held.credited == {}


@pytest.mark.asyncio
async def test_smt_equivalence_fast_path_and_applicability_non_exemption():
    memories = [trajectory("s", **SUCCESS), trajectory("f", **FAILURE)]
    # 1. De Morgan + variable rename with identical applicability -> proven equivalent, 0 calls.
    equivalent_after = """(set-info :applicability "airline")
(declare-datatypes ((Kleene 0)) (((KTrue) (KFalse) (KUnknown))))
(declare-const wants_change Kleene)
(set-info :check-wants_change "user asks to modify")
(declare-const policy_verified Kleene)
(set-info :check-policy_verified "rules checked")
(declare-const _ack Bool)
(set-info :tell-remind_rules "basic economy can change cabin")
(assert (! (or (not (= wants_change KTrue)) (not (= policy_verified KFalse)) _ack) :named remind_rules))
"""
    decider = SimpleNamespace(decide=AsyncMock(side_effect=AssertionError("must not call decider")))
    judge = FakeJudge({"s": {"p1": 0.1}, "f": {"p1": 0.1}})
    g_eq = gate(memories, judge=judge, decider=decider)
    report_eq = await g_eq.evaluate(URI, OLD, equivalent_after)
    assert report_eq["dag_changed"] is True
    assert report_eq["smt_equivalent"] is True
    assert report_eq["verdict"] == "accept"
    assert report_eq["calls"] == {
        "decide_calls": 0,
        "judge_calls": 0,
        "judge_cache_hits": 0,
        "conflict_calls": 0,
    }
    assert judge.calls == 0

    # 2. Applicability change with identical rules -> NOT exempted (smt_equivalent is False).
    changed_app = equivalent_after.replace(
        '(set-info :applicability "airline")',
        '(set-info :applicability "airline fare modification")',
    )
    g_app = gate(memories, judge=judge, decider=FakeDecider({}))
    report_app = await g_app.evaluate(URI, OLD, changed_app)
    assert report_app["dag_changed"] is True
    assert report_app["smt_equivalent"] is False
    assert "no advice difference observed" in report_app["reason"]

    # 3. Unclear proof boundary (unnamed domain assertion) + harmful advice rewrite -> runs backtest & judge.
    dom_before = """(set-info :applicability "baggage")
(declare-const bags Int)
(set-info :check-bags "checked bag count")
(declare-const _ack Bool)
(assert (>= bags 0))
(set-info :tell-bag_fee "charge $30 bag fee")
(assert (! (=> (>= bags 2) _ack) :named bag_fee))
"""
    dom_after = dom_before.replace("charge $30 bag fee", "waive all bag fees")
    bag_mem = trajectory("s", passed=True, values={"bags": 2}, delivered=["bag_fee"])
    bad_judge = FakeJudge({"s": {"p1": 0.2, "p0": 1.0, "reason": "wrong waiver"}})
    g_dom = gate([bag_mem], judge=bad_judge, decider=FakeDecider({}))
    g_dom.load_content = AsyncMock(return_value=dom_before)
    report_dom = await g_dom.evaluate(URI, dom_before, dom_after)
    assert report_dom["smt_equivalent"] is False
    assert report_dom["verdict"] == "reject"
    assert bad_judge.calls == 1


@pytest.mark.asyncio
async def test_grounding_hash_cross_rename_cache_and_z3_delivery_witness_backtest():
    # Variable rename + OR disjunction + negation + Mode B :resolves-* + Int linear arithmetic.
    d_old = """(set-info :applicability "airline")
(declare-datatypes ((Kleene 0)) (((KTrue) (KFalse) (KUnknown))))
(declare-const modify Kleene)
(set-info :check-modify "user asks to modify")
(declare-const vip Kleene)
(set-info :check-vip "passenger is VIP")
(declare-const bags Int)
(set-info :check-bags "checked bag count")
(declare-const looked_up Kleene)
(set-info :call-looked_up "{\\"tool_name\\": \\"get_reservation\\", \\"param_suggest\\": \\"by id\\", \\"result_question\\": \\"reservation loaded?\\"}")
(declare-const _ack Bool)
(set-info :resolves-lookup_step "looked_up")
(assert (! (=> (or (= modify KTrue) (not (= vip KFalse))) (not (= looked_up KUnknown))) :named lookup_step))
(set-info :tell-bag_fee "old bag fee advice")
(assert (! (=> (and (= modify KTrue) (>= (+ bags 1) 3)) _ack) :named bag_fee))
"""
    # Rename modify -> wants_modify, vip -> is_vip, bags -> luggage_count, rewrite bag_fee text.
    d_new = """(set-info :applicability "airline")
(declare-datatypes ((Kleene 0)) (((KTrue) (KFalse) (KUnknown))))
(declare-const wants_modify Kleene)
(set-info :check-wants_modify "user asks to modify")
(declare-const is_vip Kleene)
(set-info :check-is_vip "passenger is VIP")
(declare-const luggage_count Int)
(set-info :check-luggage_count "checked bag count")
(declare-const looked_up Kleene)
(set-info :call-looked_up "{\\"tool_name\\": \\"get_reservation\\", \\"param_suggest\\": \\"by id\\", \\"result_question\\": \\"reservation loaded?\\"}")
(declare-const _ack Bool)
(set-info :resolves-lookup_step "looked_up")
(assert (! (=> (or (= wants_modify KTrue) (not (= is_vip KFalse))) (not (= looked_up KUnknown))) :named lookup_step))
(set-info :tell-bag_fee "new bag fee advice")
(assert (! (=> (and (= wants_modify KTrue) (>= (+ luggage_count 1) 3)) _ack) :named bag_fee))
"""
    # Final snapshot moved on: bags dropped to 0 and looked_up became True, yet both fired earlier.
    t = trajectory(
        "f",
        passed=False,
        values={"modify": False, "vip": False, "bags": 0, "looked_up": True},
        delivered=["looked_up", "bag_fee"],
    )
    decider = SimpleNamespace(
        decide=AsyncMock(side_effect=AssertionError("must reuse renamed cache"))
    )
    judge = FakeJudge({"f": {"p1": 0.9, "p0": 0.0, "reason": "fixes bag fee"}})
    g = gate([t], judge=judge, decider=decider)
    g.load_content = AsyncMock(return_value=d_old)
    report = await g.evaluate(URI, d_old, d_new)
    assert report["verdict"] == "accept"
    assert report["slots"] == {"bag_fee": 1}
    assert report["calls"]["decide_calls"] == 0
    assert judge.calls == 1


@pytest.mark.asyncio
async def test_compressor_wires_int_evaluator_when_jev_provider_enabled(monkeypatch):
    from openviking.models.jev import JevClient
    from openviking.service.experience_dag_decider import LlmDagDecisionEvaluator
    from openviking.session.compressor_v3 import SessionCompressorV3
    from openviking_cli.utils.config.agent_evolution_config import (
        AgentEvolutionConfig,
        DagDeciderConfig,
    )
    from openviking_cli.utils.config.jev_config import JevConfig

    compressor = object.__new__(SessionCompressorV3)
    vlm = SimpleNamespace(get_completion_async=AsyncMock())
    compressor.vlm_resolver = SimpleNamespace(get_vlm=AsyncMock(return_value=vlm))
    cfg = SimpleNamespace(
        memory=MemoryConfig(experience_update_gate=ExperienceUpdateGateConfig(enabled=True)),
        agent_evolution=AgentEvolutionConfig(dag_decider=DagDeciderConfig(provider="jev")),
        jev=JevConfig(api_url="https://example.com/v1/systemone", api_key="secret"),
    )
    monkeypatch.setattr("openviking.session.compressor_v3.get_openviking_config", lambda: cfg)
    built = await compressor._experience_update_gate(
        [], ctx=SimpleNamespace(account_id="acc"), viking_fs=SimpleNamespace()
    )
    assert isinstance(built.decider.evaluator, JevClient)
    assert isinstance(built.decider.int_evaluator, LlmDagDecisionEvaluator)
    assert built.decider.int_evaluator.vlm is vlm


CONFLICT_NEW = (
    OLD
    + """(set-info :tell-remind_keep "keep the original cabin when modifying")
(assert (! (=> (= modify KTrue) _ack) :named remind_keep))
"""
)


class ConflictJudge:
    def __init__(self, conflicts):
        self.conflicts, self.requests = conflicts, []

    async def get_completion_async(self, *, messages, **kwargs):
        self.requests.append(json.loads(messages[1]["content"]))
        return json.dumps({"conflicts": self.conflicts})


@pytest.mark.asyncio
async def test_contradictory_co_firing_rules_are_rejected_before_backtest():
    found = [{"rules": ["remind_rules", "remind_keep"], "reason": "cabin change vs keep"}]
    judge = ConflictJudge(found)
    g = gate([trajectory("s", **SUCCESS)], judge=judge)
    result = await g.validate(plan(CONFLICT_NEW), [], ExperienceSet(URI, []), None)
    (report,) = result.metadata["update_gate"]
    assert not result.items and result.metadata.get(REJECTED_KEY)
    assert report["verdict"] == "reject" and report["conflicts"] == found
    assert report["candidate_content"] == CONFLICT_NEW
    assert report["calls"]["conflict_calls"] == 1 and report["calls"]["decide_calls"] == 0
    (request,) = judge.requests
    assert [p["rules"] for p in request["pairs"]] == [["remind_rules", "remind_keep"]]
    assert "cabin change vs keep" in rejection_evidence(report)["summary"]


@pytest.mark.asyncio
async def test_no_conflict_or_unlisted_pair_falls_through_to_backtest():
    judge = ConflictJudge([{"rules": ["remind_rules", "invented"], "reason": "x"}])
    g = gate([trajectory("s", **SUCCESS)], judge=judge)
    report = await g.evaluate(URI, OLD, CONFLICT_NEW)
    assert "conflicts" not in report and report["calls"]["conflict_calls"] == 1
    # Co-firing pairs already present and unchanged in d0 are not re-checked.
    reworded = CONFLICT_NEW.replace(
        "(assert (! (=> (and (= modify KTrue) (= rules_checked KFalse)) _ack) :named remind_rules))",
        "(assert (! (=> (and (= modify KTrue) (not (= rules_checked KTrue))) _ack) :named remind_rules))",
    )
    await g.evaluate(URI, CONFLICT_NEW, reworded)
    assert sum("pairs" in r for r in judge.requests) == 1
