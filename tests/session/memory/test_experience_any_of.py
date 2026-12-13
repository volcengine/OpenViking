from __future__ import annotations

import pytest

from openviking.session.memory.experience.compiler import compile_dag
from openviking.session.memory.experience.dag import Dag, DagInstance

SOURCE = """(set-logic ALL)
(set-info :applicability "Either supported situation")
(declare-datatypes ((Kleene 0)) (((KTrue) (KFalse) (KUnknown))))
(declare-const _ack Bool)
(declare-const a Kleene)
(set-info :check-a "Situation A holds")
(declare-const b Kleene)
(set-info :check-b "Situation B holds")
(define-fun either () Bool (or (= a KTrue) (= b KTrue)))
(set-info :tell-reminder "Apply the scoped correction")
(assert (! (=> either _ack) :named reminder))"""


def instance(source: str = SOURCE) -> DagInstance:
    return DagInstance(experience_uri="experience:test", dag=Dag.from_content(compile_dag(source)))


def descriptions(run: DagInstance, node_id: int = 3) -> list[str]:
    return [condition.description for condition in run.trigger_conditions(node_id)]


def test_disjunction_compiles_without_exposing_macro_as_a_slot():
    built = instance().dag
    assert list(built.nodes) == [1, 2, 3]
    assert built.nodes[3].slot_name == "reminder"
    assert built.nodes[3].predecessors == [1, 2]
    assert Dag.from_content(built.to_content()) == built


@pytest.mark.parametrize(
    ("a", "b", "witness"),
    [
        (True, False, "A"),
        (False, True, "B"),
        (True, None, "A"),
        (None, True, "B"),
        (True, True, "A"),
        (False, False, None),
        (False, None, None),
        (None, False, None),
        (None, None, None),
    ],
)
def test_disjunction_uses_positive_inputs_and_reports_one_sufficient_witness(a, b, witness):
    run = instance()
    run.merge_slot_values(
        {key: value for key, value in {"a": a, "b": b}.items() if value is not None}
    )
    actions, waiting = run.advance()
    assert [action.slot_name for action in actions] == (["reminder"] if witness else [])
    assert set(waiting) <= {1, 2}
    assert "either" not in run.slot_values
    if witness:
        assert descriptions(run) == [f"Situation {witness} holds"]


@pytest.mark.parametrize("confirmed", [False, True])
def test_disjunction_composes_with_conjunctive_guard(confirmed):
    source = """(set-logic ALL)
(set-info :applicability "Either supported situation with confirmation")
(declare-datatypes ((Kleene 0)) (((KTrue) (KFalse) (KUnknown))))
(declare-const _ack Bool)
(declare-const a Kleene)
(set-info :check-a "Situation A holds")
(declare-const b Kleene)
(set-info :check-b "Situation B holds")
(declare-const confirmed Kleene)
(set-info :check-confirmed "The user confirmed")
(define-fun either () Bool (or (= a KTrue) (= b KTrue)))
(set-info :tell-reminder "Apply the scoped correction")
(assert (! (=> (and either (= confirmed KTrue)) _ack) :named reminder))"""
    run = instance(source)
    run.merge_slot_values({"a": True, "confirmed": confirmed})
    actions, _ = run.advance()
    assert [action.slot_name for action in actions] == (["reminder"] if confirmed else [])
    if confirmed:
        assert descriptions(run, 4) == ["Situation A holds", "The user confirmed"]


def test_nested_or_defines_compute_minimal_witness():
    run = instance("""(set-logic ALL)
(set-info :applicability "Nested OR")
(declare-datatypes ((Kleene 0)) (((KTrue) (KFalse) (KUnknown))))
(declare-const _ack Bool)
(declare-const a Kleene)
(set-info :check-a "A")
(declare-const b Kleene)
(set-info :check-b "B")
(declare-const c Kleene)
(set-info :check-c "C")
(define-fun ab () Bool (or (= a KTrue) (= b KTrue)))
(define-fun abc () Bool (or ab (= c KTrue)))
(set-info :tell-r "Act")
(assert (! (=> abc _ack) :named r))""")
    run.merge_slot_values({"b": True})
    actions, waiting = run.advance()
    assert [a.slot_name for a in actions] == ["r"]
    assert waiting == []
    assert descriptions(run, 4) == ["B"]
    assert run.slot_values == {"b": True}


def test_gated_branch_requires_gate_to_hold():
    run = instance("""(set-logic ALL)
(set-info :applicability "Gated disjunction")
(declare-datatypes ((Kleene 0)) (((KTrue) (KFalse) (KUnknown))))
(declare-const _ack Bool)
(declare-const gate Kleene)
(set-info :check-gate "Prerequisite")
(declare-const a Kleene)
(set-info :check-a "A")
(declare-const b Kleene)
(set-info :check-b "B")
(set-info :tell-r "Act")
(assert (! (=> (or (and (= gate KTrue) (= a KTrue)) (= b KTrue)) _ack) :named r))""")
    run.merge_slot_values({"gate": False, "a": True, "b": False})
    assert run.advance()[0] == []
    run.merge_slot_values({"gate": True})
    assert [action.slot_name for action in run.advance()[0]] == ["r"]
    assert descriptions(run, 4) == ["Prerequisite", "A"]


def test_enum_route_disjunction_joins_only_selected_route_evidence():
    run = instance(r"""(set-logic ALL)
(set-info :applicability "Alternative paths")
(declare-datatypes ((Kleene 0)) (((KTrue) (KFalse) (KUnknown))))
(declare-const _ack Bool)
(declare-datatypes ((Route 0)) (((left) (right) (RouteUnknown))))
(set-info :choices-Route "{\"left\": \"Left route applies\", \"right\": \"Right route applies\"}")
(declare-const route Route)
(set-info :check-route "Which route?")
(declare-const a Kleene)
(set-info :check-a "A")
(declare-const b Kleene)
(set-info :check-b "B")
(set-info :tell-r "Act")
(assert (! (=> (or (and (= route left) (= a KTrue))
                   (and (= route right) (= b KTrue)))
               _ack)
           :named r))""")
    run.merge_slot_values({"route": "left", "a": False, "b": True})
    assert run.advance()[0] == []
    run.merge_slot_values({"route": "right"})
    assert [action.slot_name for action in run.advance()[0]] == ["r"]
    conditions = run.trigger_conditions(4)
    assert conditions[0].operator == "equals"
    assert conditions[0].values == ["right"]
    assert [item.description for item in conditions] == ["Which route? — Right route applies", "B"]


def test_disjunction_recomputes_after_completion_instead_of_latching_true():
    run = instance()
    run.merge_slot_values({"a": True, "b": True, "reminder": True})
    assert run.advance() == ([], [])
    assert run.state == "completed"
    run.merge_slot_values({"a": False, "b": False, "reminder": False})
    assert run.advance()[0] == []
    run.merge_slot_values({"b": True})
    assert [action.slot_name for action in run.advance()[0]] == ["reminder"]
    assert descriptions(run) == ["Situation B holds"]


def test_disjunction_macro_does_not_accept_external_slot_values():
    run = instance()
    with pytest.raises(ValueError, match="Unknown slot: either"):
        run.merge_slot_values({"either": True})
    assert run.advance()[0] == []


def test_tautological_disjunction_guard_is_rejected_by_non_vacuity_gate():
    dead = """(set-logic ALL)
(set-info :applicability "Dead guard")
(declare-datatypes ((Kleene 0)) (((KTrue) (KFalse) (KUnknown))))
(declare-const _ack Bool)
(declare-const a Kleene)
(set-info :check-a "Situation A holds")
(set-info :tell-reminder "Never fires")
(assert (! (=> (and (= a KTrue) (not (or (= a KTrue) (= a KUnknown)))) _ack) :named reminder))"""
    with pytest.raises(
        ValueError, match="Unreachable/dead SMT rule 'reminder': condition can never trigger"
    ):
        compile_dag(dead)
