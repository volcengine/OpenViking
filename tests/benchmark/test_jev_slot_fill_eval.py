from __future__ import annotations

import copy
import hashlib
import json
import shutil
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from openviking.session.memory.experience.compiler import compile_dag
from openviking.session.memory.experience.dag import Dag
from openviking_cli.utils.config.agent_evolution_config import DagDeciderConfig
from tests import eval_jev_slot_fill as runner


def sample():
    dag = Dag.model_validate_json(
        compile_dag("""(set-info :applicability "Test cancellation")
(declare-datatypes ((Kleene 0)) (((KTrue) (KFalse) (KUnknown))))
(declare-datatypes ((Tier 0)) (((basic) (premium) (TierUnknown))))
(set-info :choices-Tier "{\\"basic\\": \\"Basic tier\\", \\"premium\\": \\"Premium tier\\"}")
(declare-const ready Kleene)
(set-info :check-ready "User requests cancellation")
(declare-const kind Tier)
(set-info :check-kind "Which tier?")
(declare-const _ack Bool)
(set-info :tell-note "Review cancellation policy")
(assert (! (=> (= ready KTrue) _ack) :named note))
(set-info :tell-tier_note "Review premium policy")
(assert (! (=> (= kind premium) _ack) :named tier_note))""")
    )
    return {
        "id": "one",
        "input": {
            "experience_uri": "viking://user/default/memories/experiences/test.md",
            "dag": dag.model_dump(mode="json"),
            "state": [{"role": "user", "content": "Cancel my booking"}],
        },
        "labels": [{"slot_name": "ready", "expected": True}],
        "observed_slot_values": {"ready": False},
    }


def dataset(tmp_path, case=None):
    case = copy.deepcopy(case or sample())
    root = tmp_path / "data"
    (root / "inputs").mkdir(parents=True)
    (root / "snapshots").mkdir()
    data = case.pop("input")
    snapshot = {"dag": data["dag"], "experience_uri": data["experience_uri"]}
    (root / "inputs/one.json").write_text(json.dumps(data))
    (root / "snapshots/one.json").write_text(json.dumps(snapshot))
    case.update(
        input_file="inputs/one.json",
        input_sha256=runner.fingerprint(data),
        source={
            "snapshot_file": "snapshots/one.json",
            "snapshot_sha256": runner.fingerprint(snapshot),
            "observed_values_sha256": runner.fingerprint(case["observed_slot_values"]),
        },
    )
    path = root / "cases.jsonl"
    path.write_text(json.dumps(case) + "\n")
    return path


def test_real_dataset_is_complete_and_provenance_checked():
    cases = runner.load_dataset(runner.DEFAULT_DATASET)
    assert len(cases) == 30
    assert sum(len(c["labels"]) for c in cases) == 78
    assert len({c["source"]["run"] for c in cases}) == 3
    assert all(c["source"]["epoch"] > 0 for c in cases)  # no cached epoch-zero rollouts
    assert {label["expected"] for c in cases for label in c["labels"]} == {True, False}
    assert all(c["source"]["node_map_and_emitted_actions_match_snapshot"] for c in cases)
    assert len({c["input_sha256"] for c in cases}) == len(cases)
    assert len({(c["source"]["runtime_id"], c["source"]["event_index"]) for c in cases}) == len(
        cases
    )


def test_original_cases_are_unchanged_after_expansion():
    # Pin the original questions, GT and input/snapshot hashes; expansion is append-only.
    first_batch = b"".join(runner.DEFAULT_DATASET.read_bytes().splitlines(keepends=True)[:15])
    assert hashlib.sha256(first_batch).hexdigest() == (
        "5b70629b2385769c109c65998096db60c2cb0ccc870b0040fc29c020675cf904"
    )


def test_same_slot_name_uses_its_historical_definition():
    cases = {c["id"]: c for c in runner.load_dataset(runner.DEFAULT_DATASET)}
    for case_id, expected, definition in (
        ("slot_fill_024", False, "not just to cancel it"),
        ("slot_fill_025", True, "user-requested cancellation eligibility"),
    ):
        case = cases[case_id]
        node = next(
            n
            for n in case["input"]["dag"]["nodes"].values()
            if n["slot_name"] == "upgrading_for_travel"
        )
        assert definition in node["slot_provider"]["check_info"]
        assert (
            next(
                label["expected"]
                for label in case["labels"]
                if label["slot_name"] == "upgrading_for_travel"
            )
            is expected
        )


def test_input_and_snapshot_integrity(tmp_path):
    path = dataset(tmp_path)
    assert runner.load_dataset(path)[0]["input"]["state"]
    source = path.parent / "inputs/one.json"
    data = json.loads(source.read_text())
    data["state"][0]["content"] = "changed"
    source.write_text(json.dumps(data))
    with pytest.raises(ValueError, match="fingerprint"):
        runner.load_dataset(path)


@pytest.mark.parametrize(
    "slot,expected", [("ready", 1), ("kind", "invented"), ("note", True), ("missing", None)]
)
def test_invalid_labels_rejected(tmp_path, slot, expected):
    case = sample()
    case["labels"] = [{"slot_name": slot, "expected": expected}]
    with pytest.raises(ValueError):
        runner.load_dataset(dataset(tmp_path, case))


def test_duplicate_and_escaped_inputs_rejected(tmp_path):
    path = dataset(tmp_path)
    line = path.read_text()
    path.write_text(line + line)
    with pytest.raises(ValueError, match="duplicate"):
        runner.load_dataset(path)
    case = json.loads(line)
    case["input_file"] = "../outside.json"
    path.write_text(json.dumps(case))
    with pytest.raises(ValueError, match="outside"):
        runner.load_dataset(path)


@pytest.mark.asyncio
async def test_current_production_questions_no_gt_or_history_leakage_and_no_selection_gating():
    case = sample()
    fake = SimpleNamespace(
        evaluate=AsyncMock(
            return_value={
                "slot_0": {"type": "noul", "noul": 0.9},
                "experience_0_relevance": {"type": "score", "score": 0},
            }
        )
    )
    first = await runner.evaluate_case(case, fake, DagDeciderConfig())
    assert first["checks"][0]["correct"]
    assert first["slot_values"] == {"ready": True}
    request = fake.evaluate.await_args.kwargs
    assert (
        request["state"]["context"] + request["state"]["history"] + [request["state"]["current"]]
        == case["input"]["state"]
    )
    assert "experience_0_relevance" in request["questions"]
    assert "Review cancellation policy" not in str(request["questions"]["slot_0"])
    other = copy.deepcopy(case)
    other["labels"][0]["expected"] = False
    other["observed_slot_values"] = {"ready": True, "kind": "premium"}
    other["annotation_note"] = "GT_LEAK_SENTINEL"
    second = await runner.evaluate_case(other, fake, DagDeciderConfig())
    assert first["request"] == second["request"]
    assert "GT_LEAK_SENTINEL" not in json.dumps(second["request"])


@pytest.mark.asyncio
@pytest.mark.parametrize("raw,expected", [(0.1, False), (0.5, None), (0.9, True)])
async def test_boolean_thresholds_and_unknown(raw, expected):
    case = sample()
    case["labels"][0]["expected"] = expected
    fake = SimpleNamespace(
        evaluate=AsyncMock(return_value={"slot_0": {"type": "noul", "noul": raw}})
    )
    result = await runner.evaluate_case(case, fake, DagDeciderConfig())
    assert result["checks"][0]["correct"]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "answer",
    [
        None,
        {"type": "noul", "noul": True},
        {"type": "noul", "noul": "0.2"},
        {"type": "noul", "noul": 2},
        {"type": "choice", "choice": "basic", "confidence": 1},
    ],
)
async def test_malformed_answer_is_not_correct_unknown(answer):
    case = sample()
    case["labels"][0]["expected"] = None
    fake = SimpleNamespace(evaluate=AsyncMock(return_value={"slot_0": answer}))
    result = await runner.evaluate_case(case, fake, DagDeciderConfig())
    assert not result["checks"][0]["correct"]
    assert result["checks"][0]["error"]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "choice,confidence,expected,valid",
    [
        ("premium", 0.9, "premium", True),
        ("basic", 0.2, None, True),
        ("__unknown__", 1, None, True),
        ("invented", 0.9, None, False),
    ],
)
async def test_enum_contract(choice, confidence, expected, valid):
    case = sample()
    case["labels"] = [{"slot_name": "kind", "expected": expected}]
    fake = SimpleNamespace(
        evaluate=AsyncMock(
            return_value={"slot_1": {"type": "choice", "choice": choice, "confidence": confidence}}
        )
    )
    result = await runner.evaluate_case(case, fake, DagDeciderConfig())
    assert bool(result["checks"][0]["correct"]) is valid


@pytest.mark.asyncio
async def test_transport_errors_cannot_pass_unknown():
    case = sample()
    case["labels"][0]["expected"] = None
    fake = SimpleNamespace(evaluate=AsyncMock(side_effect=RuntimeError("service unavailable")))
    result = await runner.evaluate_case(case, fake, DagDeciderConfig())
    assert result["error"] and not result["checks"][0]["correct"]
    assert not runner.check_labels(case, {"ready": False})[0]["correct"]


@pytest.mark.asyncio
async def test_dry_run_and_historical_do_not_call_models(tmp_path, monkeypatch):
    path = dataset(tmp_path)
    monkeypatch.setattr(runner, "JevClient", lambda *a, **k: pytest.fail("No live model allowed"))
    assert await runner.main_async(["--dataset", str(path), "--dry-run"]) == 0
    output = tmp_path / "result.json"
    assert (
        await runner.main_async(["--dataset", str(path), "--historical", "--output", str(output)])
        == 0
    )
    report = json.loads(output.read_text())
    assert report["mode"] == "historical_observed_values"
    assert report["slot_accuracy"] == 0
    assert report["macro_slot_accuracy"] == 0
    with pytest.raises(SystemExit):
        await runner.main_async(["--dataset", str(path), "--historical", "--trials", "5"])
    with pytest.raises(SystemExit):
        await runner.main_async(["--dataset", str(path), "--output", str(path)])


def test_unknown_and_declared_enum_gt_are_supported(tmp_path):
    case = sample()
    case["labels"] = [
        {"slot_name": "ready", "expected": None},
        {"slot_name": "kind", "expected": "premium"},
    ]
    assert runner.load_dataset(dataset(tmp_path, case))[0]["labels"] == case["labels"]


def test_snapshot_must_match_input_dag(tmp_path):
    path = dataset(tmp_path)
    manifest = json.loads(path.read_text())
    p = path.parent / manifest["source"]["snapshot_file"]
    snapshot = json.loads(p.read_text())
    snapshot["dag"]["applicability"] = "Different workflow"
    p.write_text(json.dumps(snapshot))
    manifest["source"]["snapshot_sha256"] = runner.fingerprint(snapshot)
    path.write_text(json.dumps(manifest))
    with pytest.raises(ValueError, match="differs"):
        runner.load_dataset(path)


@pytest.mark.asyncio
async def test_omitted_slot_is_unknown_but_undefined_answer_id_is_error():
    case = sample()
    case["labels"][0]["expected"] = None
    fake = SimpleNamespace(evaluate=AsyncMock(return_value={}))
    result = await runner.evaluate_case(case, fake, DagDeciderConfig())
    assert result["checks"][0]["correct"]
    fake.evaluate.return_value = {"slot_typo": {"type": "noul", "noul": 0.5}}
    result = await runner.evaluate_case(case, fake, DagDeciderConfig())
    assert result["error"] and not result["checks"][0]["correct"]


def test_macro_metric_does_not_reward_majority_only_strategy():
    case = {
        "labels": [
            {"slot_name": "a", "expected": False},
            {"slot_name": "b", "expected": False},
            {"slot_name": "c", "expected": False},
            {"slot_name": "d", "expected": True},
        ]
    }
    row = {"checks": runner.check_labels(case, dict.fromkeys("abcd", False)), "error": None}
    report = runner.report_for([row], mode="test", total=1, model=None)
    assert report["slot_accuracy"] == 0.75
    assert report["macro_slot_accuracy"] == 0.5
    assert report["confusion"]["true->false"] == 1


@pytest.mark.asyncio
async def test_live_cli_runs_all_trials_without_reusing_historical_answers(tmp_path, monkeypatch):
    from openviking_cli.utils.config.open_viking_config import OpenVikingConfigSingleton

    path = dataset(tmp_path)
    fake = SimpleNamespace(
        evaluate=AsyncMock(return_value={"slot_0": {"type": "noul", "noul": 0.9}})
    )
    cfg = SimpleNamespace(
        jev=SimpleNamespace(model="fake-jev"),
        agent_evolution=SimpleNamespace(dag_decider=DagDeciderConfig()),
    )
    monkeypatch.setattr(OpenVikingConfigSingleton, "initialize", lambda **k: cfg)
    monkeypatch.setattr(runner, "JevClient", lambda config: fake)
    output = tmp_path / "live.json"
    rc = await runner.main_async(
        ["--dataset", str(path), "--trials", "2", "--concurrency", "2", "--output", str(output)]
    )
    assert rc == 0 and fake.evaluate.await_count == 2
    report = json.loads(output.read_text())
    assert report["state"] == "complete"
    assert report["mode"] == "current_jev_slot_fill" and report["model"] == "fake-jev"
    assert report["correct_slots"] == 2 and report["evaluated_slots"] == 2
    assert sorted(r["trial"] for r in report["results"]) == [1, 2]


def test_historical_results_integrity(tmp_path):
    path = dataset(tmp_path)
    case = json.loads(path.read_text())
    case["observed_slot_values"]["ready"] = True
    path.write_text(json.dumps(case))
    with pytest.raises(ValueError, match="Historical result fingerprint"):
        runner.load_dataset(path)


def test_dataset_is_self_contained(tmp_path):
    copied = tmp_path / "copied_dataset"
    shutil.copytree(runner.DEFAULT_DATASET.parent, copied)
    assert runner.load_dataset(copied / "cases.jsonl") == runner.load_dataset(
        runner.DEFAULT_DATASET
    )
