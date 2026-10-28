# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
from __future__ import annotations

import pytest
from pydantic import ValidationError

from openviking.service.experience_dag_decider import _answer_value, _question_for_node
from openviking.service.experience_runtime import _SlotFillingResult
from openviking.session.memory.experience.compiler import compile_dag
from openviking.session.memory.experience.dag import (
    BooleanValueSchema,
    ConditionalBranch,
    Dag,
    DagInstance,
    EnumValueSchema,
)
from openviking_cli.utils.config.agent_evolution_config import DagDeciderConfig

CHOICES = {
    "yes": "Eligible for the operation",
    "no": "Ineligible for the operation",
    "other": "Another known state",
}


def expression(provider: str, *, enum: bool = False) -> str:
    args = '"What is the current eligibility?"' if enum else '"Is the current booking eligible?"'
    if provider == "call":
        args = f'"lookup_booking", "Use the current booking", result={args}'
    if enum:
        args += f", choices={CHOICES!r}"
    return f"{provider}({args})"


def instance(provider: str, *, enum: bool = False, branch: bool = False) -> DagInstance:
    source = f"""dag = workflow("Typed eligibility")
value = {expression(provider, enum=enum)}
yes = tell("Handle eligibility")
no = tell("Handle ineligibility")
other = tell("Handle another known state")
"""
    # Connect all leaf reminders so they cannot appear as unconditional root advice.
    if branch and enum:
        source += 'value.case("yes", yes)\nvalue.case("no", no)\nvalue.default(other)'
    elif branch:
        source += "value.if_true(yes)\nvalue.if_false(no)\nno.if_true(other)"
    else:
        source += "value.default(yes, no, other)" if enum else "value.if_true(yes, no, other)"
    return DagInstance(experience_uri="experience:typed", dag=Dag.from_content(compile_dag(source)))


@pytest.mark.parametrize("provider", ["check", "ask", "call"])
@pytest.mark.parametrize("enum", [False, True])
def test_source_and_result_type_are_independent(provider, enum):
    run = instance(provider, enum=enum)
    # A leaf information node has no branch shape from which to infer its type.
    run.dag = Dag.from_content(
        compile_dag(f'dag = workflow("Typed leaf")\nvalue = {expression(provider, enum=enum)}')
    )
    node = run.dag.nodes[1]
    assert (
        node.slot_provider.type
        == {"check": "Check", "ask": "AskUser", "call": "CallTool"}[provider]
    )
    assert isinstance(node.value_schema, EnumValueSchema if enum else BooleanValueSchema)
    assert node.node_type == "GeneralNode"  # Output type is not inferred from routing.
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
    assert [a.slot_name for a in actions] == (["yes"] if value else ["no"])
    condition = run.trigger_conditions(actions[0].node_id)[0]
    assert condition.operator == ("is_true" if value else "is_false")


@pytest.mark.parametrize("provider", ["check", "ask", "call"])
@pytest.mark.parametrize("value", ["yes", "no", "other"])
def test_enum_branches_and_explicit_default_use_declared_values(provider, value):
    run = instance(provider, enum=True, branch=True)
    assert isinstance(run.dag.nodes[1], ConditionalBranch)
    # Unknown input must not take the default branch.
    assert not any(a.provider.type == "TellAgent" for a in run.advance()[0])
    run.merge_slot_values({"value": value})
    actions, _ = run.advance()
    assert [a.slot_name for a in actions] == [value]
    condition = run.trigger_conditions(actions[0].node_id)[0]
    assert condition.operator == "equals" and condition.values == [value]
    assert CHOICES[value] in condition.description
    with pytest.raises(ValueError, match="Invalid value"):
        run.merge_slot_values({"value": "__default__"})


@pytest.mark.parametrize("provider", ["check", "ask", "call"])
def test_enum_default_uses_any_known_value_without_reclassifying_it_as_boolean(provider):
    run = instance(provider, enum=True)
    run.merge_slot_values({"value": "no"})
    assert [a.slot_name for a in run.advance()[0]] == ["yes", "no", "other"]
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


@pytest.mark.parametrize(
    "declaration",
    [
        'check("Q", choices={})',
        'check("Q", choices={"a": ""})',
        'ask("Q", choices={"__unknown__": "Unknown"})',
        'ask("Q", choices={"__default__": "Other"})',
        'check("Q", choices={"a": "A", "a": "B"})',
        'check("Q", choices=["a", "b"])',
        'check("Q", choices={"a": "A"}, choices={"b": "B"})',
        'check("Q", **{"choices": {"a": "A"}})',
        'check("Q", choices=dict(a="A"))',
        'tell("Q", choices={"a": "A"})',
        'choose("Q")',
        'call("lookup")',
        'call("lookup", result="")',
    ],
)
def test_invalid_schemas_and_removed_factories_fail_clearly(declaration):
    with pytest.raises(ValueError):
        compile_dag(f'dag = workflow("Q")\nvalue = {declaration}')


@pytest.mark.parametrize(
    "enum,relation",
    [
        (False, 'value.case("yes", note)'),
        (False, "value.default(note)"),
        (True, "value.if_true(note)"),
        (True, "value.if_false(note)"),
        (True, 'value.case("undeclared", note)'),
        (True, 'value.if_true(note)\nvalue.case("yes", note)'),
    ],
)
def test_branch_edges_must_agree_with_the_explicit_type(enum, relation):
    with pytest.raises(ValueError):
        compile_dag(
            f'dag = workflow("Q")\nvalue = {expression("check", enum=enum)}\nnote = tell("N")\n{relation}'
        )


@pytest.mark.parametrize("raw", [1, 0, {}, []])
def test_slot_filling_does_not_coerce_non_values_into_booleans(raw):
    with pytest.raises(ValidationError):
        _SlotFillingResult.model_validate({"slot_values": {"value": raw}})


def test_initial_slot_values_cannot_bypass_schema_validation():
    run = instance("check", enum=True)
    run.slot_values["value"] = "undeclared"
    with pytest.raises(ValueError, match="Invalid value"):
        run.advance()


@pytest.mark.parametrize("value,expected", [("default", "normal"), ("express", "express")])
def test_named_default_option_is_distinct_from_default_routing(value, expected):
    graph = Dag.from_content(
        compile_dag("""dag = workflow("Shipping")
shipping = ask("Which shipping service?", choices={"default": "Normal delivery", "express": "Express delivery"})
normal = tell("Review normal delivery")
express = tell("Review express delivery")
shipping.case("default", normal)
shipping.default(express)""")
    )
    run = DagInstance(experience_uri="experience:shipping", dag=graph)
    run.merge_slot_values({"shipping": value})
    assert [a.slot_name for a in run.advance()[0]] == [expected]


def test_branch_shape_cannot_supply_a_missing_value_schema():
    import json

    data = instance("check", enum=True, branch=True).dag.model_dump(mode="json")
    del data["nodes"]["1"]["value_schema"]
    with pytest.raises(ValueError, match="requires an enum value schema"):
        Dag.from_content(json.dumps(data))
