from __future__ import annotations

from types import SimpleNamespace

import pytest

from openviking.session.memory.dataclass import MemoryFile, ResolvedOperation, ResolvedOperations
from openviking.session.memory.experience.compiler import compile_dag, normalize_dag_source
from openviking.session.memory.experience.dag import Dag, DagInstance, evaluate_state_probe
from openviking.session.memory.experience.smt import (
    grounding_hash,
    relevant_unassigned_variables,
    smt_rules_equivalent,
    solve_delivery_witness,
)
from openviking.session.memory.extract_loop import ExtractLoop
from openviking.session.memory.utils.memory_file_utils import MemoryFileUtils

SOURCE = r"""(set-logic ALL)
(set-info :applicability "Check an order")
(declare-datatypes ((Kleene 0)) (((KTrue) (KFalse) (KUnknown))))
(declare-const _ack Bool)
(declare-const order_id Kleene)
(set-info :ask-order_id "Do you confirm the identified order?")
(declare-const order Kleene)
(set-info :call-order "{\"tool_name\": \"query_order\", \"param_suggest\": \"Use order_id from context\", \"result_question\": \"Was the order found?\"}")
(assert (! (not (= order_id KUnknown)) :named ask_order_id))
(assert (! (=> (= order_id KTrue) (not (= order KUnknown))) :named fetch_order))"""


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


def test_source_builds_internal_ids_and_predecessor_dependencies():
    built = dag()

    assert built.format == "smt2"
    assert list(built.nodes) == [1, 2]
    assert built.nodes[1].slot_name == "order_id"
    assert built.nodes[2].slot_name == "order"
    assert built.nodes[2].predecessors == [1]


def test_fanout_and_conjunctive_staging_with_waiting_context():
    spec = r"""(set-logic ALL)
(set-info :applicability "verify cancellation")
(declare-datatypes ((Kleene 0)) (((KTrue) (KFalse) (KUnknown))))
(declare-const _ack Bool)
(declare-const reservation Kleene)
(set-info :call-reservation "{\"tool_name\": \"get_reservation_details\", \"result_question\": \"Was the reservation found?\"}")
(declare-const payment Kleene)
(set-info :call-payment "{\"tool_name\": \"get_payment_details\", \"result_question\": \"Was the payment found?\"}")
(declare-const insurance Kleene)
(set-info :call-insurance "{\"tool_name\": \"get_insurance_details\", \"result_question\": \"Does the reservation have insurance?\"}")
(declare-const verified Kleene)
(set-info :check-verified "Payment and insurance details are both available")
(declare-const cancel Kleene)
(set-info :call-cancel "{\"tool_name\": \"cancel_reservation\", \"result_question\": \"Was the reservation cancelled?\"}")
(assert (! (not (= reservation KUnknown)) :named step_res))
(assert (! (=> (= reservation KTrue) (not (= payment KUnknown))) :named step_pay))
(assert (! (=> (= reservation KTrue) (not (= insurance KUnknown))) :named step_ins))
(assert (! (=> (and (= payment KTrue) (= insurance KTrue) (= verified KTrue))
               (not (= cancel KUnknown)))
           :named step_cancel))"""
    built = dag(spec)
    assert built.successors(1) == [2, 3]
    assert built.nodes[5].predecessors == [2, 3, 4]

    run = instance(spec)
    actions, _ = run.advance()
    assert [a.slot_name for a in actions] == ["reservation"]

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


def test_false_kleene_selects_false_branch():
    run = instance(r"""(set-logic ALL)
(set-info :applicability "Confirm cancellation")
(declare-datatypes ((Kleene 0)) (((KTrue) (KFalse) (KUnknown))))
(declare-const _ack Bool)
(declare-const confirm Kleene)
(set-info :ask-confirm "Confirm cancellation?")
(declare-const cancel Kleene)
(set-info :call-cancel "{\"tool_name\": \"cancel_reservation\", \"result_question\": \"Was the reservation cancelled?\"}")
(assert (! (not (= confirm KUnknown)) :named ask_confirm))
(assert (! (=> (= confirm KTrue) (not (= cancel KUnknown))) :named run_cancel))
(set-info :tell-stop "Do not cancel")
(assert (! (=> (= confirm KFalse) _ack) :named stop))""")
    assert [a.slot_name for a in run.advance()[0]] == ["confirm"]

    run.merge_slot_values({"confirm": False})
    actions, _ = run.advance()
    assert [action.slot_name for action in actions] == ["stop"]


@pytest.mark.parametrize(
    "bad_source",
    [
        # Legacy Python workflow DSL is completely rejected
        'dag = workflow("Check an order")\norder = tell("Finish")',
        "import os",
        # Empty / missing :applicability / missing :named assertion
        "",
        '(set-logic ALL)\n(set-info :tell-r "x")\n(assert (! false :named r))',
        '(set-logic ALL)\n(set-info :applicability "x")\n(declare-const x Bool)\n(set-info :check-x "x")',
        # Forbidden commands and quantifiers
        SOURCE + "\n(check-sat)",
        SOURCE + "\n(get-model)",
        SOURCE + "\n(push 1)",
        SOURCE + "\n(echo \"leak\")",
        SOURCE + "\n(exit)",
        '(set-logic ALL)\n(set-info :applicability "x")\n(declare-const _ack Bool)\n(set-info :tell-r "x")\n(assert (! (forall ((n Int)) (>= (* n n) 0)) :named r))',
        # Missing 1:1 variable grounding
        '(set-logic ALL)\n(set-info :applicability "x")\n(declare-const _ack Bool)\n(declare-const x Bool)\n(set-info :tell-r "x")\n(assert (! (=> x _ack) :named r))',
        # Control-plane tools forbidden in :call- and :call_action-
        *[
            f'(set-logic ALL)\n(set-info :applicability "x")\n(declare-datatypes ((Kleene 0)) (((KTrue) (KFalse) (KUnknown))))\n(declare-const v Kleene)\n(set-info :call-v "{{\\"tool_name\\": \\"{tool}\\", \\"result_question\\": \\"ok?\\"}}")\n(assert (! (not (= v KUnknown)) :named r))'
            for tool in (
                "ask_for_advice",
                "search_advice",
                "search_exp",
                "search_experience",
                "read_experience",
            )
        ],
        # Excess nesting depth (> 64)
        '(set-logic ALL)\n(set-info :applicability "x")\n(declare-const _ack Bool)\n(declare-const x Bool)\n(set-info :check-x "x")\n(set-info :tell-r "x")\n(assert (! '
        + "(not " * 70
        + "x"
        + ")" * 70
        + " :named r))",
    ],
)
def test_rejects_invalid_or_legacy_or_forbidden_smt_source(bad_source):
    with pytest.raises(ValueError):
        compile_dag(bad_source)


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
    run = instance("""(set-logic ALL)
(set-info :applicability "Locate reservation")
(declare-const _ack Bool)
(set-info :tell-identify_target "Identify the matching reservation")
(assert (! _ack :named identify_target))""")
    run.advance()
    run.merge_slot_values({"identify_target": False})
    actions, _ = run.advance()
    assert [action.slot_name for action in actions] == ["identify_target"]

    run.merge_slot_values({"identify_target": True})
    actions, _ = run.advance()
    assert actions == []
    assert run.slot_values["identify_target"] is True
    assert run.state == "completed"


def test_enum_accepts_declared_values_and_routes_unmapped_values_to_default():
    run = instance(r"""(set-logic ALL)
(set-info :applicability "Route request")
(declare-const _ack Bool)
(declare-datatypes ((Intent 0)) (((cancel) (modify) (other) (IntentUnknown))))
(set-info :choices-Intent "{\"cancel\": \"Cancellation requested\", \"modify\": \"Modification requested\", \"other\": \"Another explicitly identified operation\"}")
(declare-const intent Intent)
(set-info :check-intent "Which operation is requested?")
(set-info :tell-cancel_note "Cancel")
(assert (! (=> (= intent cancel) _ack) :named cancel_note))
(set-info :tell-fallback "Escalate")
(assert (! (=> (and (not (= intent IntentUnknown)) (not (= intent cancel))) _ack) :named fallback))""")
    assert run.advance() == ([], [1])

    with pytest.raises(ValueError, match="Invalid value for slot intent"):
        run.merge_slot_values({"intent": "invented"})

    run.merge_slot_values({"intent": "other"})
    actions, _ = run.advance()
    assert [action.slot_name for action in actions] == ["fallback"]


def test_source_round_trip_preserves_smt_string_links():
    raw = r"""(set-logic ALL)
(set-info :applicability "[order](https://example.com?q=""x"")")
(declare-const _ack Bool)
(set-info :tell-order "Finish")
(assert (! _ack :named order))"""
    normalized = normalize_dag_source(raw)
    file = MemoryFile(
        uri="viking://user/u/memories/experiences/order.md",
        content=normalized,
        memory_type="experiences",
        links=[
            {
                "from_uri": "viking://user/u/memories/experiences/order.md",
                "to_uri": "viking://user/u/memories/records/a.md",
                "link_type": "related_to",
            }
        ],
    )

    restored = MemoryFileUtils.read(MemoryFileUtils.write(file), uri=file.uri)

    assert restored.plain_content() == normalized
    assert dag(restored.plain_content()).applicability == '[order](https://example.com?q="x")'
    assert [(item["to_uri"], item["link_type"]) for item in restored.links] == [
        ("viking://user/u/memories/records/a.md", "related_to")
    ]


@pytest.mark.asyncio
async def test_invalid_experience_does_not_block_valid_experience_operation():
    loop = object.__new__(ExtractLoop)
    valid = operation(SOURCE, name="valid")
    invalid = operation(
        '(set-logic ALL)\n(set-info :applicability "x")\n(assert (! (= missing 1) :named bad))',
        page_id=2,
        name="invalid",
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
    run = instance("""(set-logic ALL)
(set-info :applicability "independent reminders")
(declare-datatypes ((Kleene 0)) (((KTrue) (KFalse) (KUnknown))))
(declare-const _ack Bool)
(declare-const later Kleene)
(set-info :check-later "later request")
(declare-const early Kleene)
(set-info :check-early "opening request")
(set-info :tell-later_note "later reminder")
(assert (! (=> (= later KTrue) _ack) :named later_note))
(set-info :tell-early_note "opening reminder")
(assert (! (=> (= early KTrue) _ack) :named early_note))""")
    run.merge_slot_values({"early": True, "early_note": True})
    run.advance()
    assert run.executed_nodes == [2, 4]
    run = DagInstance.model_validate_json(run.model_dump_json())
    run.merge_slot_values({"later": True, "later_note": True})
    run.advance()
    assert run.executed_nodes == [2, 4, 1, 3]
    assert run.state == "completed"


def test_linear_integer_arithmetic_let_ite_and_domain_invariants():
    smt = """(set-logic ALL)
(set-info :applicability "Baggage fee & weight policy")
(declare-datatypes ((Kleene 0)) (((KTrue) (KFalse) (KUnknown))))
(declare-const _ack Bool)
(declare-const bags Int)
(set-info :check-bags "Number of checked bags requested")
(declare-const free_allowance Int)
(set-info :check-free_allowance "Free checked bag allowance for passenger tier")
(declare-const overweight_kg Int)
(set-info :check-overweight_kg "Heaviest bag weight in kg")
(declare-const is_vip Kleene)
(set-info :check-is_vip "Is passenger VIP status?")

(assert (>= bags 0))
(assert (>= free_allowance 0))
(assert (>= overweight_kg 0))

(define-fun extra_bags ((b Int) (allow Int)) Int
  (ite (> b allow) (- b allow) 0))

(set-info :tell-charge_fee "Collect excess or overweight baggage fee before issuing boarding pass.")
(assert (! (=> (let ((fee (+ (* 50 (extra_bags bags free_allowance))
                             (ite (> overweight_kg 23) 75 0))))
                 (and (= is_vip KFalse) (>= fee 100)))
               _ack)
           :named charge_fee))"""
    run = instance(smt)
    run.merge_slot_values(
        {"bags": 2, "free_allowance": 1, "overweight_kg": 20, "is_vip": False}
    )
    # fee = 50 * 1 + 0 = 50 < 100 -> no trigger
    assert run.advance()[0] == []

    run.merge_slot_values({"overweight_kg": 25})
    # fee = 50 * 1 + 75 = 125 >= 100 and is_vip=False -> triggers!
    actions, _ = run.advance()
    assert [a.slot_name for a in actions] == ["charge_fee"]
    conds = run.trigger_conditions(actions[0].node_id)
    assert len(conds) == 4
    assert ("Is passenger VIP status?", "is_false", []) in [
        (c.description, c.operator, c.values) for c in conds
    ]


def test_dead_branch_and_inconsistent_domain_are_statically_rejected():
    dead_arith = """(set-logic ALL)
(set-info :applicability "Dead arithmetic rule")
(declare-const _ack Bool)
(declare-const x Int)
(set-info :check-x "Count x")
(assert (>= x 10))
(set-info :tell-impossible "Cannot trigger when x >= 10")
(assert (! (=> (< (+ x 5) 12) _ack) :named impossible))"""
    with pytest.raises(
        ValueError, match="Unreachable/dead SMT rule 'impossible': condition can never trigger"
    ):
        compile_dag(dead_arith)

    inconsistent_domain = """(set-logic ALL)
(set-info :applicability "Contradictory domain")
(declare-const _ack Bool)
(declare-const x Int)
(set-info :check-x "Count x")
(assert (> x 5))
(assert (< x 3))
(set-info :tell-r "Unreachable")
(assert (! (=> (= x 4) _ack) :named r))"""
    with pytest.raises(ValueError, match="Inconsistent unnamed domain assertions"):
        compile_dag(inconsistent_domain)


def test_concurrent_multi_violation_unsat_core_and_complementary_free_vars():
    smt = r"""(set-logic ALL)
(set-info :applicability "Concurrent violations vs unassigned free Int")
(declare-datatypes ((Kleene 0)) (((KTrue) (KFalse) (KUnknown))))
(declare-const _ack Bool)
(declare-const cancel Kleene)
(set-info :check-cancel "User wants cancellation")
(declare-const refund Kleene)
(set-info :check-refund "User asks about refund timing")
(declare-const unmeasured Int)
(set-info :check-unmeasured "Hours before departure")

(set-info :tell-note_cancel "Verify cancellation eligibility.")
(assert (! (=> (= cancel KTrue) _ack) :named note_cancel))

(set-info :tell-note_refund "State original payment refund timeline.")
(assert (! (=> (= refund KTrue) _ack) :named note_refund))

; Complementary branches on unassigned Int must NOT co-trigger before unmeasured is known.
(set-info :tell-late_window "Within 24h window")
(assert (! (=> (< unmeasured 24) _ack) :named late_window))

(set-info :tell-early_window "At least 24h before departure")
(assert (! (=> (>= unmeasured 24) _ack) :named early_window))"""
    run = instance(smt)
    # Initially unmeasured is unassigned; neither late_window nor early_window is individually entailed.
    actions, waiting = run.advance()
    assert actions == []
    assert waiting == [1, 2, 3]

    run.merge_slot_values({"cancel": True, "refund": True})
    actions, waiting = run.advance()
    assert [a.slot_name for a in actions] == ["note_cancel", "note_refund"]
    assert waiting == [3]
    assert [c.description for c in run.trigger_conditions(actions[0].node_id)] == [
        "User wants cancellation"
    ]
    assert [c.description for c in run.trigger_conditions(actions[1].node_id)] == [
        "User asks about refund timing"
    ]

    run.merge_slot_values({"unmeasured": 12})
    actions, waiting = run.advance()
    assert [a.slot_name for a in actions] == ["note_cancel", "note_refund", "late_window"]
    assert waiting == []


def test_solve_delivery_witness_and_relevant_unassigned_variables():
    smt = r"""(set-logic ALL)
(set-info :applicability "Cancellation witness test")
(declare-datatypes ((Kleene 0)) (((KTrue) (KFalse) (KUnknown))))
(declare-const _ack Bool)
(declare-datatypes ((Cabin 0)) (((Basic) (Flex) (CabinUnknown))))
(set-info :choices-Cabin "{\"Basic\": \"Basic fare\", \"Flex\": \"Flexible fare\"}")
(declare-const wants_cancel Kleene)
(set-info :check-wants_cancel "User wants to cancel")
(declare-const cabin Cabin)
(set-info :call-cabin "{\"tool_name\": \"get_booking\", \"result_question\": \"Which cabin?\"}")
(declare-const confirmed Kleene)
(set-info :ask-confirmed "Confirmed?")
(declare-const unrelated_flag Bool)
(set-info :probe-unrelated_flag "tool_called:other_tool")

(assert (! (=> (= wants_cancel KTrue) (not (= cabin CabinUnknown))) :named get_cabin))
(assert (! (=> (and (= wants_cancel KTrue) (= cabin Flex)) (not (= confirmed KUnknown))) :named ask_conf))
(set-info :tell-deny_basic "Basic fares cannot be cancelled.")
(assert (! (=> (and (= wants_cancel KTrue) (= cabin Basic)) _ack) :named deny_basic))
(set-info :tell-other_rule "Unrelated tool note")
(assert (! (=> unrelated_flag _ack) :named other_rule))"""
    built = dag(smt)

    # Witness for Mode A :tell- rule preserves compatible recorded values, overrides conflicting
    # recorded values if needed, and prunes unrecorded Bool variables (`unrelated_flag`).
    witness = solve_delivery_witness(
        built, "deny_basic", {"wants_cancel": True, "cabin": "Flex"}
    )
    assert witness == {"wants_cancel": True, "cabin": "Basic"}

    # Witness for Mode B :ask- action leaves `confirmed` unassigned so `confirmed` triggers!
    ask_witness = solve_delivery_witness(built, "confirmed", {"wants_cancel": True})
    assert ask_witness == {"wants_cancel": True, "cabin": "Flex"}
    sim = DagInstance(experience_uri="experience:sim", dag=built, slot_values=ask_witness)
    assert [a.slot_name for a in sim.advance()[0]] == ["confirmed"]

    assert solve_delivery_witness(built, "nonexistent_slot", {}) is None

    # relevant_unassigned_variables drops variables whose assertions are already satisfied/impossible
    assert "confirmed" not in relevant_unassigned_variables(
        built, {"wants_cancel": True, "cabin": "Basic"}
    )
    assert "confirmed" in relevant_unassigned_variables(
        built, {"wants_cancel": True, "cabin": "Flex"}
    )


def test_smt_rules_equivalent_and_grounding_hash():
    smt_a = r"""(set-logic ALL)
(set-info :applicability "De Morgan & variable rename equivalence")
(declare-datatypes ((Kleene 0)) (((KTrue) (KFalse) (KUnknown))))
(declare-const _ack Bool)
(declare-datatypes ((Tier 0)) (((Gold) (Silver) (TierUnknown))))
(set-info :choices-Tier "{\"Gold\": \"Gold member\", \"Silver\": \"Silver member\"}")
(declare-const flag_a Kleene)
(set-info :check-flag_a "Condition alpha")
(declare-const flag_b Kleene)
(set-info :check-flag_b "Condition beta")
(declare-const tier Tier)
(set-info :check-tier "Membership tier")
(declare-const amount Int)
(set-info :check-amount "Order amount")
(set-info :tell-warn "Apply high-value non-exempt check")
(assert (! (=> (and (not (or (= flag_a KTrue) (= flag_b KTrue)))
                    (= tier Gold)
                    (>= amount 100))
               _ack)
           :named warn))"""

    # Alpha-renamed variables + renamed enum sort/unknown ctor + define-fun + (> amount 99) + De Morgan
    smt_b = r"""(set-logic ALL)
(set-info :applicability "Updated wording only")
(declare-datatypes ((Kleene 0)) (((KTrue) (KFalse) (KUnknown))))
(declare-const _ack Bool)
(declare-datatypes ((MemberLevel 0)) (((Gold) (Silver) (UnknownLevel))))
(set-info :choices-MemberLevel "{\"Gold\": \"Gold member\", \"Silver\": \"Silver member\"}")
(declare-const alpha Kleene)
(set-info :check-alpha "Condition alpha")
(declare-const beta Kleene)
(set-info :check-beta "Condition beta")
(declare-const lvl MemberLevel)
(set-info :check-lvl "Membership tier")
(declare-const total Int)
(set-info :check-total "Order amount")
(define-fun neither_flag ((x Kleene) (y Kleene)) Bool
  (and (not (= x KTrue)) (not (= y KTrue))))
(set-info :tell-warn "Apply high-value non-exempt check")
(assert (! (=> (and (neither_flag alpha beta) (= lvl Gold) (> total 99)) _ack)
           :named warn))"""

    dag_a = dag(smt_a)
    dag_b = dag(smt_b)
    assert grounding_hash(dag_a.variables[0]) == grounding_hash(dag_b.variables[0])
    assert smt_rules_equivalent(dag_a, dag_b) is True

    # Changing threshold (> total 100 instead of > total 99) makes rules non-equivalent!
    dag_diff_logic = dag(smt_b.replace("(> total 99)", "(> total 100)"))
    assert smt_rules_equivalent(dag_a, dag_diff_logic) is False

    # Changing reminder wording makes action_slots differ -> non-equivalent!
    dag_diff_text = dag(
        smt_b.replace("Apply high-value non-exempt check", "Different instruction")
    )
    assert smt_rules_equivalent(dag_a, dag_diff_text) is False


def test_evaluate_state_probe_deterministic_semantics():
    user_turn = [{"role": "user", "content": "Please cancel my flight."}]
    assert evaluate_state_probe("checkpoint:user_message", user_turn) is True
    assert evaluate_state_probe("checkpoint:before_action", user_turn) is False
    assert evaluate_state_probe("checkpoint:before_reply", user_turn) is False
    assert evaluate_state_probe("pending_tool:*", user_turn) is False

    assistant_tool_turn = [
        *user_turn,
        {
            "role": "assistant",
            "content": "",
            "tool_calls": [
                {"id": "call_1", "function": {"name": "get_reservation_details", "arguments": "{}"}}
            ],
        },
    ]
    assert evaluate_state_probe("pending_tool:get_reservation_details", assistant_tool_turn) is True
    assert evaluate_state_probe("pending_tool:cancel_reservation", assistant_tool_turn) is False
    assert evaluate_state_probe("pending_tool:*", assistant_tool_turn) is True
    assert evaluate_state_probe("checkpoint:before_action", assistant_tool_turn) is True
    assert evaluate_state_probe("tool_called:get_reservation_details", assistant_tool_turn) is False

    after_tool_result_reply_draft = {
        "history": [
            *assistant_tool_turn,
            {"role": "tool", "tool_call_id": "call_1", "content": '{"cabin": "Economy"}'},
        ],
        "current": {"role": "assistant", "content": "Your booking is in Economy. Confirm cancel?"},
    }
    assert (
        evaluate_state_probe("tool_called:get_reservation_details", after_tool_result_reply_draft)
        is True
    )
    assert evaluate_state_probe("checkpoint:before_reply", after_tool_result_reply_draft) is True
    assert evaluate_state_probe("pending_tool:*", after_tool_result_reply_draft) is False

    with pytest.raises(ValueError):
        evaluate_state_probe("unknown_prefix:foo", user_turn)
    with pytest.raises(ValueError):
        evaluate_state_probe("checkpoint:unknown_stage", user_turn)


def test_identifier_gate_scans_smt_natural_language_fields():
    from openviking.session.train.domain import Case, Rollout, RolloutAnalysis, Rubric, Trajectory
    from openviking.session.train.gates.identifiers import _session_identifier_leaks

    analysis = RolloutAnalysis(
        evaluation=None,
        rollout=Rollout(
            case=Case("c1", "sig", {"reservation_id": "EHGLP3"}, Rubric("r", "", [])),
            messages=[],
            policy_snapshot_id="s1",
        ),
        trajectories=[
            Trajectory(
                name="t1",
                uri="viking://user/u/memories/trajectories/t1.md",
                outcome="failure",
                content="Looked up reservation EHGLP3 and flight HAT045.",
                metadata={},
            )
        ],
    )
    leaking_smt = """(set-logic ALL)
(set-info :applicability "When handling reservation")
(declare-datatypes ((Kleene 0)) (((KTrue) (KFalse) (KUnknown))))
(declare-const _ack Bool)
(declare-const c Kleene)
(set-info :check-c "Does the user mention flight HAT045?")
(set-info :tell-r "Verify reservation EHGLP3 before cancelling.")
(assert (! (=> (= c KTrue) _ack) :named r))"""
    assert _session_identifier_leaks(leaking_smt, analysis) == ["EHGLP3", "HAT045"]


@pytest.mark.parametrize(
    "rejected_source",
    [
        # Forbidden commands paired with C-escaped quotes must fail locally before Z3
        SOURCE + "\n(check-sat)",
        SOURCE + "\n(get-model)",
        SOURCE + "\n(push 1)",
        # Unapproved set-option entries or non-symbol option values (with and without \" quotes)
        SOURCE + "\n(set-option :timeout 5000)",
        SOURCE + "\n(set-option :print-success true)",
        SOURCE + '\n(set-option :produce-models "true")',
        '(set-logic ALL)\n(set-option :custom-flag true)\n(set-info :applicability "x")\n(declare-const _ack Bool)\n(set-info :tell-r "x")\n(assert (! _ack :named r))',
        # Invalid set-logic identifier
        '(set-logic 123)\n(set-info :applicability "x \\"y\\"")\n(declare-const _ack Bool)\n(set-info :tell-r "x")\n(assert (! _ack :named r))',
        # Excess nesting depth (> 64) with C-escaped quotes
        '(set-logic ALL)\n(set-info :applicability "x \\"y\\"")\n(declare-const _ack Bool)\n(declare-const x Bool)\n(set-info :check-x "x")\n(set-info :tell-r "x")\n(assert (! '
        + "(not " * 70
        + "x"
        + ")" * 70
        + " :named r))",
        # Excess token limit (> 20,000) with C-escaped quotes
        '(set-logic ALL)\n(set-info :applicability "x \\"y\\"")\n'
        + "(assert true)\n" * 7000,
        # Excess byte size (> 256 KiB) with C-escaped quotes
        '(set-logic ALL)\n(set-info :applicability "' + ('\\"a\\"' * 70_000) + '")',
        # Quantifier and legacy workflow syntax
        '(set-logic ALL)\n(set-info :applicability "x \\"y\\"")\n(declare-const _ack Bool)\n(set-info :tell-r "x")\n(assert (! (forall ((n Int)) (>= n 0)) :named r))',
        'dag = workflow("Check \\"order\\"")\norder = tell("Finish")',
    ],
)
def test_rejected_inputs_never_reach_z3_from_string(monkeypatch, rejected_source):
    import z3

    calls: list[str] = []

    def fail_if_called(self, s):
        calls.append(s)
        raise AssertionError("z3 from_string should not be called before local validation")

    monkeypatch.setattr(z3.Solver, "from_string", fail_if_called)
    monkeypatch.setattr(z3.Optimize, "from_string", fail_if_called)

    with pytest.raises(ValueError):
        compile_dag(rejected_source)
    with pytest.raises(ValueError):
        normalize_dag_source(rejected_source)
    assert calls == []


def test_allowed_set_option_and_literal_backslash_compile_cleanly():
    smt = r"""(set-logic ALL)
(set-option :produce-models true)
(set-option :produce-unsat-cores false)
(set-info :applicability "Applies to Windows path C:\")
(declare-const _ack Bool)
(set-info :tell-done "Proceed carefully")
(assert (! _ack :named done))"""
    compiled = dag(smt)
    assert compiled.applicability == "Applies to Windows path C:\\"
    run = instance(smt)
    actions, _ = run.advance()
    assert [a.slot_name for a in actions] == ["done"]

