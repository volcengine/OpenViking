# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Offline Experience replay gate with fake Jev/judge (no network)."""

import json

from openviking.session.memory.experience.compiler import compile_dag
from openviking.session.memory.experience.dag import Dag
from openviking.session.train.gates.experience_replay import (
    ExperienceReplayGate,
    ReplayGateConfig,
    actual_next_step,
    diff_dags,
    stratify,
)

URI = "viking://user/default/memories/experiences/x.md"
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
# NEW rewrites the harmful advice and adds a new gated advice behind a new check.
NEW = """(set-info :applicability "airline")
(declare-datatypes ((Kleene 0)) (((KTrue) (KFalse) (KUnknown))))
(declare-const modify Kleene)
(set-info :check-modify "user asks to modify")
(declare-const rules_checked Kleene)
(set-info :check-rules_checked "rules checked")
(declare-const wants_done Kleene)
(set-info :check-wants_done "agent is about to end the conversation")
(declare-const _ack Bool)
(set-info :tell-remind_rules "basic economy cannot change flights; split cabin and flight changes")
(assert (! (=> (and (= modify KTrue) (= rules_checked KFalse)) _ack) :named remind_rules))
(set-info :tell-remind_report "summarize the result before done")
(assert (! (=> (= wants_done KTrue) _ack) :named remind_report))
"""
FEEDBACK = {
    "schema_version": 2,
    "actions": {
        "remind_rules": {
            "useful_count": 0,
            "not_useful_count": 1,
            "unscored_count": 0,
            "examples": {},
        }
    },
}


def _state(*messages):
    return [{"role": "system", "content": "policy"}, *messages]


def _event(state, values, actions):
    return {
        "experience_uri": URI,
        "exp_oid": "a" * 40,
        "state": "running",
        "decision_state": state,
        "slot_values": values,
        "actions": [
            {"slot_name": slot, "provider": {"type": "TellAgent", "instruction": text}}
            for slot, text in actions.items()
        ],
    }


class FakeDecider:
    def __init__(self, values):
        self.values, self.calls = values, []

    async def decide(self, instances, *, state, select_limit=None):
        self.calls.append(sorted(n.slot_name for n in instances[0].dag.nodes.values()))
        return {instances[0].experience_uri: dict(self.values)}


class FakeJudge:
    def __init__(self, pushes):
        self.pushes, self.calls = pushes, []

    async def get_completion_async(self, *, messages, **kwargs):
        points = json.loads(messages[1]["content"])["points"]
        self.calls.append(points)
        return json.dumps(
            {
                "points": [
                    {"point": p["point"], "pushes_away": self.pushes, "confidence": 0.9}
                    for p in points
                ]
            }
        )


def _trajectories():
    user = {"role": "user", "content": "change my basic economy flight"}
    call = {
        "role": "assistant",
        "content": "",
        "tool_calls": [{"function": {"name": "update", "arguments": "{}"}}],
    }
    done = {"role": "assistant", "content": "", "tool_calls": [{"function": {"name": "done"}}]}
    values = {"modify": True, "rules_checked": False}
    old_advice = {"remind_rules": "basic economy can change cabin"}
    return [
        {
            "id": "failed",
            "reward": 0.0,
            "events": [_event(_state(user), values, old_advice)],
        },
        {
            "id": "success",
            "reward": 1.0,
            "events": [
                _event(_state(user), {"modify": False}, {}),
                _event(
                    _state(user, call, {"role": "tool", "content": "ok"}, done),
                    {"modify": False},
                    {},
                ),
            ],
        },
    ]


def test_diff_detects_added_and_rewritten_nodes():
    diff = diff_dags(
        Dag.model_validate_json(compile_dag(OLD)), Dag.model_validate_json(compile_dag(NEW))
    )
    assert diff["added"] == ["remind_report", "wants_done"]
    assert diff["rewritten"] == ["remind_rules"]
    assert diff["removed"] == [] and diff["rewired"] == []


async def test_fix_and_risk_labels_and_verdict():
    decider = FakeDecider({"wants_done": True})
    judge = FakeJudge(pushes=True)
    gate = ExperienceReplayGate(decider=decider, judge=judge)
    report = await gate.evaluate(
        experience_uri=URI,
        old_content=OLD,
        new_content=NEW,
        trajectories=_trajectories(),
        old_feedback=FEEDBACK,
    )
    labels = {tid: row["label"] for tid, row in report["trajectories"].items()}
    assert labels == {"failed": "fix", "success": "risk"}
    # Only the new information node is asked again; recorded values are reused.
    assert decider.calls and all(call == ["wants_done"] for call in decider.calls)
    assert report["counts"]["old_reproduced"] == report["counts"]["decision_points"] == 3
    # The new advice is judged once (first delivery), against the agent's real next step.
    assert len(judge.calls) == 1 and len(judge.calls[0]) == 1
    assert "remind_report" in json.dumps(judge.calls[0][0]["new_advice"])
    assert "CALL update" in judge.calls[0][0]["actual_next_step"]
    assert report["verdict"] == "reject"  # risk_rate 1.0 > 0.1


async def test_neutral_when_judge_says_consistent_and_disabled_gate():
    gate = ExperienceReplayGate(
        decider=FakeDecider({"wants_done": True}),
        judge=FakeJudge(pushes=False),
        config=ReplayGateConfig(min_fix_count=1),
    )
    report = await gate.evaluate(
        experience_uri=URI,
        old_content=OLD,
        new_content=NEW,
        trajectories=_trajectories(),
        old_feedback=FEEDBACK,
    )
    assert report["trajectories"]["success"]["label"] == "neutral"
    assert report["verdict"] == "accept"

    ExperienceReplayGate.ENABLED = False
    try:
        skipped = await gate.evaluate(
            experience_uri=URI, old_content=OLD, new_content=NEW, trajectories=[]
        )
    finally:
        ExperienceReplayGate.ENABLED = True
    assert skipped["verdict"] == "skipped"


async def test_unchanged_harmful_advice_is_reported_not_fixed():
    gate = ExperienceReplayGate(
        decider=FakeDecider({}), config=ReplayGateConfig(max_replay_decisions=0)
    )
    report = await gate.evaluate(
        experience_uri=URI,
        old_content=OLD,
        new_content=OLD,  # nothing changed: no replay calls, harmful advice persists
        trajectories=_trajectories()[:1],
        old_feedback=FEEDBACK,
    )
    assert report["trajectories"]["failed"]["label"] == "neutral"
    assert report["not_useful_still_injected"] == {"remind_rules": ["failed"]}
    assert report["counts"]["decide_calls"] == 0


def test_actual_next_step_reads_following_assistant_message():
    user = {"role": "user", "content": "hi"}
    reply = {"role": "assistant", "content": "hello", "tool_calls": []}
    full = _state(user, reply)
    assert actual_next_step(full, _state(user)) == "hello"
    assert actual_next_step(full, _state({"role": "user", "content": "unseen"})) == ""


async def test_budget_skips_whole_trajectories():
    decider = FakeDecider({})
    gate = ExperienceReplayGate(decider=decider, config=ReplayGateConfig(max_replay_decisions=1))
    report = await gate.evaluate(
        experience_uri=URI,
        old_content=OLD,
        new_content=NEW,
        trajectories=_trajectories(),
        old_feedback=FEEDBACK,
    )
    # The failed trajectory (1 point) fits first; the 2-point success does not fit.
    assert report["trajectories"]["failed"]["label"] == "fix"
    assert report["trajectories"]["success"]["label"] == "unreplayed"
    assert len(decider.calls) == 1


async def test_reject_if_not_useful_persists_on_off():
    trajectories = _trajectories()[:1]
    for enabled, verdict in ((False, "accept"), (True, "reject")):
        gate = ExperienceReplayGate(
            decider=FakeDecider({}),
            config=ReplayGateConfig(reject_if_not_useful_persists=enabled),
        )
        report = await gate.evaluate(
            experience_uri=URI,
            old_content=OLD,
            new_content=OLD,  # harmful advice unchanged
            trajectories=trajectories,
            old_feedback=FEEDBACK,
        )
        assert report["config"]["reject_if_not_useful_persists"] is enabled
        assert report["verdict"] == verdict
        assert any("remind_rules" in r for r in report["reasons"]) is enabled
    # A NEW version that rewrites the advice fixes it, so the rule does not fire.
    gate = ExperienceReplayGate(
        decider=FakeDecider({}), config=ReplayGateConfig(reject_if_not_useful_persists=True)
    )
    report = await gate.evaluate(
        experience_uri=URI,
        old_content=OLD,
        new_content=NEW,
        trajectories=trajectories,
        old_feedback=FEEDBACK,
    )
    assert report["verdict"] == "accept" and report["not_useful_still_injected"] == {}


def test_stratify_keeps_one_per_task_outcome_preferring_cached():
    rows = [
        {"id": f"t{i}", "task_id": task, "reward": reward}
        for i, (task, reward) in enumerate([("1", 1.0), ("1", 1.0), ("1", 0.0), ("2", 1.0)])
    ]
    picked = stratify(rows, prefer={"t1"})
    assert [(r["task_id"], r["reward"]) for r in picked] == [("1", 1.0), ("1", 0.0), ("2", 1.0)]
    assert "t1" in {r["id"] for r in picked}


async def test_smt_equivalence_fast_path_skips_replay_for_demorgan_rename_and_int_rewrite():
    renamed_demorgan = """(set-info :applicability "airline")
(declare-datatypes ((Kleene 0)) (((KTrue) (KFalse) (KUnknown))))
(declare-const wants_change Kleene)
(set-info :check-wants_change "user asks to modify")
(declare-const policy_verified Kleene)
(set-info :check-policy_verified "rules checked")
(declare-const _ack Bool)
(set-info :tell-remind_rules "basic economy can change cabin")
(assert (! (or (not (= wants_change KTrue)) (not (= policy_verified KFalse)) _ack) :named remind_rules))
"""
    decider = FakeDecider({"wants_change": False})
    judge = FakeJudge(pushes=True)
    report = await ExperienceReplayGate(decider=decider, judge=judge).evaluate(
        experience_uri=URI,
        old_content=OLD,
        new_content=renamed_demorgan,
        trajectories=_trajectories(),
    )
    assert report["smt_equivalent"] is True
    assert report["ask_slots"] == []
    assert decider.calls == [] and judge.calls == []
    assert report["counts"]["decide_calls"] == 0

    int_old = """(set-info :applicability "baggage")
(declare-const bags Int)
(set-info :check-bags "checked bag count")
(declare-const _ack Bool)
(set-info :tell-bag_fee "charge bag fee")
(assert (! (=> (>= bags 3) _ack) :named bag_fee))
"""
    int_new = """(set-info :applicability "baggage")
(declare-const luggage Int)
(set-info :check-luggage "checked bag count")
(declare-const _ack Bool)
(set-info :tell-bag_fee "charge bag fee")
(assert (! (=> (> (+ luggage 1) 3) _ack) :named bag_fee))
"""
    int_report = await ExperienceReplayGate(decider=decider, judge=judge).evaluate(
        experience_uri=URI,
        old_content=int_old,
        new_content=int_new,
        trajectories=[
            {
                "id": "s",
                "reward": 1.0,
                "events": [_event(_state({"role": "user", "content": "3 bags"}), {"bags": 3}, {"bag_fee": "charge bag fee"})],
            }
        ],
    )
    assert int_report["smt_equivalent"] is True
    assert int_report["ask_slots"] == []
    assert decider.calls == [] and judge.calls == []


async def test_applicability_change_and_unclear_boundary_are_never_exempted():
    from openviking.session.train.gates.experience_replay import _compile, _proven_dag_equivalent

    # Applicability change affects semantic recall: must NOT be exempted even with identical rules.
    changed_applicability = OLD.replace(
        '(set-info :applicability "airline")',
        '(set-info :applicability "airline basic economy modifications")',
    )
    decider = FakeDecider({})
    report = await ExperienceReplayGate(decider=decider).evaluate(
        experience_uri=URI,
        old_content=OLD,
        new_content=changed_applicability,
        trajectories=_trajectories(),
    )
    assert report["smt_equivalent"] is False

    # 1. Unnamed domain assertion -> unclear boundary under partial Unknown assignments.
    dom_a = _compile(
        '(set-info :applicability "a")\n'
        "(declare-const n Int)\n"
        '(set-info :check-n "count")\n'
        "(declare-const _ack Bool)\n"
        "(assert (>= n 0))\n"
        '(set-info :tell-r "act")\n'
        "(assert (! (=> (>= n 2) _ack) :named r))"
    )
    dom_b = _compile(
        '(set-info :applicability "a")\n'
        "(declare-const n Int)\n"
        '(set-info :check-n "count")\n'
        "(declare-const _ack Bool)\n"
        "(assert (>= n 0))\n"
        '(set-info :tell-r "act")\n'
        "(assert (! (=> (> (+ n 1) 2) _ack) :named r))"
    )
    assert _proven_dag_equivalent(dom_a, dom_b) is False

    # 2. Mode B :resolves-* on Int/Bool -> no Unknown constructor in Z3 equivalence check.
    mode_b_1 = _compile(
        '(set-info :applicability "a")\n'
        "(declare-const done Bool)\n"
        '(set-info :call-done "{\\"tool_name\\": \\"lookup\\", \\"param_suggest\\": \\"id\\", \\"result_question\\": \\"found?\\"}")\n'
        "(declare-const _ack Bool)\n"
        '(set-info :resolves-step "done")\n'
        "(assert (! (=> true (or done _ack)) :named step))"
    )
    mode_b_2 = _compile(
        '(set-info :applicability "a")\n'
        "(declare-const done Bool)\n"
        '(set-info :call-done "{\\"tool_name\\": \\"lookup\\", \\"param_suggest\\": \\"id\\", \\"result_question\\": \\"found?\\"}")\n'
        "(declare-const _ack Bool)\n"
        '(set-info :resolves-step "done")\n'
        "(assert (! (or done _ack) :named step))"
    )
    assert _proven_dag_equivalent(mode_b_1, mode_b_2) is False

    # 3. Multiple assertions sharing one slot_name over unassigned Int (forall does not distribute over or).
    multi_1 = _compile(
        '(set-info :applicability "a")\n'
        "(declare-datatypes ((Kleene 0)) (((KTrue) (KFalse) (KUnknown))))\n"
        "(declare-const n Int)\n"
        '(set-info :check-n "count")\n'
        "(declare-const done Kleene)\n"
        '(set-info :call-done "{\\"tool_name\\": \\"lookup\\", \\"param_suggest\\": \\"id\\", \\"result_question\\": \\"found?\\"}")\n'
        "(assert (! (=> (>= n 0) (not (= done KUnknown))) :named r1))\n"
        "(assert (! (=> (< n 0) (not (= done KUnknown))) :named r2))"
    )
    multi_2 = _compile(
        '(set-info :applicability "a")\n'
        "(declare-datatypes ((Kleene 0)) (((KTrue) (KFalse) (KUnknown))))\n"
        "(declare-const n Int)\n"
        '(set-info :check-n "count")\n'
        "(declare-const done Kleene)\n"
        '(set-info :call-done "{\\"tool_name\\": \\"lookup\\", \\"param_suggest\\": \\"id\\", \\"result_question\\": \\"found?\\"}")\n'
        "(assert (! (not (= done KUnknown)) :named r1))"
    )
    assert _proven_dag_equivalent(multi_1, multi_2) is False

    # 4. Duplicate grounding_hash across variables -> ambiguous variable pairing.
    dup_1 = _compile(
        '(set-info :applicability "a")\n'
        "(declare-datatypes ((Kleene 0)) (((KTrue) (KFalse) (KUnknown))))\n"
        "(declare-const v1 Kleene)\n"
        '(set-info :check-v1 "same check")\n'
        "(declare-const v2 Kleene)\n"
        '(set-info :check-v2 "same check")\n'
        "(declare-const _ack Bool)\n"
        '(set-info :tell-r "act")\n'
        "(assert (! (=> (= v1 KTrue) _ack) :named r))"
    )
    dup_2 = _compile(
        '(set-info :applicability "a")\n'
        "(declare-datatypes ((Kleene 0)) (((KTrue) (KFalse) (KUnknown))))\n"
        "(declare-const v1 Kleene)\n"
        '(set-info :check-v1 "same check")\n'
        "(declare-const v2 Kleene)\n"
        '(set-info :check-v2 "same check")\n'
        "(declare-const _ack Bool)\n"
        '(set-info :tell-r "act")\n'
        "(assert (! (=> (= v2 KTrue) _ack) :named r))"
    )
    assert _proven_dag_equivalent(dup_1, dup_2) is False


async def test_grounding_hash_reuses_values_across_variable_renames_and_unpruned_probes():
    old_with_probe = """(set-info :applicability "airline")
(declare-datatypes ((Kleene 0)) (((KTrue) (KFalse) (KUnknown))))
(declare-const at_action Bool)
(set-info :probe-at_action "checkpoint:before_action")
(declare-const modify Kleene)
(set-info :check-modify "user asks to modify")
(declare-const pruned_var Kleene)
(set-info :check-pruned_var "reservation has infant")
(declare-const _ack Bool)
(set-info :tell-remind_rules "old text")
(assert (! (=> (= modify KTrue) _ack) :named remind_rules))
(set-info :tell-infant_rule "check infant lap policy")
(assert (! (=> (and at_action (= pruned_var KTrue)) _ack) :named infant_rule))
"""
    # Rename modify -> is_modification (same grounding_hash -> reused), and drop at_action guard
    # on infant_rule so pruned_var (never asked at user turn when at_action=False) IS asked now.
    new_renamed = """(set-info :applicability "airline")
(declare-datatypes ((Kleene 0)) (((KTrue) (KFalse) (KUnknown))))
(declare-const is_modification Kleene)
(set-info :check-is_modification "user asks to modify")
(declare-const pruned_var Kleene)
(set-info :check-pruned_var "reservation has infant")
(declare-const _ack Bool)
(set-info :tell-remind_rules "new text")
(assert (! (=> (= is_modification KTrue) _ack) :named remind_rules))
(set-info :tell-infant_rule "check infant lap policy")
(assert (! (=> (= pruned_var KTrue) _ack) :named infant_rule))
"""
    decider = FakeDecider({"pruned_var": False})
    user_msg = {"role": "user", "content": "change flight"}
    report = await ExperienceReplayGate(decider=decider).evaluate(
        experience_uri=URI,
        old_content=old_with_probe,
        new_content=new_renamed,
        trajectories=[
            {
                "id": "failed",
                "reward": 0.0,
                "events": [_event(_state(user_msg), {"modify": True}, {"remind_rules": "old text"})],
            }
        ],
        old_feedback=FEEDBACK,
    )
    # is_modification reused modify=True via grounding_hash; only pruned_var was asked.
    assert decider.calls == [["pruned_var"]]
    assert report["trajectories"]["failed"]["label"] == "fix"

