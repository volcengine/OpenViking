from __future__ import annotations

import pytest

from openviking.session.memory.experience.compiler import compile_dag
from openviking.session.memory.experience.dag import Dag, DagInstance, GeneralNode

SOURCE = """(set-logic ALL)
(set-info :applicability "All required conditions")
(declare-datatypes ((Kleene 0)) (((KTrue) (KFalse) (KUnknown))))
(declare-const _ack Bool)
(declare-const a Kleene)
(set-info :check-a "Condition A")
(declare-const b Kleene)
(set-info :check-b "Condition B")
(define-fun both () Bool (and (= a KTrue) (= b KTrue)))
(set-info :tell-r "Apply the scoped correction")
(assert (! (=> both _ack) :named r))"""


def instance(source: str = SOURCE) -> DagInstance:
    return DagInstance(experience_uri="experience:and", dag=Dag.from_content(compile_dag(source)))


def test_define_fun_conjunction_is_local_and_round_trips():
    dag = instance().dag
    assert list(dag.nodes) == [1, 2, 3]
    assert all(isinstance(node, GeneralNode) for node in dag.nodes.values())
    assert len(dag.defines) == 1 and dag.defines[0].name == "both"
    assert dag.nodes[3].slot_name == "r"
    assert dag.nodes[3].predecessors == [1, 2]
    assert Dag.from_content(dag.to_content()) == dag


@pytest.mark.parametrize("a", [True, False, None])
@pytest.mark.parametrize("b", [True, False, None])
@pytest.mark.parametrize("use_define", [True, False], ids=["define_fun", "inline_and"])
def test_conjunction_requires_all_inputs_in_kleene_logic(a, b, use_define):
    source = SOURCE
    if not use_define:
        source = source.replace(
            "(define-fun both () Bool (and (= a KTrue) (= b KTrue)))\n", ""
        ).replace("(=> both _ack)", "(=> (and (= a KTrue) (= b KTrue)) _ack)")
    run = instance(source)
    run.merge_slot_values(
        {key: value for key, value in {"a": a, "b": b}.items() if value is not None}
    )
    actions, waiting = run.advance()
    assert [action.slot_name for action in actions] == (["r"] if a is True and b is True else [])
    assert "both" not in run.slot_values
    assert all(run.dag.nodes[nid].slot_name != "both" for nid in waiting)
    if actions:
        assert [c.description for c in run.trigger_conditions(actions[0].node_id)] == [
            "Condition A",
            "Condition B",
        ]


@pytest.mark.parametrize("value", [True, False, None])
def test_define_fun_macro_cannot_be_filled_by_a_model(value):
    with pytest.raises(ValueError, match="Unknown slot: both"):
        instance().merge_slot_values({"both": value})


def test_conjunction_recomputes_without_latching_previous_success():
    run = instance()
    run.merge_slot_values({"a": True, "b": True, "r": True})
    assert run.advance() == ([], [])
    run.merge_slot_values({"a": False, "r": False})
    assert run.advance()[0] == []
    run.merge_slot_values({"a": True})
    assert [action.slot_name for action in run.advance()[0]] == ["r"]


@pytest.mark.parametrize(
    "bad_define",
    [
        "(define-fun both () Bool (and (= a KTrue) (= unknown KTrue)))",
        "(define-fun both () Bool (both))",
        "(define-fun-rec both () Bool true)",
        "(define-fun both () Bool (forall ((x Int)) (> x 0)))",
    ],
)
def test_define_fun_rejects_invalid_or_recursive_or_quantified_bodies(bad_define):
    with pytest.raises(ValueError):
        instance(
            SOURCE.replace(
                "(define-fun both () Bool (and (= a KTrue) (= b KTrue)))", bad_define
            )
        )


def test_single_input_conjunction_triggers_independently_of_other_variables():
    run = instance(SOURCE.replace("(and (= a KTrue) (= b KTrue))", "(= a KTrue)"))
    run.merge_slot_values({"a": True, "b": False})
    assert [action.slot_name for action in run.advance()[0]] == ["r"]
    assert [c.description for c in run.trigger_conditions(3)] == ["Condition A"]


def test_mutually_exclusive_enum_conjunction_is_rejected_at_compile_time():
    dead_enum_and = r"""(set-logic ALL)
(set-info :applicability "Impossible conjunction across mutually exclusive enum branches")
(declare-datatypes ((Kleene 0)) (((KTrue) (KFalse) (KUnknown))))
(declare-const _ack Bool)
(declare-datatypes ((Route 0)) (((left) (right) (RouteUnknown))))
(set-info :choices-Route "{\"left\": \"Left\", \"right\": \"Right\"}")
(declare-const route Route)
(set-info :check-route "Route")
(set-info :tell-r "Act")
(assert (! (=> (and (= route left) (= route right)) _ack) :named r))"""
    with pytest.raises(
        ValueError, match="Unreachable/dead SMT rule 'r': condition can never trigger"
    ):
        compile_dag(dead_enum_and)


@pytest.mark.parametrize("outer,inner", [("and", "or"), ("or", "and")])
@pytest.mark.parametrize(
    "a,b,c", [(True, False, True), (False, True, False), (True, True, False), (True, True, True)]
)
def test_nested_and_or_defines_report_minimal_causal_core(outer, inner, a, b, c):
    run = instance(f"""(set-logic ALL)
(set-info :applicability "Mixed joins")
(declare-datatypes ((Kleene 0)) (((KTrue) (KFalse) (KUnknown))))
(declare-const _ack Bool)
(declare-const a Kleene)
(set-info :check-a "A")
(declare-const b Kleene)
(set-info :check-b "B")
(declare-const c Kleene)
(set-info :check-c "C")
(define-fun first () Bool ({inner} (= a KTrue) (= b KTrue)))
(define-fun joined () Bool ({outer} first (= c KTrue)))
(set-info :tell-r "Act")
(assert (! (=> joined _ack) :named r))""")
    run.merge_slot_values({"a": a, "b": b, "c": c})
    actions, _ = run.advance()
    expected = ((a or b) and c) if outer == "and" else ((a and b) or c)
    assert [action.slot_name for action in actions] == (["r"] if expected else [])
    if actions:
        conditions = [condition.description for condition in run.trigger_conditions(4)]
        if outer == "and":
            assert conditions == (["A"] if a else ["B"]) + ["C"]
        elif a and b:
            assert conditions in (["A", "B"], ["C"])
        elif c:
            assert conditions == ["C"]
        else:
            assert conditions == ["A", "B"]
