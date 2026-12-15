from openviking.session.memory.experience.feedback import sync_experience_history
from openviking.session.memory.experience.smt import compile_smt_dag

BEFORE = (
    '(set-info :applicability "fill values")\n'
    "(declare-const _ack Bool)\n"
    "(declare-const has_error Bool)\n"
    '(set-info :check-has_error "Does the lookup return an error?")\n'
    '(set-info :tell-fill "leave the cell blank")\n'
    "(assert (! (=> has_error _ack) :named fill))"
)
AFTER = (
    '(set-info :applicability "fill values")\n'
    "(declare-const _ack Bool)\n"
    '(set-info :tell-fill "write 0")\n'
    "(assert (! _ack :named fill))"
)


def _feedback(useful=0, not_useful=2):
    return {
        "schema_version": 2,
        "actions": {
            "fill": {
                "useful_count": useful,
                "not_useful_count": not_useful,
                "unscored_count": 0,
                "examples": (
                    {"not_useful": {"trajectory_uri": "t", "evidence": "blank\nwas wrong"}}
                    if not_useful
                    else {}
                ),
            }
        },
    }


def test_rewritten_failed_route_becomes_refuted_with_trace():
    content, state = sync_experience_history(_feedback(), BEFORE, AFTER)
    dag = compile_smt_dag(content)
    assert dag.refuted == {"fill_refuted": "leave the cell blank"}
    assert "(define-fun fill_refuted () Bool has_error)" in content
    assert ":check-has_error" in content
    assert set(state["actions"]) == {"fill_refuted"}
    assert state["actions"]["fill_refuted"]["not_useful_count"] == 2
    assert '(set-info :trace-fill_refuted "useful 0 / not_useful 2 / unscored 0 | not_useful: blank was wrong")' in content
    assert [a.slot_name for a in dag.assertions] == ["fill"]

    # Idempotent on re-application and on feedback-only writes.
    again, state2 = sync_experience_history(state, BEFORE, content)
    assert again == content and state2 == state
    same, _ = sync_experience_history(state, content, content)
    assert same == content


def test_rule_repeating_refuted_instruction_in_overlapping_region_is_rejected():
    content, _ = sync_experience_history(_feedback(), BEFORE, AFTER)
    retry = (
        "(declare-const has_name Bool)\n"
        '(set-info :check-has_name "Does the row have a school name?")\n'
        '(set-info :tell-retry "leave  the cell blank")\n'
    )
    narrowed = content + "\n" + retry + "(assert (! (=> (and has_error has_name) _ack) :named retry))"
    try:
        compile_smt_dag(narrowed)
        raise AssertionError("expected refuted-overlap rejection")
    except ValueError as exc:
        assert "refuted route 'fill_refuted'" in str(exc) and "has_error=True" in str(exc)
    disjoint = content + "\n" + retry + "(assert (! (=> (and (not has_error) has_name) _ack) :named retry))"
    assert [a.slot_name for a in compile_smt_dag(disjoint).assertions] == ["fill", "retry"]


def test_only_useful_rewrite_drops_and_unchanged_keeps_trace():
    content, state = sync_experience_history(_feedback(useful=3, not_useful=0), BEFORE, AFTER)
    assert state["actions"] == {} and ":refuted-" not in content and ":trace-" not in content
    content, state = sync_experience_history(_feedback(useful=1, not_useful=0), BEFORE, BEFORE)
    assert set(state["actions"]) == {"fill"}
    assert content.endswith('(set-info :trace-fill "useful 1 / not_useful 0 / unscored 0")')


def test_co_firing_pairs_skip_exclusive_and_independent_rules():
    from openviking.session.memory.experience.smt import co_firing_rule_pairs

    src = (
        '(set-info :applicability "x")\n(declare-const _ack Bool)\n'
        + "".join(f'(declare-const {v} Bool)\n(set-info :check-{v} "{v}?")\n' for v in "dsno")
        + "".join(
            f'(set-info :tell-{r} "{r}")\n(assert (! (=> {c} _ack) :named {r}))\n'
            for r, c in [
                ("a", "(and d s)"),
                ("b", "(and d n)"),
                ("c", "(and d (not s))"),
                ("e", "o"),
            ]
        )
    )
    assert co_firing_rule_pairs(compile_smt_dag(src)) == [("a", "b"), ("b", "c")]


def test_separating_condition_and_indistinguishable_runs():
    from openviking.session.memory.experience.experience_context import _separation_lines

    src = (
        '(set-info :applicability "x")\n'
        "(declare-datatypes ((Kleene 0)) (((KTrue) (KFalse) (KUnknown))))\n"
        "(declare-const _ack Bool)\n"
        + "".join(
            f'(declare-const {v} Kleene)\n(set-info :check-{v} "{v}?")\n' for v in ("dup", "status")
        )
        + '(set-info :tell-pick "pick")\n(assert (! (=> (= dup KTrue) _ack) :named pick))\n'
    )
    dag = compile_smt_dag(src)
    useful = [("p1", {"dup": True, "status": True}), ("p2", {"dup": True, "status": True})]
    harmful = [("n1", {"dup": True, "status": False}), ("n2", {"dup": True})]  # n2: status KUnknown
    samples = [(i, v, {"pick": 1}) for i, v in useful] + [(i, v, {"pick": -1}) for i, v in harmful]
    assert _separation_lines(dag, samples) == ["- pick (useful 2 / not_useful 2): (= status KTrue)"]
    samples.append(("n3", {"dup": True, "status": True}, {"pick": -1}))
    assert _separation_lines(dag, samples) == [
        "- pick (useful 2 / not_useful 3): none; useful run p1 and not_useful run n3 recorded "
        "identical values (2 such pair(s)), so a new variable is needed"
    ]
