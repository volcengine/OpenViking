from __future__ import annotations

from types import SimpleNamespace

import pytest

from openviking.session.memory.dataclass import MemoryFile, ResolvedOperation, ResolvedOperations
from openviking.session.memory.experience.compiler import compile_dag
from openviking.session.memory.experience.dag import Dag, DagInstance
from openviking.session.memory.extract_loop import ExtractLoop
from openviking.session.memory.utils.memory_file_utils import MemoryFileUtils

SOURCE = """dag = workflow("Check an order")
order_id = ask("Do you confirm the identified order?")
order = call("query_order", "Use order_id from context", result="Was the order found?")
order_id.if_true(order)"""


def dag(source: str = SOURCE) -> Dag:
    return Dag.model_validate_json(compile_dag(source))


def instance(source: str = SOURCE) -> DagInstance:
    return DagInstance(
        experience_uri="viking://user/u/memories/experiences/order.md", dag=dag(source)
    )


def operation(source: str, *, page_id: int = 1, name: str = "order") -> ResolvedOperation:
    return ResolvedOperation(
        memory_type="experiences",
        uris=[f"viking://user/u/memories/experiences/{name}.md"],
        page_id=page_id,
        memory_fields={"content": source, "experience_name": name},
        old_memory_file_content=None,
    )


def test_source_builds_internal_ids_without_handwritten_ids():
    built = dag()

    assert list(built.nodes) == [1, 2]
    assert built.nodes[1].slot_name == "order_id"
    assert built.nodes[2].slot_name == "order"
    assert built.nodes[2].predecessors == [1]


def test_fanout_and_and_join_are_explicit():
    built = dag("""dag = workflow("verify cancellation")
reservation = call("get_reservation_details", result="Was the reservation found?")
payment = call("get_payment_details", result="Was the payment found?")
insurance = call("get_insurance_details", result="Does the reservation have insurance?")
verified = check("Payment and insurance details are both available")
cancel = call("cancel_reservation", result="Was the reservation cancelled?")
reservation.if_true(payment, insurance)
payment.if_true(verified)
insurance.if_true(verified)
verified.if_true(cancel)""")

    assert built.successors(1) == [2, 3]
    assert built.nodes[4].predecessors == [2, 3]
    assert built.nodes[5].predecessors == [4]

    run = instance(
        """dag = workflow("verify cancellation")
reservation = call("get_reservation_details", result="Was the reservation found?")
payment = call("get_payment_details", result="Was the payment found?")
insurance = call("get_insurance_details", result="Does the reservation have insurance?")
verified = check("Payment and insurance details are both available")
reservation.if_true(payment, insurance)
payment.if_true(verified)
insurance.if_true(verified)"""
    )
    run.advance()
    run.merge_slot_values({"reservation": True})
    assert [action.slot_name for action in run.advance()[0]] == ["payment", "insurance"]
    run.merge_slot_values({"payment": True})
    actions, waiting = run.advance()
    assert [action.slot_name for action in actions] == ["insurance"]
    assert waiting == []
    run.merge_slot_values({"insurance": True})
    actions, waiting = run.advance()
    assert actions == []
    assert waiting == [4]


def test_boolean_and_named_branches_use_object_references():
    built = dag("""dag = workflow("route request")
eligible = check("Request is eligible")
approve = tell("Approve request")
transfer = tell("Transfer request")
intent = check("Which operation is requested?", choices={'cancel': 'Cancellation requested', 'modify': 'Modification requested', 'other': 'Another explicitly identified operation'})
cancel = tell("Cancel")
modify = tell("Modify")
eligible.if_true(approve)
eligible.if_false(transfer)
intent.case("cancel", cancel)
intent.case("modify", modify)
intent.default(transfer)""")

    assert built.nodes[1].node_type == "IfElseBranch"
    assert built.nodes[1].true_branch == [2]
    assert built.nodes[1].false_branch == [3]
    assert built.nodes[4].node_type == "ConditionalBranch"
    assert built.nodes[4].branch_mapping == {"cancel": [5], "modify": [6]}
    assert built.nodes[4].default_branch == [3]


def test_false_boolean_selects_false_branch():
    run = instance(
        """dag = workflow("Confirm cancellation")
confirm = ask("Confirm cancellation?")
cancel = call("cancel_reservation", result="Was the reservation cancelled?")
stop = tell("Do not cancel")
confirm.if_true(cancel)
confirm.if_false(stop)"""
    )
    run.advance()

    run.merge_slot_values({"confirm": False})
    actions, _ = run.advance()

    assert [action.slot_name for action in actions] == ["stop"]


@pytest.mark.parametrize(
    "source",
    [
        "import os",
        "dag = workflow('x')",
        "node = ask('x')",
        "dag = workflow('x')\nnode = ask('x')\nnode.if_true(unknown)",
        "dag = workflow('x')\nnode = ask('x')\nnode.case('x', node)",
        "dag = workflow('x')\nnode = call('ask_for_advice')",
        "dag = workflow('x')\nnode = call('search_exp')",
        "dag = workflow('x')\nnode = call('search_advice')",
        "dag = workflow('x')\nnode = call('search_experience')",
        "dag = workflow('x')\nnode = call('read_experience')",
        "dag = workflow('x')\nnode = check('x')\nnode.if_true(node)\nnode.if_true(node)",
        "dag = workflow('x')\nnode = ask('x')\nnode.id",
    ],
)
def test_rejects_invalid_source(source):
    with pytest.raises(ValueError):
        compile_dag(source)


def test_ask_and_call_advance_with_declared_boolean_values():
    run = instance()
    actions, _ = run.advance()
    assert [action.slot_name for action in actions] == ["order_id"]

    run.merge_slot_values({"order_id": True})
    actions, _ = run.advance()
    assert [action.slot_name for action in actions] == ["order"]

    run.merge_slot_values({"order": True})
    assert run.advance() == ([], [])
    assert run.state == "completed"

    with pytest.raises(ValueError, match="Invalid value for slot order"):
        instance().merge_slot_values({"order": {"reservation_id": "DF89BM"}})


def test_tell_advances_only_with_true():
    run = instance(
        """dag = workflow("Locate reservation")
identify_target = tell("Identify the matching reservation")
continue_work = tell("Continue with the selected reservation")
identify_target.if_true(continue_work)"""
    )
    run.advance()
    run.merge_slot_values({"identify_target": False})
    actions, _ = run.advance()
    assert [action.slot_name for action in actions] == ["identify_target"]

    run.merge_slot_values({"identify_target": True})
    actions, _ = run.advance()
    assert [action.slot_name for action in actions] == ["continue_work"]
    assert run.slot_values["identify_target"] is True


def test_enum_accepts_declared_values_and_routes_unmapped_values_to_default():
    run = instance(
        """dag = workflow("Route request")
intent = check("Which operation is requested?", choices={'cancel': 'Cancellation requested', 'modify': 'Modification requested', 'other': 'Another explicitly identified operation'})
cancel = tell("Cancel")
fallback = tell("Escalate")
intent.case("cancel", cancel)
intent.default(fallback)"""
    )
    run.advance()

    with pytest.raises(ValueError, match="Invalid value for slot intent"):
        run.merge_slot_values({"intent": "invented"})

    run.merge_slot_values({"intent": "other"})
    actions, _ = run.advance()
    assert [action.slot_name for action in actions] == ["fallback"]


def test_enum_rejects_undeclared_default_case_label():
    with pytest.raises(ValueError, match="Undeclared enum branch label"):
        compile_dag(
            """dag = workflow("Route request")
intent = check("Which operation is requested?", choices={'cancel': 'Cancellation requested', 'modify': 'Modification requested', 'other': 'Another explicitly identified operation'})
fallback = tell("Escalate")
intent.case("__default__", fallback)"""
        )


def test_source_round_trip_preserves_literal_links():
    source = """dag = workflow('[order](https://example.com?q="x")')
order = tell("Finish")"""
    file = MemoryFile(
        uri="viking://user/u/memories/experiences/order.md",
        content=source,
        memory_type="experiences",
        links=[
            {"to_uri": "viking://user/u/memories/trajectories/a.md", "link_type": "derived_from"}
        ],
    )

    restored = MemoryFileUtils.read(MemoryFileUtils.write(file), uri=file.uri)

    assert restored.plain_content() == source
    assert dag(restored.plain_content()).applicability == '[order](https://example.com?q="x")'
    assert restored.links == file.links


@pytest.mark.asyncio
async def test_invalid_experience_does_not_block_valid_experience_operation():
    loop = object.__new__(ExtractLoop)
    valid = operation(SOURCE, name="valid")
    invalid = operation(
        "dag = workflow('x')\nnode = ask('x')\nnode.if_true(missing)", page_id=2, name="invalid"
    )
    batch = ResolvedOperations(
        upsert_operations=[valid, invalid], delete_file_contents=[], errors=[]
    )

    from openviking.session.memory.memory_type_registry import (
        MemoryTypeRegistry,
        resolve_memory_templates_dir,
    )
    from openviking.session.memory.memory_updater import ExtractContext

    registry = MemoryTypeRegistry(load_schemas=False)
    registry.load_from_yaml(str(resolve_memory_templates_dir() / "experiences.yaml"))
    loop.context_provider = SimpleNamespace(get_memory_schemas=lambda _: registry.list_all())
    loop.ctx = None
    loop._extract_context = ExtractContext([])
    errors = await loop._validate_content_gates(batch)
    loop._discard_invalid_content_operations(batch, errors)

    assert [item.memory_fields["experience_name"] for item in batch.upsert_operations] == ["valid"]
    assert dag(batch.upsert_operations[0].memory_fields["content"])


def test_execution_order_survives_later_completion_of_lower_node_id():
    run = instance("""dag = workflow("independent reminders")
later = check("later request")
early = check("opening request")
later_note = tell("later reminder")
early_note = tell("opening reminder")
later.if_true(later_note)
early.if_true(early_note)""")
    run.merge_slot_values({"early": True, "early_note": True})
    run.advance()
    assert run.executed_nodes == [2, 4]
    run = DagInstance.model_validate_json(run.model_dump_json())
    run.merge_slot_values({"later": True, "later_note": True})
    run.advance()
    assert run.executed_nodes == [2, 4, 1, 3]
    assert run.state == "completed"


@pytest.mark.parametrize(
    "factory",
    [
        'check("Eligible?")',
        'ask("Eligible?")',
        'call("lookup", result="Eligible?")',
        'check("State?", choices={"a": "A", "b": "B"})',
        'ask("State?", choices={"a": "A", "b": "B"})',
        'call("lookup", result="State?", choices={"a": "A", "b": "B"})',
        'tell("Review")',
        "any_of(condition)",
    ],
)
def test_then_is_rejected_instead_of_silently_rewritten(factory):
    from openviking.session.memory.experience.compiler import normalize_dag_source

    source = f"""dag = workflow("No implicit relations")
condition = check("Applicable?")
value = {factory}
note = tell("Review the result")
value.then(note)"""
    for parse in (compile_dag, normalize_dag_source):
        with pytest.raises(ValueError, match=r"DAG source line 5: \.then\(\) is removed"):
            parse(source)


@pytest.mark.parametrize(
    ("factory", "method", "selected", "unselected"),
    [
        ('check("Eligible?")', "if_true", True, False),
        ('check("Eligible?")', "if_false", False, True),
        ('check("State?", choices={"a": "A", "b": "B"})', "case", "a", "b"),
        ('check("State?", choices={"a": "A", "b": "B"})', "default", "b", "a"),
    ],
)
@pytest.mark.parametrize("repeated_calls", [False, True])
def test_explicit_branches_preserve_fanout_and_known_value_semantics(
    factory, method, selected, unselected, repeated_calls
):
    source = f"""dag = workflow("Fanout")
value = {factory}
a = tell("First reminder")
b = tell("Second reminder")
other = tell("Other branch")
"""
    prefix = '"a", ' if method == "case" else ""
    source += (
        f"value.{method}({prefix}a)\nvalue.{method}({prefix}b)"
        if repeated_calls
        else f"value.{method}({prefix}a, b)"
    )
    opposite = {
        "if_true": "if_false(other)",
        "if_false": "if_true(other)",
        "case": "default(other)",
        "default": 'case("a", other)',
    }[method]
    source += f"\nvalue.{opposite}"
    run = instance(source)
    assert run.advance() == ([], [1])  # Unknown is neither False nor a default value.
    run.merge_slot_values({"value": selected})
    assert [a.slot_name for a in run.advance()[0]] == ["a", "b"]
    run.merge_slot_values({"value": unselected})
    assert [a.slot_name for a in run.advance()[0]] == ["other"]
    assert Dag.from_content(run.dag.to_content()) == run.dag


@pytest.mark.parametrize(
    ("factory", "branches"),
    [
        ('check("Eligible?")', "value.if_true(note)\nvalue.if_false(note)"),
        (
            'check("State?", choices={"a": "A", "b": "B"})',
            'value.case("a", note)\nvalue.default(note)',
        ),
    ],
)
def test_distinct_branches_can_share_a_target_without_duplicate_predecessors(factory, branches):
    run = instance(f"""dag = workflow("Shared reminder")
value = {factory}
note = tell("Review")
{branches}""")
    assert run.dag.nodes[2].predecessors == [1]
    assert run.advance() == ([], [1])
    for value in [True, False] if "Eligible" in factory else ["a", "b"]:
        run.merge_slot_values({"value": value})
        assert [a.slot_name for a in run.advance()[0]] == ["note"]


@pytest.mark.parametrize(
    ("factory", "method"),
    [
        ('check("Eligible?")', "if_true"),
        ('check("Eligible?")', "if_false"),
        ('check("State?", choices={"a": "A", "b": "B"})', "case"),
        ('check("State?", choices={"a": "A", "b": "B"})', "default"),
        ('tell("Review")', "if_true"),
    ],
)
@pytest.mark.parametrize("repeated_calls", [False, True])
def test_branch_targets_must_be_distinct(factory, method, repeated_calls):
    prefix = '"a", ' if method == "case" else ""
    relations = (
        f"value.{method}({prefix}note)\nvalue.{method}({prefix}note)"
        if repeated_calls
        else f"value.{method}({prefix}note, note)"
    )
    with pytest.raises(ValueError, match=f"Duplicate {method} target"):
        dag(f"""dag = workflow("No duplicate targets")
value = {factory}
note = tell("Review")
{relations}""")


GLUE_BASE = (
    'dag = workflow("Support")\nready = check("Ready")\nnote = tell("old")\nready.if_true(note)'
)


@pytest.mark.parametrize("newline", ["\n", "\r\n"])
def test_gate_restores_newline_lost_by_whole_line_overwrite(newline, monkeypatch):
    from openviking.session.memory.experience import compiler

    logged = []
    monkeypatch.setattr(compiler.tracer, "info", logged.append)
    expected = GLUE_BASE.replace("\n", newline).replace('tell("old")', 'tell("new")')
    glued = expected.replace(f'tell("new"){newline}', 'tell("new")')
    assert compiler.normalize_dag_source(glued) == expected
    assert logged == ["[dag_gate] restored lost line terminators: count=1"]
    logged.clear()
    assert compiler.normalize_dag_source(expected) == expected
    assert logged == []


def test_gate_does_not_split_inside_strings_or_fix_other_errors():
    from openviking.session.memory.experience.compiler import normalize_dag_source

    # `)name` inside a string is text, and an unrelated syntax error stays an error.
    text = GLUE_BASE.replace('tell("old")', 'tell("call f)x first")')
    assert normalize_dag_source(text) == text
    with pytest.raises(ValueError, match="line text: note = tell"):
        normalize_dag_source(GLUE_BASE.replace('tell("old")', 'tell("old"'))
