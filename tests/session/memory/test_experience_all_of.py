from __future__ import annotations

import pytest

from openviking.session.memory.experience.compiler import compile_dag
from openviking.session.memory.experience.dag import AllOfNode, Dag, DagInstance

SOURCE = """dag = workflow("All required conditions")
a = check("Condition A")
b = check("Condition B")
both = all_of(a, b)
r = tell("Apply the scoped correction")
both.if_true(r)"""


def instance(source: str = SOURCE) -> DagInstance:
    return DagInstance(experience_uri="experience:and", dag=Dag.from_content(compile_dag(source)))


def test_all_of_is_a_native_local_node_and_round_trips():
    dag = instance().dag
    node = dag.nodes[3]
    assert isinstance(node, AllOfNode)
    assert node.predecessors == [1, 2]
    assert "slot_provider" not in node.model_dump()
    assert "value_schema" not in node.model_dump()
    assert dag.nodes[4].predecessors == [3]
    assert Dag.from_content(dag.to_content()) == dag


@pytest.mark.parametrize("a", [True, False, None])
@pytest.mark.parametrize("b", [True, False, None])
@pytest.mark.parametrize("explicit", [True, False], ids=["all_of", "ordinary-multi-parent"])
def test_all_of_and_existing_implicit_and_require_all_inputs(a, b, explicit):
    source = SOURCE
    if not explicit:
        source = source.replace("both = all_of(a, b)\n", "").replace(
            "both.if_true(r)", "a.if_true(r)\nb.if_true(r)"
        )
    run = instance(source)
    run.merge_slot_values(
        {key: value for key, value in {"a": a, "b": b}.items() if value is not None}
    )
    actions, waiting = run.advance()
    assert [action.slot_name for action in actions] == (["r"] if a is True and b is True else [])
    if explicit:
        assert 3 not in waiting
        assert "both" not in run.slot_values
    if actions:
        assert [c.description for c in run.trigger_conditions(actions[0].node_id)] == [
            "Condition A",
            "Condition B",
        ]


@pytest.mark.parametrize("value", [True, False, None])
def test_all_of_cannot_be_filled_by_a_model(value):
    with pytest.raises(ValueError, match="AllOfNode both is evaluated locally"):
        instance().merge_slot_values({"both": value})


def test_all_of_recomputes_without_latching_previous_success():
    run = instance()
    run.merge_slot_values({"a": True, "b": True, "r": True})
    assert run.advance() == ([], [])
    run.merge_slot_values({"a": False, "r": False})
    assert run.advance()[0] == []
    run.merge_slot_values({"a": True})
    assert [action.slot_name for action in run.advance()[0]] == ["r"]


@pytest.mark.parametrize(
    "expression",
    [
        "all_of()",
        "all_of(a, a)",
        "all_of(unknown)",
        "all_of(True)",
        "all_of(a, True)",
        "all_of([a, b])",
        "all_of(a, b, choices={})",
    ],
)
def test_all_of_rejects_invalid_inputs(expression):
    with pytest.raises(ValueError):
        instance(SOURCE.replace("all_of(a, b)", expression))


def test_all_of_accepts_a_single_input():
    run = instance(SOURCE.replace("all_of(a, b)", "all_of(a)"))
    run.merge_slot_values({"a": True, "b": False})
    assert [action.slot_name for action in run.advance()[0]] == ["r"]


def test_all_of_preserves_cycle_and_duplicate_edge_validation():
    with pytest.raises(ValueError, match="cycle"):
        instance(SOURCE + "\nboth.if_true(a)")
    with pytest.raises(ValueError, match="Duplicate true target on a: both"):
        instance(SOURCE + "\na.if_true(both)")


@pytest.mark.parametrize("exit", ["if_false(r)", 'case("yes", r)', "default(r)"])
def test_all_of_has_only_a_deterministic_true_exit(exit):
    with pytest.raises(ValueError, match="all_of, any_of and tell"):
        instance(SOURCE.replace("both.if_true(r)", f"both.{exit}"))


def test_all_of_does_not_count_unreachable_true_values():
    run = instance("""dag = workflow("Only the selected path counts")
route = check("Route", choices={"left": "Left", "right": "Right"})
a = check("A")
b = check("B")
route.case("left", a)
route.case("right", b)
both = all_of(a, b)
r = tell("Act")
both.if_true(r)""")
    for choice in ("left", "right"):
        run.merge_slot_values({"route": choice, "a": True, "b": True})
        assert run.advance()[0] == []


@pytest.mark.parametrize("outer,inner", [("all_of", "any_of"), ("any_of", "all_of")])
@pytest.mark.parametrize(
    "a,b,c", [(True, False, True), (False, True, False), (True, True, False), (True, True, True)]
)
def test_all_of_and_any_of_nest_and_report_only_relevant_evidence(outer, inner, a, b, c):
    run = instance(f"""dag = workflow("Mixed joins")
a = check("A")
b = check("B")
c = check("C")
first = {inner}(a, b)
joined = {outer}(first, c)
r = tell("Act")
joined.if_true(r)""")
    run.merge_slot_values({"a": a, "b": b, "c": c})
    actions, _ = run.advance()
    expected = ((a or b) and c) if outer == "all_of" else ((a and b) or c)
    assert [action.slot_name for action in actions] == (["r"] if expected else [])
    if actions:
        conditions = [condition.description for condition in run.trigger_conditions(6)]
        if outer == "all_of":
            assert sorted(conditions) == sorted((["A"] if a else ["B"]) + ["C"])
        elif c:
            assert conditions == ["C"]  # The direct input reaches the OR first.
        else:
            assert conditions == ["A", "B"]
