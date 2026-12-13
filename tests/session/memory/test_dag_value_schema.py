# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
from __future__ import annotations

import json

import pytest
from pydantic import ValidationError

from openviking.service.experience_dag_decider import _answer_value, _question_for_node
from openviking.service.experience_runtime import _SlotFillingResult
from openviking.session.memory.experience.compiler import compile_dag
from openviking.session.memory.experience.dag import (
    BooleanValueSchema,
    Dag,
    DagInstance,
    EnumValueSchema,
    IntValueSchema,
)
from openviking_cli.utils.config.agent_evolution_config import DagDeciderConfig

CHOICES = {
    "yes": "Eligible for the operation",
    "no": "Ineligible for the operation",
    "other": "Another known state",
}


def _grounding_line(provider: str, *, enum: bool = False) -> str:
    prompt = "What is the current eligibility?" if enum else "Is the current booking eligible?"
    if provider == "check":
        return f'(set-info :check-value "{prompt}")'
    if provider == "ask":
        return f'(set-info :ask-value "{prompt}")'
    payload = json.dumps(
        {
            "tool_name": "lookup_booking",
            "param_suggest": "Use the current booking",
            "result_question": prompt,
        }
    ).replace('"', '""')
    return f'(set-info :call-value "{payload}")'


def build_source(
    provider: str,
    *,
    enum: bool = False,
    branch: bool = False,
    leaf_only: bool = False,
) -> str:
    lines = [
        "(set-logic ALL)",
        '(set-info :applicability "Typed eligibility")',
        "(declare-datatypes ((Kleene 0)) (((KTrue) (KFalse) (KUnknown))))",
        "(declare-const _ack Bool)",
    ]
    if enum:
        choices_json = json.dumps(CHOICES).replace('"', '""')
        lines.append("(declare-datatypes ((Eligibility 0)) (((yes) (no) (other) (EligUnknown))))")
        lines.append(f'(set-info :choices-Eligibility "{choices_json}")')
        lines.append("(declare-const value Eligibility)")
        unk = "EligUnknown"
    else:
        lines.append("(declare-const value Kleene)")
        unk = "KUnknown"
    lines.append(_grounding_line(provider, enum=enum))

    if provider in ("ask", "call"):
        lines.append(f"(assert (! (not (= value {unk})) :named resolve_value))")

    if leaf_only:
        if provider == "check":
            cond = "(not (= value EligUnknown))" if enum else "(= value KTrue)"
            lines.append('(set-info :tell-leaf_note "Review eligibility")')
            lines.append(f"(assert (! (=> {cond} _ack) :named leaf_note))")
        return "\n".join(lines)

    lines.extend(
        [
            '(set-info :tell-tell_yes "Handle eligibility")',
            '(set-info :tell-tell_no "Handle ineligibility")',
            '(set-info :tell-tell_other "Handle another known state")',
        ]
    )
    if branch and enum:
        lines.extend(
            [
                "(assert (! (=> (= value yes) _ack) :named tell_yes))",
                "(assert (! (=> (= value no) _ack) :named tell_no))",
                "(assert (! (=> (and (not (= value EligUnknown)) (not (= value yes)) (not (= value no))) _ack) :named tell_other))",
            ]
        )
    elif branch:
        lines.insert(5, '(declare-const followup Kleene)')
        lines.insert(6, '(set-info :check-followup "Follow-up state applies")')
        lines.extend(
            [
                "(assert (! (=> (= value KTrue) _ack) :named tell_yes))",
                "(assert (! (=> (= value KFalse) _ack) :named tell_no))",
                "(assert (! (=> (= followup KTrue) _ack) :named tell_other))",
            ]
        )
    elif enum:
        for slot in ("tell_yes", "tell_no", "tell_other"):
            lines.append(f"(assert (! (=> (not (= value EligUnknown)) _ack) :named {slot}))")
    else:
        for slot in ("tell_yes", "tell_no", "tell_other"):
            lines.append(f"(assert (! (=> (= value KTrue) _ack) :named {slot}))")
    return "\n".join(lines)


def instance(provider: str, *, enum: bool = False, branch: bool = False) -> DagInstance:
    return DagInstance(
        experience_uri="experience:typed",
        dag=Dag.from_content(compile_dag(build_source(provider, enum=enum, branch=branch))),
    )


@pytest.mark.parametrize("provider", ["check", "ask", "call"])
@pytest.mark.parametrize("enum", [False, True])
def test_source_and_result_type_are_independent(provider, enum):
    run = DagInstance(
        experience_uri="experience:typed",
        dag=Dag.from_content(compile_dag(build_source(provider, enum=enum, leaf_only=True))),
    )
    node = run.dag.nodes[1]
    assert (
        node.slot_provider.type
        == {"check": "Check", "ask": "AskUser", "call": "CallTool"}[provider]
    )
    assert isinstance(node.value_schema, EnumValueSchema if enum else BooleanValueSchema)
    assert node.node_type == "GeneralNode"
    question, target = _question_for_node(run, node)
    assert question["type"] == ("choice" if enum else "noul")
    if enum:
        assert {k: v for k, v in question["criteria"].items() if k != "__unknown__"} == CHOICES
        assert set(target.choices) == set(CHOICES)
    if provider == "ask":
        assert "user's actual answer" in question["instructions"]
        assert "Has the user provided" not in question["instructions"]
    if provider == "call":
        assert "successful call does not make the value true" in question["instructions"]
        assert "lookup_booking" in question["instructions"]
    actions, _ = run.advance()
    if provider != "check":
        assert actions[0].value_schema == node.value_schema
        if enum:
            assert all(meaning in actions[0].description for meaning in CHOICES.values())


@pytest.mark.parametrize("provider", ["check", "ask", "call"])
@pytest.mark.parametrize("value", [True, False])
def test_boolean_value_is_known_even_when_false(provider, value):
    run = instance(provider)
    run.merge_slot_values({"value": value})
    actions, waiting = run.advance()
    assert 1 in run.executed_nodes
    assert 1 not in waiting
    assert all(a.slot_name != "value" for a in actions)  # Do not ask/call again for False.
    assert bool(actions) is value  # Only the explicit True branch activates these reminders.
    if not value:
        assert run.state == "completed"
        run.merge_slot_values({"value": True})
        assert run.advance()[0]  # A later known value is not latched by earlier completion.
    _, target = _question_for_node(run, run.dag.nodes[1])
    assert _answer_value({"noul": int(value)}, target, DagDeciderConfig()) is value


@pytest.mark.parametrize("provider", ["check", "ask", "call"])
@pytest.mark.parametrize("value", [True, False])
def test_boolean_branches_preserve_the_value_not_source_completion(provider, value):
    run = instance(provider, branch=True)
    run.merge_slot_values({"value": value})
    actions, _ = run.advance()
    assert [a.slot_name for a in actions] == (["tell_yes"] if value else ["tell_no"])
    condition = run.trigger_conditions(actions[0].node_id)[0]
    assert condition.operator == ("is_true" if value else "is_false")


@pytest.mark.parametrize("provider", ["check", "ask", "call"])
@pytest.mark.parametrize("value", ["yes", "no", "other"])
def test_enum_branches_and_explicit_default_use_declared_values(provider, value):
    run = instance(provider, enum=True, branch=True)
    # Unknown input must not take any TellAgent branch (including default).
    assert not any(a.provider.type == "TellAgent" for a in run.advance()[0])
    run.merge_slot_values({"value": value})
    actions, _ = run.advance()
    assert [a.slot_name for a in actions] == [f"tell_{value}"]
    condition = run.trigger_conditions(actions[0].node_id)[0]
    assert condition.operator == "equals" and condition.values == [value]
    assert CHOICES[value] in condition.description
    with pytest.raises(ValueError, match="Invalid value"):
        run.merge_slot_values({"value": "__default__"})


@pytest.mark.parametrize("provider", ["check", "ask", "call"])
def test_enum_default_uses_any_known_value_without_reclassifying_it_as_boolean(provider):
    run = instance(provider, enum=True)
    run.merge_slot_values({"value": "no"})
    assert [a.slot_name for a in run.advance()[0]] == ["tell_yes", "tell_no", "tell_other"]
    _, target = _question_for_node(run, run.dag.nodes[1])
    for choice, confidence in [("__unknown__", 1), ("not_declared", 1), ("yes", 0.1)]:
        assert (
            _answer_value({"choice": choice, "confidence": confidence}, target, DagDeciderConfig())
            is None
        )


@pytest.mark.parametrize("provider", ["check", "ask", "call"])
@pytest.mark.parametrize(
    "enum,bad_value", [(False, "false"), (False, 1), (True, False), (True, "unknown")]
)
def test_values_cannot_cross_schema_types(provider, enum, bad_value):
    run = instance(provider, enum=enum)
    with pytest.raises(ValueError, match="Invalid value"):
        run.merge_slot_values({"value": bad_value})


def test_int_value_schema_rejects_booleans_and_strings_and_accepts_strict_ints():
    smt = """(set-logic ALL)
(set-info :applicability "Passenger count limit")
(declare-const _ack Bool)
(declare-const pax Int)
(set-info :check-pax "How many passengers are on the reservation?")
(set-info :tell-warn_group "Group bookings of 6+ passengers require specialist handling.")
(assert (! (=> (>= pax 6) _ack) :named warn_group))"""
    dag = Dag.from_content(compile_dag(smt))
    assert isinstance(dag.nodes[1].value_schema, IntValueSchema)
    run = DagInstance(experience_uri="experience:int", dag=dag)
    for bad in (True, False, "6", 6.0):
        with pytest.raises(ValueError, match="Invalid value for slot pax"):
            run.merge_slot_values({"pax": bad})
    run.merge_slot_values({"pax": 5})
    assert run.advance()[0] == []
    run.merge_slot_values({"pax": 6})
    actions, _ = run.advance()
    assert [a.slot_name for a in actions] == ["warn_group"]
    conds = run.trigger_conditions(actions[0].node_id)
    assert len(conds) == 1
    assert conds[0].operator == "equals" and conds[0].values == ["6"]


@pytest.mark.parametrize(
    "bad_smt",
    [
        # Empty choices JSON
        r"""(set-logic ALL)
(set-info :applicability "Q")
(declare-const _ack Bool)
(declare-datatypes ((S 0)) (((SUnknown))))
(set-info :choices-S "{}")
(declare-const v S)
(set-info :check-v "Q")
(set-info :tell-r "N")
(assert (! _ack :named r))""",
        # Empty choice description
        r"""(set-logic ALL)
(set-info :applicability "Q")
(declare-const _ack Bool)
(declare-datatypes ((S 0)) (((a) (SUnknown))))
(set-info :choices-S "{\"a\": \"\"}")
(declare-const v S)
(set-info :check-v "Q")
(set-info :tell-r "N")
(assert (! (=> (= v a) _ack) :named r))""",
        # Reserved __unknown__ label
        r"""(set-logic ALL)
(set-info :applicability "Q")
(declare-const _ack Bool)
(declare-datatypes ((S 0)) (((__unknown__) (SUnknown))))
(set-info :choices-S "{\"__unknown__\": \"Unknown\"}")
(declare-const v S)
(set-info :check-v "Q")
(set-info :tell-r "N")
(assert (! _ack :named r))""",
        # Reserved __default__ label
        r"""(set-logic ALL)
(set-info :applicability "Q")
(declare-const _ack Bool)
(declare-datatypes ((S 0)) (((__default__) (SUnknown))))
(set-info :choices-S "{\"__default__\": \"Default\"}")
(declare-const v S)
(set-info :check-v "Q")
(set-info :tell-r "N")
(assert (! _ack :named r))""",
        # Duplicate JSON key in :choices-S
        r"""(set-logic ALL)
(set-info :applicability "Q")
(declare-const _ack Bool)
(declare-datatypes ((S 0)) (((a) (SUnknown))))
(set-info :choices-S "{\"a\": \"A\", \"a\": \"B\"}")
(declare-const v S)
(set-info :check-v "Q")
(set-info :tell-r "N")
(assert (! (=> (= v a) _ack) :named r))""",
        # Missing unknown variant (0 constructors outside :choices-S)
        r"""(set-logic ALL)
(set-info :applicability "Q")
(declare-const _ack Bool)
(declare-datatypes ((S 0)) (((a) (b))))
(set-info :choices-S "{\"a\": \"A\", \"b\": \"B\"}")
(declare-const v S)
(set-info :check-v "Q")
(set-info :tell-r "N")
(assert (! (=> (= v a) _ack) :named r))""",
        # Multiple unknown variants (2 constructors outside :choices-S)
        r"""(set-logic ALL)
(set-info :applicability "Q")
(declare-const _ack Bool)
(declare-datatypes ((S 0)) (((a) (U1) (U2))))
(set-info :choices-S "{\"a\": \"A\"}")
(declare-const v S)
(set-info :check-v "Q")
(set-info :tell-r "N")
(assert (! (=> (= v a) _ack) :named r))""",
        # :call- missing result_question
        r"""(set-logic ALL)
(set-info :applicability "Q")
(declare-datatypes ((Kleene 0)) (((KTrue) (KFalse) (KUnknown))))
(declare-const _ack Bool)
(declare-const v Kleene)
(set-info :call-v "{\"tool_name\": \"lookup\"}")
(assert (! (not (= v KUnknown)) :named r))""",
        # :probe- on Enum or Int sort is forbidden
        r"""(set-logic ALL)
(set-info :applicability "Q")
(declare-const _ack Bool)
(declare-const v Int)
(set-info :probe-v "tool_called:lookup")
(set-info :tell-r "N")
(assert (! (=> (> v 0) _ack) :named r))""",
        # Sort mismatch inside Z3 formula
        r"""(set-logic ALL)
(set-info :applicability "Q")
(declare-datatypes ((Kleene 0)) (((KTrue) (KFalse) (KUnknown))))
(declare-const _ack Bool)
(declare-const v Kleene)
(set-info :check-v "Q")
(set-info :tell-r "N")
(assert (! (=> (= v 42) _ack) :named r))""",
    ],
)
def test_invalid_schemas_and_sort_mismatches_fail_clearly(bad_smt):
    with pytest.raises(ValueError):
        compile_dag(bad_smt)


@pytest.mark.parametrize("raw", [1.5, {}, [], None])
def test_slot_filling_does_not_coerce_non_values_into_booleans(raw):
    with pytest.raises(ValidationError):
        _SlotFillingResult.model_validate({"slot_values": {"value": raw}})


@pytest.mark.parametrize("raw_int", [1, 0])
def test_slot_filling_preserves_ints_without_coercing_to_boolean_slots(raw_int):
    parsed = _SlotFillingResult.model_validate({"slot_values": {"value": raw_int}})
    assert type(parsed.slot_values["value"]) is int
    with pytest.raises(ValueError, match="Invalid value"):
        instance("check").merge_slot_values(parsed.slot_values)


def test_initial_slot_values_cannot_bypass_schema_validation():
    run = instance("check", enum=True)
    run.slot_values["value"] = "undeclared"
    with pytest.raises(ValueError, match="Invalid value"):
        run.advance()


@pytest.mark.parametrize("value,expected", [("default", "tell_normal"), ("express", "tell_express")])
def test_named_default_option_is_distinct_from_default_routing(value, expected):
    graph = Dag.from_content(
        compile_dag(r"""(set-logic ALL)
(set-info :applicability "Shipping")
(declare-const _ack Bool)
(declare-datatypes ((Shipping 0)) (((default) (express) (ShipUnknown))))
(set-info :choices-Shipping "{\"default\": \"Normal delivery\", \"express\": \"Express delivery\"}")
(declare-const shipping Shipping)
(set-info :ask-shipping "Which shipping service?")
(assert (! (not (= shipping ShipUnknown)) :named ask_shipping))
(set-info :tell-tell_normal "Review normal delivery")
(assert (! (=> (= shipping default) _ack) :named tell_normal))
(set-info :tell-tell_express "Review express delivery")
(assert (! (=> (and (not (= shipping ShipUnknown)) (not (= shipping default))) _ack) :named tell_express))""")
    )
    run = DagInstance(experience_uri="experience:shipping", dag=graph)
    run.merge_slot_values({"shipping": value})
    assert [a.slot_name for a in run.advance()[0]] == [expected]


def test_tampered_ir_fields_out_of_sync_with_smt_source_are_rejected():
    data = instance("check", enum=True, branch=True).dag.model_dump(mode="json")
    data["nodes"]["1"]["value_schema"] = {"type": "boolean"}
    with pytest.raises(ValueError, match="out of sync with compiled smt_source"):
        Dag.from_content(json.dumps(data))
