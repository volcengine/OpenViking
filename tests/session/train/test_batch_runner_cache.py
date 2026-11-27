# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

from __future__ import annotations

import sys
from pathlib import Path
from unittest.mock import Mock

import pytest

from openviking.session.train.batch_runner import (
    BatchTrainEvalConfig,
    CachedEpochZeroTrainRolloutExecutor,
    _baseline_cache_key,
    _clean_result_dir,
    _load_baseline_cache,
    _print_baseline_cache_hit,
    _result_base_dir,
    _write_baseline_cache,
)


def _case():
    from openviking.session.train.domain import Case, Rubric, RubricCriterion

    return Case(
        name="case-1",
        task_signature="booking_duplicate",
        input={"user_request": "cancel duplicate booking"},
        rubric=Rubric(
            name="booking_rubric",
            description="Cancel only the verified duplicate booking.",
            criteria=[
                RubricCriterion(
                    name="verify_duplicate",
                    description="Verify duplicate status first.",
                    required=True,
                    weight=1.0,
                )
            ],
        ),
    )


def test_baseline_cache_key_depends_on_trials_eval_index_and_split():
    base = BatchTrainEvalConfig(
        dataset="tau2",
        domain="airline",
        eval_index=25,
        trials=8,
        benchmark_service_url="http://127.0.0.1:1944",
    )

    assert _baseline_cache_key(base) == _baseline_cache_key(
        BatchTrainEvalConfig(
            dataset="tau2",
            domain="airline",
            eval_index=25,
            trials=8,
            benchmark_service_url="http://127.0.0.1:1944",
        )
    )
    assert _baseline_cache_key(base) != _baseline_cache_key(
        BatchTrainEvalConfig(
            dataset="tau2",
            domain="airline",
            eval_index=25,
            trials=1,
            benchmark_service_url="http://127.0.0.1:1944",
        )
    )
    assert _baseline_cache_key(base) != _baseline_cache_key(
        BatchTrainEvalConfig(
            dataset="tau2",
            domain="airline",
            eval_index=10,
            trials=8,
            benchmark_service_url="http://127.0.0.1:1944",
        )
    )
    assert _baseline_cache_key(base) != _baseline_cache_key(
        BatchTrainEvalConfig(
            dataset="tau2",
            domain="airline",
            eval_split="train",
            eval_index=25,
            trials=8,
            benchmark_service_url="http://127.0.0.1:1944",
        )
    )


def test_baseline_cache_round_trips_report(tmp_path: Path):
    cache_path = tmp_path / "baseline.json"
    config = BatchTrainEvalConfig(
        dataset="tau2",
        domain="airline",
        eval_index=1,
        trials=1,
        benchmark_service_url="http://127.0.0.1:1944",
    )
    report = {
        "epoch": -1,
        "rollout_stage": "baseline_test_rollout",
        "case_count": 1,
        "accuracy": 1.0,
        "passed_count": 1,
        "average_reward": 1.0,
    }

    _write_baseline_cache(cache_path, report, config=config)
    loaded = _load_baseline_cache(cache_path)

    assert loaded is not None
    assert loaded["baseline_cache_hit"] is True
    assert loaded["baseline_cache_path"] == str(cache_path)
    assert loaded["accuracy"] == 1.0


def test_clean_result_preserves_baseline_cache(tmp_path: Path, monkeypatch):
    import openviking.session.train.batch_runner as batch_runner

    monkeypatch.setattr(batch_runner, "_repo_root", lambda: tmp_path)
    result_dir = tmp_path / "result" / "tau2" / "train"
    cache_file = result_dir / "cache" / "baseline" / "baseline.json"
    top_level_file = result_dir / "latest_rollouts"
    cache_file.parent.mkdir(parents=True)
    top_level_file.parent.mkdir(parents=True, exist_ok=True)
    cache_file.write_text("{}", encoding="utf-8")
    top_level_file.write_text("{}", encoding="utf-8")

    _clean_result_dir(
        BatchTrainEvalConfig(
            dataset="tau2",
            domain="airline",
            benchmark_service_url="http://127.0.0.1:1944",
        )
    )

    assert cache_file.exists()
    assert top_level_file.exists()


def test_clean_result_preserves_non_run_dirs(tmp_path: Path, monkeypatch):
    import openviking.session.train.batch_runner as batch_runner

    monkeypatch.setattr(batch_runner, "_repo_root", lambda: tmp_path)
    result_dir = tmp_path / "result" / "tau2" / "train"
    opt_file = result_dir / "opt" / "checkpoint.json"
    top_level_file = result_dir / "notes.json"
    opt_file.parent.mkdir(parents=True)
    opt_file.write_text("{}", encoding="utf-8")
    top_level_file.parent.mkdir(parents=True, exist_ok=True)
    top_level_file.write_text("{}", encoding="utf-8")

    _clean_result_dir(
        BatchTrainEvalConfig(
            dataset="tau2",
            domain="airline",
            benchmark_service_url="http://127.0.0.1:1944",
        )
    )

    assert opt_file.exists()
    assert top_level_file.exists()


def test_clean_result_keeps_recent_run_dirs(tmp_path: Path, monkeypatch):
    import os

    import openviking.session.train.batch_runner as batch_runner

    monkeypatch.setattr(batch_runner, "_repo_root", lambda: tmp_path)
    result_dir = tmp_path / "result" / "tau2" / "train"
    cache_file = result_dir / "cache" / "baseline" / "baseline.json"
    cache_file.parent.mkdir(parents=True)
    cache_file.write_text("{}", encoding="utf-8")

    legacy_run_dir = result_dir / "airline_20260101_000000"
    legacy_run_dir.mkdir(parents=True)
    (legacy_run_dir / "report.json").write_text("{}", encoding="utf-8")

    prefixed_non_run_dir = result_dir / "run_notes"
    prefixed_non_run_dir.mkdir(parents=True)
    (prefixed_non_run_dir / "note.txt").write_text("{}", encoding="utf-8")

    for index in range(7):
        run_dir = result_dir / f"run_airline_20260101_00000{index}"
        run_dir.mkdir(parents=True)
        (run_dir / "report.json").write_text("{}", encoding="utf-8")
        os.utime(run_dir, (1000 + index, 1000 + index))

    _clean_result_dir(
        BatchTrainEvalConfig(
            dataset="tau2",
            domain="airline",
            benchmark_service_url="http://127.0.0.1:1944",
            keep_recent_results=5,
            run_timestamp="20260101_999999",
        )
    )

    remaining = sorted(path.name for path in result_dir.iterdir() if path.is_dir())

    assert "cache" in remaining
    assert "airline_20260101_000000" in remaining
    assert "run_notes" in remaining
    assert "run_airline_20260101_000000" not in remaining
    assert "run_airline_20260101_000001" not in remaining
    assert "run_airline_20260101_000002" in remaining
    assert "run_airline_20260101_000006" in remaining


def test_keep_recent_results_must_be_non_negative():
    import pytest

    with pytest.raises(ValueError, match="keep_recent_results must be >= 0"):
        BatchTrainEvalConfig(
            dataset="tau2",
            domain="airline",
            benchmark_service_url="http://127.0.0.1:1944",
            keep_recent_results=-1,
        )


def test_case_loader_uses_sample_index_filter():
    from openviking.session.train.batch_runner import _case_loader

    config = BatchTrainEvalConfig(
        dataset="tau2",
        domain="airline",
        train_index=7,
        eval_index=3,
        benchmark_service_url="http://127.0.0.1:1944",
    )

    train_loader = _case_loader(config, split="train", sample_index=config.train_index)
    eval_loader = _case_loader(config, split="test", sample_index=config.eval_index)
    all_loader = _case_loader(config, split="train", sample_index=None)

    assert train_loader.limit is None
    assert eval_loader.limit is None
    assert train_loader.split == "train"
    assert eval_loader.split == "test"
    assert config.train_index == [7]
    assert config.eval_index == [3]
    assert train_loader.filters == {"task_indices": [7]}
    assert eval_loader.filters == {"task_indices": [3]}
    assert all_loader.filters == {}


def test_sample_indices_are_zero_based_and_may_be_zero():
    BatchTrainEvalConfig(
        dataset="tau2",
        domain="airline",
        train_index=0,
        eval_index=0,
        benchmark_service_url="http://127.0.0.1:1944",
    )

    import pytest

    with pytest.raises(ValueError, match="train_index must be >= 0"):
        BatchTrainEvalConfig(
            dataset="tau2",
            domain="airline",
            train_index=-1,
            benchmark_service_url="http://127.0.0.1:1944",
        )
    with pytest.raises(ValueError, match="eval_index must be >= 0"):
        BatchTrainEvalConfig(
            dataset="tau2",
            domain="airline",
            eval_index=-1,
            benchmark_service_url="http://127.0.0.1:1944",
        )


def test_eval_split_normalization_and_validation():
    train_config = BatchTrainEvalConfig(
        dataset="tau2",
        domain="airline",
        eval_split="TRAIN",
        benchmark_service_url="http://127.0.0.1:1944",
    )
    none_config = BatchTrainEvalConfig(
        dataset="tau2",
        domain="airline",
        eval_split="none",
        benchmark_service_url="http://127.0.0.1:1944",
    )

    assert train_config.eval_split == "train"
    assert none_config.eval_split is None

    import pytest

    with pytest.raises(ValueError, match="eval_split must be train, test, or none"):
        BatchTrainEvalConfig(
            dataset="tau2",
            domain="airline",
            eval_split="dev",
            benchmark_service_url="http://127.0.0.1:1944",
        )


def test_eval_loader_can_target_train_split():
    from openviking.session.train.batch_runner import _case_loader

    config = BatchTrainEvalConfig(
        dataset="tau2",
        domain="airline",
        eval_split="train",
        eval_index=14,
        benchmark_service_url="http://127.0.0.1:1944",
    )

    loader = _case_loader(config, split=config.eval_split, sample_index=config.eval_index)

    assert loader.split == "train"
    assert loader.filters == {"task_indices": [14]}


def test_result_dir_name_selects_result_subdirectory(tmp_path: Path, monkeypatch):
    import openviking.session.train.batch_runner as batch_runner

    monkeypatch.setattr(batch_runner, "_repo_root", lambda: tmp_path)
    config = BatchTrainEvalConfig(
        dataset="tau2",
        domain="airline",
        benchmark_service_url="http://127.0.0.1:1944",
        result_dir_name="train_1",
    )

    assert _result_base_dir(config) == tmp_path / "result" / "tau2" / "train_1"


def test_result_dir_name_must_not_be_empty():
    import pytest

    with pytest.raises(ValueError, match="result_dir_name must not be empty"):
        BatchTrainEvalConfig(
            dataset="tau2",
            domain="airline",
            benchmark_service_url="http://127.0.0.1:1944",
            result_dir_name=" ",
        )


def test_print_baseline_cache_hit_formats_as_stage_label(capsys, tmp_path: Path):
    _print_baseline_cache_hit(
        {
            "rollout_stage": "baseline_test_rollout",
            "trial_count": 8,
            "accuracy": 0.55,
            "accuracy_mean": 0.55,
            "accuracy_std": 0.05,
            "passed_count": 88,
            "case_count": 160,
            "case_count_per_trial": 20,
        },
        tmp_path / "airline_test_index-all_trials-8_523a9bffb6c24543.json",
    )

    output = capsys.readouterr().out
    assert "[BASELINE_TEST_ROLLOUT]" in output
    assert "baseline_cache_hit=1" in output
    assert "accuracy: " in output
    assert "55.00%" in output
    assert "(88/160)" in output
    assert "±" not in output
    assert "5.00pp" not in output
    assert "trials=" not in output
    assert "cases_per_trial=" not in output
    assert "(from cache: airline_test_index-all_trials-8_523a9bffb6c24543.json)" in output


def test_train_rollout_cache_key_depends_on_train_trials_and_index():
    from openviking.session.train.batch_runner import _train_rollout_cache_key_prefix

    base = BatchTrainEvalConfig(
        dataset="tau2",
        domain="airline",
        train_index=25,
        train_trials=1,
        benchmark_service_url="http://127.0.0.1:1944",
    )

    assert _train_rollout_cache_key_prefix(base) == _train_rollout_cache_key_prefix(
        BatchTrainEvalConfig(
            dataset="tau2",
            domain="airline",
            train_index=25,
            train_trials=1,
            benchmark_service_url="http://127.0.0.1:1944",
        )
    )
    assert _train_rollout_cache_key_prefix(base) != _train_rollout_cache_key_prefix(
        BatchTrainEvalConfig(
            dataset="tau2",
            domain="airline",
            train_index=25,
            train_trials=2,
            benchmark_service_url="http://127.0.0.1:1944",
        )
    )
    assert _train_rollout_cache_key_prefix(base) != _train_rollout_cache_key_prefix(
        BatchTrainEvalConfig(
            dataset="tau2",
            domain="airline",
            train_index=10,
            train_trials=1,
            benchmark_service_url="http://127.0.0.1:1944",
        )
    )


async def test_cached_epoch_zero_train_rollout_executor_reuses_epoch_zero_cache(tmp_path: Path):
    from openviking.message import Message, TextPart
    from openviking.session.train.context import ExecutionContext
    from openviking.session.train.domain import Rollout

    calls = []
    completed = []

    class Delegate:
        async def execute(self, cases, policy_set, context):
            calls.append((list(cases), dict(context.metadata)))
            return [
                Rollout(
                    case=case,
                    messages=[Message(id=f"m-{case.name}", role="user", parts=[TextPart("hello")])],
                    policy_snapshot_id=context.policy_snapshot_id,
                    metadata={"source": "delegate"},
                )
                for case in cases
            ]

    executor = CachedEpochZeroTrainRolloutExecutor(
        delegate=Delegate(),
        cache_dir=tmp_path / "cache",
        cache_key_prefix="unit-prefix",
    )
    executor.on_rollout_complete = lambda **kwargs: completed.append(kwargs)
    case = _case()
    context = ExecutionContext(
        policy_snapshot_id="snapshot-1", metadata={"training": True, "epoch": 0}
    )

    first = await executor.execute([case], None, context)
    cached_context = ExecutionContext(
        policy_snapshot_id="snapshot-2", metadata={"training": True, "epoch": 0}
    )
    second = await executor.execute([case], None, cached_context)

    assert len(calls) == 1
    assert len(completed) == 2
    assert first[0].messages[0].content == "hello"
    assert second[0].messages[0].content == "hello"
    assert second[0].policy_snapshot_id == "snapshot-2"
    assert second[0].metadata["source"] == "delegate"
    assert second[0].metadata["train_rollout_cache_hit"] is True
    assert str(tmp_path / "cache") in second[0].metadata["train_rollout_cache_path"]


def test_train_rollout_report_marks_full_and_partial_cache_hits():
    from openviking.message import Message, TextPart
    from openviking.session.train.components.report_builder import PipelineReportBuilder
    from openviking.session.train.domain import CriterionResult, Rollout, RubricEvaluation

    case = _case()
    cached = Rollout(
        case=case,
        messages=[Message(id="m-cached", role="user", parts=[TextPart("cached")])],
        policy_snapshot_id="snapshot-1",
        metadata={"train_rollout_cache_hit": True},
    )
    fresh = Rollout(
        case=case,
        messages=[Message(id="m-fresh", role="user", parts=[TextPart("fresh")])],
        policy_snapshot_id="snapshot-1",
    )
    evaluation = RubricEvaluation(
        passed=True,
        score=1.0,
        criterion_results=[
            CriterionResult(
                criterion_name="verify_duplicate",
                passed=True,
                score=1.0,
                feedback=[],
                evidence=[],
            )
        ],
        feedback=[],
    )
    cached.evaluation = evaluation
    fresh.evaluation = evaluation
    builder = PipelineReportBuilder()

    full = builder.train_rollout_report(epoch=0, rollouts=[cached], snapshot_id="snapshot-1")
    partial = builder.train_rollout_report(
        epoch=0, rollouts=[cached, fresh], snapshot_id="snapshot-1"
    )

    assert full["cache_hit_count"] == 1
    assert full["cache_miss_count"] == 0
    assert full["from_cache"] is True
    assert partial["cache_hit_count"] == 1
    assert partial["cache_miss_count"] == 1
    assert partial["from_cache"] is False


async def test_cached_epoch_zero_train_rollout_executor_does_not_reuse_later_epochs(tmp_path: Path):
    from openviking.message import Message, TextPart
    from openviking.session.train.context import ExecutionContext
    from openviking.session.train.domain import Rollout

    calls = []

    class Delegate:
        async def execute(self, cases, policy_set, context):
            calls.append(dict(context.metadata))
            return [
                Rollout(
                    case=case,
                    messages=[
                        Message(
                            id=f"m-{len(calls)}", role="user", parts=[TextPart(str(len(calls)))]
                        )
                    ],
                    policy_snapshot_id=context.policy_snapshot_id,
                )
                for case in cases
            ]

    executor = CachedEpochZeroTrainRolloutExecutor(
        delegate=Delegate(),
        cache_dir=tmp_path / "cache",
        cache_key_prefix="unit-prefix",
    )
    case = _case()
    context = ExecutionContext(
        policy_snapshot_id="snapshot-1", metadata={"training": True, "epoch": 1}
    )

    first = await executor.execute([case], None, context)
    second = await executor.execute([case], None, context)

    assert len(calls) == 2
    assert first[0].messages[0].content == "1"
    assert second[0].messages[0].content == "2"


@pytest.mark.parametrize(
    "flags,enabled",
    [
        ([], True),
        (["--reuse-train-rollout-cache"], True),
        (["--no-reuse-train-rollout-cache"], False),
    ],
)
def test_train_rollout_cache_cli_default_and_opt_out(monkeypatch, flags, enabled):
    from openviking.session.train.batch_runner import _build_pipeline
    from openviking.session.train.components.remote import RemoteRolloutExecutor
    from openviking.session.train.run_batch_train_eval import parse_args

    monkeypatch.setattr(sys, "argv", ["train", "--dataset", "tau2", "--domain", "airline", *flags])
    args = parse_args()
    assert args.reuse_train_rollout_cache is enabled
    config = BatchTrainEvalConfig(
        dataset=args.dataset,
        domain=args.domain,
        benchmark_service_url="http://test",
        reuse_train_rollout_cache=args.reuse_train_rollout_cache,
    )
    pipeline = _build_pipeline(config, policy_trainer=Mock())
    expected = CachedEpochZeroTrainRolloutExecutor if enabled else RemoteRolloutExecutor
    assert isinstance(pipeline.rollout_executor, expected)


def test_train_rollout_cache_config_and_report_default_to_enabled():
    from openviking.session.train.batch_runner import BatchTrainEvalReport, _build_pipeline

    config = BatchTrainEvalConfig(
        dataset="tau2", domain="airline", benchmark_service_url="http://test"
    )
    assert config.reuse_train_rollout_cache is True
    assert isinstance(
        _build_pipeline(config, policy_trainer=Mock()).rollout_executor,
        CachedEpochZeroTrainRolloutExecutor,
    )
    report = BatchTrainEvalReport(
        dataset="tau2",
        domain="airline",
        epochs=1,
        batch_size=None,
        concurrency=200,
        commit_concurrency=200,
        train_index=None,
        eval_index=None,
        policy_root_uri="viking://user/default/memories/experiences",
        baseline_eval=None,
    )
    assert report.reuse_train_rollout_cache is True
    assert report.to_dict()["reuse_train_rollout_cache"] is True


@pytest.mark.asyncio
async def test_epoch_zero_cache_excludes_execution_errors_but_keeps_business_failures(tmp_path):
    import json
    from unittest.mock import AsyncMock

    from openviking.session.train.components.dataset_service import rollout_to_dict
    from openviking.session.train.context import ExecutionContext
    from openviking.session.train.domain import Rollout, RubricEvaluation

    case = _case()
    context = ExecutionContext("snapshot", {"training": True, "epoch": 0})
    failed = Rollout(
        case,
        [],
        "snapshot",
        RubricEvaluation(False, 0.0, [], []),
        metadata={"execution_error": {"source": "simulator", "type": "InitializationError"}},
    )
    business_failure = Rollout(case, [], "snapshot", RubricEvaluation(False, 0.0, [], []))
    delegate = Mock(execute=AsyncMock(side_effect=[[failed], [business_failure]]))
    completed = []
    executor = CachedEpochZeroTrainRolloutExecutor(
        delegate, tmp_path, "test", on_rollout_complete=lambda **kwargs: completed.append(kwargs)
    )

    assert await executor.execute([case], None, context) == [failed]
    assert not executor._path(case).exists()
    # Persisted execution failures from earlier runs must not be reused either.
    executor._path(case).write_text(
        json.dumps({"cache_version": 1, "rollout": rollout_to_dict(failed)}), encoding="utf-8"
    )
    assert executor._load(case) is None
    assert await executor.execute([case], None, context) == [business_failure]
    cached = await executor.execute([case], None, context)
    assert len(cached) == 1 and not cached[0].evaluation.passed
    assert cached[0].metadata["train_rollout_cache_hit"] is True
    assert delegate.execute.await_count == 2
    assert len(completed) == 3


def test_baseline_cache_rejects_execution_errors_on_read_and_write(tmp_path):
    import json

    config = BatchTrainEvalConfig(dataset="tau2", domain="airline")
    path = tmp_path / "baseline.json"
    report = {"accuracy": 0.5, "execution_error_count": 1}
    assert not _write_baseline_cache(path, report, config=config)
    assert not path.exists()
    path.write_text(json.dumps({"cache_version": 1, "report": report}), encoding="utf-8")
    assert _load_baseline_cache(path) is None
    assert _write_baseline_cache(path, {**report, "execution_error_count": 0}, config=config)
    assert _load_baseline_cache(path)["accuracy"] == 0.5


@pytest.mark.asyncio
async def test_baseline_execution_error_reports_cache_skip(tmp_path, monkeypatch):
    from types import SimpleNamespace
    from unittest.mock import AsyncMock

    from openviking.session.train import batch_runner

    path = tmp_path / "baseline.json"
    monkeypatch.setattr(batch_runner, "_baseline_cache_path", lambda config: path)
    result = SimpleNamespace(metadata={"report": {"execution_error_count": 1}})
    pipeline = SimpleNamespace(eval=AsyncMock(return_value=result))
    recorder = SimpleNamespace(record=AsyncMock())
    returned, cache_hit = await batch_runner._load_or_run_baseline_eval(
        config=BatchTrainEvalConfig(dataset="tau2", domain="airline"),
        pipeline=pipeline,
        case_loader=None,
        policy_set=None,
        report_builder=None,
        event_recorder=recorder,
    )
    assert returned is result and cache_hit is False
    assert not path.exists()
    assert recorder.record.await_args_list[-1].args[0] == "baseline_cache_skip_execution_error"


@pytest.mark.parametrize("cached", [False, True])
@pytest.mark.parametrize("output", [None, "custom/report.json"])
def test_batch_executor_owns_run_log_directory(tmp_path, monkeypatch, cached, output):
    from openviking.session.train import batch_runner

    monkeypatch.setattr(batch_runner, "_repo_root", lambda: tmp_path)
    config = BatchTrainEvalConfig(
        dataset="tau2",
        domain="airline",
        benchmark_service_url="http://test",
        run_timestamp="20261022_120000",
        reuse_train_rollout_cache=cached,
        output_path=str(tmp_path / output) if output else None,
    )
    pipeline = batch_runner._build_pipeline(config, Mock())
    executor = pipeline.rollout_executor.delegate if cached else pipeline.rollout_executor
    assert executor.rollout_log_dir == batch_runner._run_output_dir(config) / "logs" / "rollouts"


def test_pruning_run_removes_logs_but_keeps_service_logs(tmp_path, monkeypatch):
    from openviking.session.train import batch_runner

    monkeypatch.setattr(batch_runner, "_repo_root", lambda: tmp_path)
    base = tmp_path / "result" / "tau2" / "train"
    stale = base / "run_airline_20261021_120000" / "logs" / "rollouts" / "old.log"
    service = base / "service_logs" / "tau2-service.log"
    current = base / "run_airline_20261022_120000" / "logs" / "rollouts" / "new.log"
    for file in (stale, service, current):
        file.parent.mkdir(parents=True, exist_ok=True)
        file.write_text("log")
    _clean_result_dir(
        BatchTrainEvalConfig(
            dataset="tau2",
            domain="airline",
            benchmark_service_url="http://test",
            run_timestamp="20261022_120000",
            keep_recent_results=0,
        )
    )
    assert not stale.exists()
    assert service.exists() and current.exists()


def test_rollout_cache_never_owns_log_paths(tmp_path):
    import json

    from openviking.session.train.domain import Rollout

    cached = CachedEpochZeroTrainRolloutExecutor(
        delegate=Mock(), cache_dir=tmp_path / "cache", cache_key_prefix="test"
    )
    rollout = Rollout(_case(), [], "policy", metadata={"rollout_log_path": "/old-run/log"})
    cached._write(_case(), rollout)
    assert rollout.metadata["rollout_log_path"] == "/old-run/log"
    path = cached._path(_case())
    data = json.loads(path.read_text())
    assert "rollout_log_path" not in data["rollout"]["metadata"]
    # The same read rule applies to cache files already on disk.
    data["rollout"]["metadata"]["rollout_log_path"] = "/deleted-run/log"
    path.write_text(json.dumps(data))
    assert "rollout_log_path" not in cached._load(_case()).metadata


def test_rollout_timeout_cli_reaches_remote_executor(monkeypatch):
    from openviking.session.train.batch_runner import _build_pipeline
    from openviking.session.train.run_batch_train_eval import parse_args

    argv = [
        "train",
        "--dataset",
        "tau2",
        "--domain",
        "airline",
        "--rollout-timeout-seconds",
        "7200",
    ]
    monkeypatch.setattr(sys, "argv", argv)
    args = parse_args()
    config = BatchTrainEvalConfig(
        dataset=args.dataset,
        domain=args.domain,
        benchmark_service_url="http://test",
        reuse_train_rollout_cache=False,
        rollout_timeout_seconds=args.rollout_timeout_seconds,
    )
    pipeline = _build_pipeline(config, policy_trainer=Mock())
    assert pipeline.rollout_executor.execution_timeout_seconds == 7200.0
