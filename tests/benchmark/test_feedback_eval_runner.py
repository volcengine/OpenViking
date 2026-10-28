# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Exercise the real extraction path with fake model responses and no storage writes."""

from __future__ import annotations

import copy
import json
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
import yaml

from openviking.session.memory.memory_type_registry import MemoryTypeRegistry
from openviking_cli.utils.config.open_viking_config import (
    OpenVikingConfig,
    OpenVikingConfigSingleton,
)
from tests import eval_feedback as runner


@pytest.fixture(autouse=True)
def isolated_config(monkeypatch):
    config = OpenVikingConfig.from_dict({"memory": {"extraction_output_format": "python"}})
    monkeypatch.setattr(OpenVikingConfigSingleton, "_instance", config)
    # Falling back to live VikingFS, or applying an operation, is never allowed here.
    monkeypatch.setattr(
        "openviking.session.memory.extract_loop.get_viking_fs",
        lambda: pytest.fail("Live VikingFS must not be used"),
    )
    monkeypatch.setattr(
        "openviking.session.memory.memory_updater.MemoryUpdater.apply_operations",
        AsyncMock(side_effect=AssertionError("Memory writes must not be applied")),
    )
    return config


@pytest.fixture
def cases():
    return runner.load_dataset(runner.DEFAULT_DATASET)[:3]


def fake_model(response):
    return SimpleNamespace(
        model="fake-model",
        thinking=True,
        max_tokens=32768,
        get_completion_async=AsyncMock(return_value=response),
        get_token_usage=lambda: {"total_usage": {"total_tokens": 100}},
    )


def model_response(case, *, output_format="python", wrong=False):
    predicted = {}
    for expected in case["labels"]:
        label = expected["label"]
        if wrong:
            label = "positive" if label != "positive" else "negative"
        predicted[(expected["case_name"], expected["action_id"])] = label
    records = []
    for supplied in case["input"]["cases"]:
        name = supplied["case"]["name"]
        grouped_scores = {}
        for action in supplied["injected_actions"]:
            label = predicted.get((name, action["id"]), "positive")
            item = {
                "slot_name": action["slot_name"],
                "evidence": "This reason is deliberately not fact-checked.",
            }
            if label != "unscored":
                item["score"] = 1 if label == "positive" else -1
            grouped_scores.setdefault(action["experience_uri"], []).append(item)
        scores = [
            {"experience_uri": uri, "actions": items} for uri, items in grouped_scores.items()
        ]
        criteria = []
        for result in (supplied.get("external_evaluation") or {}).get("criterion_results", []):
            criteria.append(
                {
                    "id": result["criterion_name"],
                    "evidence": "External result.",
                    **{k: result[k] for k in ("passed", "score") if k in result},
                }
            )
        records.append(
            {
                "case_name": name,
                "context_rules": "",
                "steps": "1. `user` Requested an update.",
                "evaluation_criteria": yaml.safe_dump(criteria),
                "action_scores": yaml.safe_dump(scores),
            }
        )
    if output_format == "json":
        return json.dumps(
            {
                "trajectories": [
                    {"page_id": 100 + index, **record} for index, record in enumerate(records)
                ]
            }
        )
    return (
        "\n".join(
            "sdk.create_trajectories("
            + ", ".join(f"{key}={value!r}" for key, value in record.items())
            + ")"
            for record in records
        )
        + "\nsdk.commit()"
    )


@pytest.mark.asyncio
@pytest.mark.parametrize("output_format", ["python", "json"])
@pytest.mark.parametrize("index", [0, 1, 2])
async def test_real_loop_grades_only_annotated_labels(cases, isolated_config, output_format, index):
    isolated_config.memory.extraction_output_format = output_format
    isolated_config.vlm.thinking = True
    case = cases[index]
    model = fake_model(model_response(case, output_format=output_format))

    result = await runner.evaluate_session(case, model, MemoryTypeRegistry(), "default")

    assert result["error"] is None
    assert all(check["correct"] for check in result["checks"])
    assert len(result["checks"]) == len(case["labels"])
    assert len(result["predictions"]) > len(result["checks"])
    assert len(result["model_calls"]) == 1
    request = result["model_calls"][0]
    assert request["thinking"] is False
    assert model.thinking is True
    assert isolated_config.vlm.thinking is True
    assert not request["tools"]
    payload = next(
        json.loads(message["content"])
        for message in request["messages"]
        if message["role"] == "user" and message["content"].startswith('{"cases":')
    )
    for target, original in zip(payload["cases"], case["input"]["cases"], strict=True):
        assert {k: v for k, v in target.items() if k != "injected_actions"} == {
            k: v for k, v in original.items() if k != "injected_actions"
        }
        actual = [
            (group["experience_uri"], action["slot_name"], action["instructions"])
            for group in target["injected_actions"]
            for action in group["actions"]
        ]
        expected = [
            (a["experience_uri"], a["slot_name"], [a["instruction"]])
            for a in original["injected_actions"]
        ]
        assert sorted(actual) == sorted(expected)
        assert all(
            "id" not in action
            for group in target["injected_actions"]
            for action in group["actions"]
        )
    assert set(payload) == {"cases", "source_steps"}  # GT is not model input.
    prompt = request["messages"][0]["content"]
    assert "using the action_scores field rules" in prompt
    assert "an achieved user goal or a passed criterion" in prompt


@pytest.mark.asyncio
async def test_wrong_score_is_a_mismatch_not_an_execution_error(cases):
    model = fake_model(model_response(cases[0], wrong=True))
    result = await runner.evaluate_session(cases[0], model, MemoryTypeRegistry(), "default")
    assert result["error"] is None
    assert not result["checks"][0]["correct"]
    assert result["checks"][0]["predicted"] == "positive"


@pytest.mark.asyncio
async def test_parse_failure_cannot_pass_unscored_gt(cases):
    model = fake_model("This is not an SDK program")
    result = await runner.evaluate_session(cases[2], model, MemoryTypeRegistry(), "default")
    assert result["error"]
    assert result["checks"][0]["predicted"] == "error"
    assert result["checks"][0]["correct"] is False
    assert len(result["model_calls"]) > 1  # Existing loop retries were not bypassed.


@pytest.mark.asyncio
async def test_sdk_output_cannot_execute_python_or_write_files(cases, tmp_path):
    canary = tmp_path / "must_not_exist"
    model = fake_model(f"__import__('pathlib').Path({str(canary)!r}).write_text('unsafe')")
    result = await runner.evaluate_session(cases[0], model, MemoryTypeRegistry(), "default")
    assert result["error"]
    assert not canary.exists()


@pytest.mark.asyncio
async def test_failure_does_not_cancel_other_sessions_and_report_is_saved(cases, tmp_path):
    model = fake_model("")
    model.get_completion_async.side_effect = [
        RuntimeError("model unavailable"),
        model_response(cases[2]),
    ]
    path = tmp_path / "report.json"
    report = await runner.run_dataset([cases[0], cases[2]], model, path, 1, "default")
    assert report["state"] == "complete"
    assert report["completed_sessions"] == 2
    assert report["evaluated_labels"] == 2
    assert report["correct_labels"] == 1
    assert report["error_sessions"] == 1
    assert report["accuracy"] == 0.5
    assert report["per_class"]["negative"]["accuracy"] == 0.0
    assert report["per_class"]["unscored"]["accuracy"] == 1.0
    assert json.loads(path.read_text()) == report


@pytest.mark.asyncio
async def test_dry_run_filters_without_loading_model(cases, monkeypatch, tmp_path, capsys):
    monkeypatch.setattr(
        OpenVikingConfigSingleton, "initialize", lambda **kwargs: pytest.fail("No model in dry run")
    )
    output = tmp_path / "unused.json"
    code = await runner.main_async(
        ["--dry-run", "--session-id", cases[2]["session_id"], "--output", str(output)]
    )
    assert code == 0
    assert "sessions=1 trials=1 evaluations=1 labels=1" in capsys.readouterr().out
    assert not output.exists()


@pytest.mark.asyncio
async def test_unknown_session_selection_is_an_error():
    with pytest.raises(SystemExit) as error:
        await runner.main_async(["--dry-run", "--session-id", "does-not-exist"])
    assert error.value.code == 2


@pytest.mark.asyncio
async def test_report_cannot_overwrite_dataset():
    with pytest.raises(SystemExit) as error:
        await runner.main_async(["--dry-run", "--output", str(runner.DEFAULT_DATASET)])
    assert error.value.code == 2


@pytest.mark.parametrize("bad", ["escape", "messages_changed", "label", "duplicate"])
def test_dataset_integrity_errors_are_rejected(cases, tmp_path, bad):
    case = copy.deepcopy(cases[0])
    data = case.pop("input")
    case["input_file"] = "sessions/input.json"
    (tmp_path / "sessions").mkdir()
    if bad == "escape":
        case["input_file"] = "../outside.json"
    elif bad == "messages_changed":
        data["messages"][0]["id"] = "changed"
    elif bad == "label":
        case["labels"][0]["label"] = "unknown"
    (tmp_path / "sessions/input.json").write_text(json.dumps(data))
    lines = [case, case] if bad == "duplicate" else [case]
    manifest = tmp_path / "cases.jsonl"
    manifest.write_text("\n".join(json.dumps(item) for item in lines))
    with pytest.raises(ValueError):
        runner.load_dataset(manifest)


@pytest.mark.asyncio
async def test_existing_report_is_preserved_before_model_calls(cases, tmp_path):
    path = tmp_path / "report.json"
    path.write_text("previous results")
    model = fake_model(model_response(cases[0]))
    with pytest.raises(FileExistsError):
        await runner.run_dataset([cases[0]], model, path, 1, "default")
    assert path.read_text() == "previous results"
    model.get_completion_async.assert_not_awaited()


@pytest.mark.asyncio
async def test_interruption_preserves_completed_results(cases, tmp_path):
    import asyncio

    model = fake_model("")
    model.get_completion_async.side_effect = [model_response(cases[0]), asyncio.CancelledError()]
    path = tmp_path / "report.json"
    with pytest.raises(asyncio.CancelledError):
        await runner.run_dataset([cases[0], cases[2]], model, path, 1, "default")
    report = json.loads(path.read_text())
    assert report["state"] == "interrupted"
    assert report["completed_sessions"] == 1
    assert report["correct_labels"] == 1
    assert report["session_count"] == 2


@pytest.mark.asyncio
async def test_format_retry_can_recover_without_changing_scoring(cases):
    model = fake_model("")
    model.get_completion_async.side_effect = ["not an SDK program", model_response(cases[0])]
    result = await runner.evaluate_session(cases[0], model, MemoryTypeRegistry(), "default")
    assert result["error"] is None
    assert result["checks"][0]["correct"]
    assert len(result["model_calls"]) == 2
    assert result["model_calls"][0]["response"] == "not an SDK program"
    assert all(call["thinking"] is False for call in result["model_calls"])
    assert model.thinking is True


@pytest.mark.asyncio
@pytest.mark.parametrize("wrong", [False, True])
@pytest.mark.parametrize(
    "args, concurrency, trials",
    [([], 50, 1), (["--concurrency", "2"], 2, 1), (["--trials", "5"], 50, 5)],
)
async def test_cli_writes_report_and_returns_label_status(
    cases, monkeypatch, tmp_path, wrong, args, concurrency, trials
):
    from unittest.mock import Mock

    model = fake_model(model_response(cases[0], wrong=wrong))
    close = Mock()
    config = SimpleNamespace(
        default_account="default",
        vlm=SimpleNamespace(get_vlm_instance=lambda: model, close=close),
    )
    monkeypatch.setattr(OpenVikingConfigSingleton, "initialize", lambda **kwargs: config)
    path = tmp_path / "report.json"
    run_dataset = AsyncMock(wraps=runner.run_dataset)
    monkeypatch.setattr(runner, "run_dataset", run_dataset)
    code = await runner.main_async(["--limit", "1", "--output", str(path), *args])
    assert run_dataset.await_args.args[3] == concurrency
    assert run_dataset.await_args.kwargs["trials"] == trials
    report = json.loads(path.read_text())
    assert report["completed_evaluations"] == trials
    assert report["trials_per_session"] == trials
    assert {result["eval_trial"] for result in report["results"]} == set(range(1, trials + 1))
    requests = [
        {key: value for key, value in result["model_calls"][0].items() if key != "response"}
        for result in report["results"]
    ]
    assert all(request == requests[0] for request in requests)
    assert code == int(wrong)
    assert report["accuracy"] == (0.0 if wrong else 1.0)
    close.assert_called_once()


@pytest.mark.asyncio
@pytest.mark.parametrize("concurrency", [1, 2, 50])
async def test_concurrent_sessions_respect_the_limit(cases, tmp_path, concurrency):
    import asyncio

    active = peak = 0
    by_name = {case["input"]["cases"][0]["task_spec"]["name"]: case for case in cases}

    async def complete(**kwargs):
        nonlocal active, peak
        active += 1
        peak = max(peak, active)
        await asyncio.sleep(0.01)
        payload = next(
            json.loads(message["content"])
            for message in kwargs["messages"]
            if message["role"] == "user" and message["content"].startswith('{"cases":')
        )
        active -= 1
        return model_response(by_name[payload["cases"][0]["task_spec"]["name"]])

    model = fake_model("")
    model.get_completion_async.side_effect = complete
    report = await runner.run_dataset(
        cases, model, tmp_path / "report.json", concurrency, "default"
    )
    assert peak == min(concurrency, len(cases))
    assert report["completed_sessions"] == len(cases)
    assert report["accuracy"] == 1.0


@pytest.mark.asyncio
async def test_all_real_session_fixtures_run_through_the_current_loop():
    registry = MemoryTypeRegistry()
    for case in runner.load_dataset(runner.DEFAULT_DATASET):
        model = fake_model(model_response(case))
        result = await runner.evaluate_session(case, model, registry, "default")
        assert result["error"] is None, (case["session_id"], result["error"])
        assert all(check["correct"] for check in result["checks"]), case["session_id"]
        model.get_completion_async.assert_awaited_once()


@pytest.mark.asyncio
async def test_five_trials_share_one_global_limit_and_isolate_inputs(monkeypatch, tmp_path):
    import asyncio
    from collections import Counter

    cases = runner.load_dataset(runner.DEFAULT_DATASET)[:17]
    original = copy.deepcopy(cases)
    calls = Counter()
    active = peak = 0

    async def evaluate(case, model, registry, account):
        nonlocal active, peak
        session_id = case["session_id"]
        calls[session_id] += 1
        failed = session_id == cases[0]["session_id"] and calls[session_id] == 1
        assert case["input"]["messages"]  # Other trials must not see this trial's mutation.
        case["input"]["messages"].clear()
        active += 1
        peak = max(peak, active)
        await asyncio.sleep(0.01)
        active -= 1
        return {
            "session_id": session_id,
            "source": case["source"],
            "error": "synthetic extraction failure" if failed else None,
            "checks": [
                {**label, "predicted": "error" if failed else label["label"], "correct": not failed}
                for label in case["labels"]
            ],
            "model_calls": [],
        }

    monkeypatch.setattr(runner, "evaluate_session", evaluate)
    report = await runner.run_dataset(
        cases, fake_model(""), tmp_path / "report.json", 50, "default", trials=5
    )
    assert cases == original
    assert peak == 50
    assert set(calls.values()) == {5}
    assert report["session_count"] == report["completed_sessions"] == 17
    assert report["evaluation_count"] == report["completed_evaluations"] == 85
    assert report["passed_sessions"] == 16
    assert report["passed_evaluations"] == 84
    assert report["error_sessions"] == report["error_evaluations"] == 1
    expected_labels = sum(len(case["labels"]) for case in cases) * 5
    assert report["total_labels"] == report["evaluated_labels"] == expected_labels
    assert report["correct_labels"] == expected_labels - len(cases[0]["labels"])
    assert report["avg_tokens"] == pytest.approx(100 / 85)
    assert len({(r["session_id"], r["eval_trial"]) for r in report["results"]}) == 85


@pytest.mark.asyncio
@pytest.mark.parametrize("args", [["--trials", "0"], ["--trials", "-1"]])
async def test_nonpositive_trials_are_rejected(args):
    with pytest.raises(SystemExit) as error:
        await runner.main_async(["--dry-run", *args])
    assert error.value.code == 2
