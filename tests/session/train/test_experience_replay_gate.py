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
OLD = """dag = workflow("airline")
modify = check("user asks to modify")
rules_checked = check("rules checked")
remind_rules = tell("basic economy can change cabin")
modify.if_true(rules_checked)
rules_checked.if_false(remind_rules)
"""
# NEW rewrites the harmful advice and adds a new gated advice behind a new check.
NEW = """dag = workflow("airline")
modify = check("user asks to modify")
rules_checked = check("rules checked")
remind_rules = tell("basic economy cannot change flights; split cabin and flight changes")
modify.if_true(rules_checked)
rules_checked.if_false(remind_rules)
wants_done = check("agent is about to end the conversation")
remind_report = tell("summarize the result before done")
wants_done.if_true(remind_report)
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
