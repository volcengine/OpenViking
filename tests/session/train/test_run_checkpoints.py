# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Stage checkpoints and in-place resume for batch train/eval."""

from __future__ import annotations

import importlib
import json
import shutil
import subprocess
from pathlib import Path
from types import SimpleNamespace
from typing import Any
from unittest.mock import AsyncMock

import pytest

from openviking.message import Message, TextPart
from openviking.session.train import batch_runner, checkpoints
from openviking.session.train.components.event_recorder import JsonlPipelineEventHook
from openviking.session.train.context import PipelineContext, PipelineHookDecision
from openviking.session.train.domain import (
    Case,
    ExperienceSet,
    PolicyApplyResult,
    PolicyUpdatePlan,
    Rollout,
    RolloutTrainingResult,
    Rubric,
    RubricEvaluation,
)
from openviking.session.train.pipeline import OfflinePolicyOptimizationPipeline
from openviking.session.train.utils import call_hook

REPO_ROOT = Path(__file__).resolve().parents[3]
REAL_RUN = REPO_ROOT / "result/tau2/train/run_airline_20261102_145241"
ROOT_URI = "viking://user/default/memories/experiences"


# ---------------------------------------------------------------- pipeline


class _Loader:
    async def batches(self, context):
        del context
        yield [
            Case(
                name="c",
                task_signature="s",
                input={},
                rubric=Rubric(name="r", description="", criteria=[]),
            )
        ]


class _Executor:
    def __init__(self):
        self.calls: list[tuple[int, bool]] = []

    async def execute(self, cases, policy_set, context):
        del policy_set
        self.calls.append((context.metadata["epoch"], context.metadata["training"]))
        return [
            Rollout(
                case=case,
                messages=[Message(id="m", role="user", parts=[TextPart(text="hi")])],
                policy_snapshot_id=context.policy_snapshot_id,
                evaluation=RubricEvaluation(
                    passed=True, score=1.0, criterion_results=[], feedback=[]
                ),
            )
            for case in cases
        ]


class _Trainer:
    def __init__(self):
        self.calls = 0

    async def train_rollouts(self, rollouts, policy_set, context):
        del rollouts, context
        self.calls += 1
        return RolloutTrainingResult(
            analyses=[],
            gradients=[],
            plan=PolicyUpdatePlan(),
            apply_result=PolicyApplyResult(updated_policy_set=policy_set),
        )


class _Learner(_Trainer):
    async def learn(self, batches, policy_set, context):
        return await self.train_rollouts([], policy_set, context)


class _ReportHook:
    def __init__(self):
        self.events: list[tuple[str, int]] = []

    def __getattr__(self, name):
        return lambda **kwargs: None

    def on_epoch_end(self, *, epoch_result, policy_set, context):
        del policy_set, context
        self.events.append(("train", epoch_result.epoch))
        return PipelineHookDecision(report={"epoch": epoch_result.epoch})

    def on_eval_end(self, *, evaluation_result, policy_set, context):
        del policy_set, context
        self.events.append(("eval", evaluation_result.epoch))
        return {"epoch": evaluation_result.epoch}


@pytest.mark.asyncio
async def test_pipeline_resume_starts_at_epoch_eval_and_skips_completed_training():
    executor, trainer, learner, hook = _Executor(), _Trainer(), _Learner(), _ReportHook()
    pipeline = OfflinePolicyOptimizationPipeline(
        snapshotter=SimpleNamespace(snapshot=AsyncMock(return_value="snap")),
        rollout_executor=executor,
        policy_trainer=trainer,
        experience_learner=learner,
    )
    result = await pipeline.train(
        _Loader(),
        ExperienceSet(root_uri=ROOT_URI, policies=[]),
        PipelineContext(
            max_epochs=3, eval_each_epoch_case_loader=_Loader(), lifecycle_hooks=[hook]
        ),
        start_epoch=1,
        skip_start_epoch_training=True,
    )

    assert hook.events == [("eval", 1), ("train", 2), ("eval", 2)]
    assert executor.calls == [(1, False), (2, True), (2, False)]
    assert (trainer.calls, learner.calls) == (1, 1)
    assert [item.epoch for item in result.epochs] == [2]
    assert [item.epoch for item in result.evaluation_passes] == [1, 2]
    assert result.metadata["train_reports"] == [{"epoch": 2}]


# ---------------------------------------------------------------- batch runner


class _FakeOV:
    """Client stand-in: one Experience file whose content learning changes."""

    def __init__(self):
        self.content = "v0"
        self._url = "http://test"
        self._api_key = "KEY"
        self.initialize = AsyncMock()
        self.close = AsyncMock()
        self.commits: list[str] = []

    async def ls(self, uri, **kwargs):
        del kwargs
        return [
            {"uri": f"{uri}/.overview.md", "isDir": False},
            {"uri": f"{uri}/airline.md", "isDir": False},
        ]

    async def read(self, uri):
        return "overview changes freely" if uri.endswith(".overview.md") else self.content

    async def git_commit(self, *, message, paths):
        del paths
        self.commits.append(message)
        return {"result": "created", "commit_oid": f"{len(self.commits):040x}"}


class _FakePipeline:
    """Calls the same hooks the real pipeline calls for train/eval stages."""

    def __init__(self, client: _FakeOV, crash_at: tuple[str, int] | None = None):
        self.client = client
        self.crash_at = crash_at
        self.stages: list[tuple[str, int]] = []
        self.train_kwargs: dict[str, Any] | None = None
        self.rollout_executor = None

    async def eval(self, *, case_loader, policy_set, context):
        del case_loader, policy_set
        self.stages.append(("baseline", -1))
        report = {"epoch": context.execution_metadata["epoch"], "accuracy": 0.5}
        return SimpleNamespace(metadata={"report": report}, analyses=[])

    async def _notify(self, method: str, context, **kwargs):
        for hook in context.lifecycle_hooks:
            if isinstance(hook, (checkpoints.CheckpointRecorder, JsonlPipelineEventHook)):
                await call_hook(getattr(hook, method), context=context, **kwargs)

    async def train(self, *, case_loader, policy_set, context, **kwargs):
        del case_loader
        self.train_kwargs = kwargs
        start = kwargs.get("start_epoch", 0)
        evals = []
        reports = []
        for epoch in range(start, context.max_epochs):
            context.execution_metadata["epoch"] = epoch
            if not (kwargs.get("skip_start_epoch_training") and epoch == start):
                self._maybe_crash("train", epoch)
                self.stages.append(("train", epoch))
                self.client.content = f"v{epoch + 1}"  # Experience learning
                report = {"epoch": epoch, "accuracy": 0.9, "errors": []}
                reports.append(report)
                await self._notify("on_train_report", context, report=report)
            self._maybe_crash("eval", epoch)
            self.stages.append(("eval", epoch))
            eval_ctx = SimpleNamespace(
                execution_metadata={
                    "epoch": epoch,
                    "training": False,
                    "rollout_stage": "epoch_test_rollout",
                    "eval_split": "test",
                },
                lifecycle_hooks=context.lifecycle_hooks,
            )
            report = {"epoch": epoch, "accuracy": 0.7, "rollout_stage": "epoch_test_rollout"}
            evals.append(SimpleNamespace(metadata={"report": report}))
            await self._notify(
                "on_eval_report", eval_ctx, label="epoch_test_rollout", report=report
            )
        return SimpleNamespace(
            metadata={"train_reports": reports},
            evaluation_passes=evals,
            apply_result=SimpleNamespace(updated_policy_set=policy_set),
        )

    def _maybe_crash(self, stage: str, epoch: int) -> None:
        if self.crash_at == (stage, epoch):
            raise RuntimeError(f"simulated crash at {stage} epoch {epoch}")


@pytest.fixture
def runner_env(tmp_path, monkeypatch):
    client = _FakeOV()
    env = SimpleNamespace(client=client, pipeline=None, tmp=tmp_path)
    loader = SimpleNamespace(split_exists=AsyncMock(return_value=True))
    monkeypatch.setattr(batch_runner, "_repo_root", lambda: tmp_path)
    monkeypatch.setattr(batch_runner, "_configure_openviking_config", lambda _: None)
    monkeypatch.setattr(batch_runner, "_build_http_client", lambda _: client)
    monkeypatch.setattr(batch_runner, "_build_pipeline", lambda *a, **k: env.pipeline)
    monkeypatch.setattr(batch_runner, "_case_loader", lambda *a, **k: loader)
    monkeypatch.setattr(batch_runner, "emit_run_summary", AsyncMock())
    return env


def _config(**overrides):
    values = {
        "dataset": "tau2",
        "domain": "airline",
        "epochs": 3,
        "eval_each_epoch": True,
        "skip_final_eval": True,
        "clean_result": False,
        "benchmark_service_url": "http://test",
        "run_timestamp": "20260101_000000",
    }
    values.update(overrides)
    return batch_runner.BatchTrainEvalConfig(**values)


async def _crashed_run(env, crash_at=("eval", 1)) -> Path:
    env.pipeline = _FakePipeline(env.client, crash_at=crash_at)
    with pytest.raises(RuntimeError, match="simulated crash"):
        await batch_runner.run_batch_train_eval(_config())
    return env.tmp / "result/tau2/train/run_airline_20260101_000000"


@pytest.mark.asyncio
async def test_checkpoint_written_per_completed_stage(runner_env):
    run_dir = await _crashed_run(runner_env)

    names = [path.name for path in checkpoints.list_checkpoints(run_dir)]
    assert names == [
        "001_-1_baseline.json",
        "002_0_train.json",
        "003_0_eval.json",
        "004_1_train.json",
    ]
    latest = json.loads((run_dir / "checkpoints" / names[-1]).read_text())
    assert latest["parent"] == "003_0_eval.json"
    assert latest["report"] == {"epoch": 1, "accuracy": 0.9, "errors": []}
    assert latest["policy"]["file_count"] == 1  # hidden .overview.md is ignored
    assert latest["policy"]["experience_oid"] == f"{4:040x}"
    assert latest["config"]["trials"] == 8 and len(latest["config_fingerprint"]) == 64
    assert "dirty" in latest["git"] or "error" in latest["git"]
    assert not list((run_dir / "checkpoints").glob(".*.tmp"))


@pytest.mark.asyncio
async def test_resume_skips_completed_stages_and_merges_reports(runner_env):
    run_dir = await _crashed_run(runner_env)
    metadata_before = (run_dir / "run_metadata.json").read_text()
    events_before = (run_dir / "events.jsonl").read_text().splitlines()

    runner_env.pipeline = pipeline = _FakePipeline(runner_env.client)
    report = await batch_runner.run_batch_train_eval(_config(resume_from=str(run_dir)))

    assert pipeline.stages == [("eval", 1), ("train", 2), ("eval", 2)]  # no baseline rerun
    assert pipeline.train_kwargs == {"start_epoch": 1, "skip_start_epoch_training": True}
    assert [item["epoch"] for item in report.train_epochs] == [0, 1, 2]
    assert [item["epoch"] for item in report.epoch_evals] == [0, 1, 2]
    assert report.baseline_eval == {"epoch": -1, "accuracy": 0.5}
    assert report.final_eval["epoch"] == 2
    assert report.resume["policy_verified"] is True
    assert report.resume["checkpoint"].endswith("004_1_train.json")
    saved = json.loads((run_dir / "report.json").read_text())
    assert [item["epoch"] for item in saved["train_epochs"]] == [0, 1, 2]
    assert (run_dir / "run_metadata.json").read_text() == metadata_before
    names = [path.name for path in checkpoints.list_checkpoints(run_dir)]
    assert names[4:] == ["005_1_eval.json", "006_2_train.json", "007_2_eval.json"]
    events = [json.loads(line) for line in (run_dir / "events.jsonl").read_text().splitlines()]
    assert events[: len(events_before)] == [json.loads(line) for line in events_before]
    resume_event = events[len(events_before)]
    assert resume_event["event"] == "run_resume"
    assert resume_event["sequence"] == json.loads(events_before[-1])["sequence"] + 1
    assert resume_event["resume"]["stage"] == "train"


@pytest.mark.asyncio
async def test_resume_after_crash_inside_train_reruns_that_stage(runner_env):
    run_dir = await _crashed_run(runner_env, crash_at=("train", 1))
    runner_env.pipeline = pipeline = _FakePipeline(runner_env.client)
    await batch_runner.run_batch_train_eval(_config(resume_from=str(run_dir)))
    assert pipeline.train_kwargs == {"start_epoch": 1, "skip_start_epoch_training": False}
    assert pipeline.stages[0] == ("train", 1)


@pytest.mark.asyncio
async def test_resume_refuses_when_live_experience_changed(runner_env):
    run_dir = await _crashed_run(runner_env)
    runner_env.client.content = "edited after the crash"
    runner_env.pipeline = pipeline = _FakePipeline(runner_env.client)

    with pytest.raises(RuntimeError, match="does not match checkpoint"):
        await batch_runner.run_batch_train_eval(_config(resume_from=str(run_dir)))
    assert pipeline.stages == []

    report = await batch_runner.run_batch_train_eval(
        _config(resume_from=str(run_dir), force_resume=True)
    )
    assert report.resume["policy_verified"] is False and report.resume["forced"] is True


@pytest.mark.asyncio
async def test_resume_refuses_changed_run_identity(runner_env):
    run_dir = await _crashed_run(runner_env)
    runner_env.pipeline = _FakePipeline(runner_env.client)
    with pytest.raises(ValueError, match=r"\['trials'\]"):
        await batch_runner.run_batch_train_eval(_config(resume_from=str(run_dir), trials=2))


@pytest.mark.asyncio
async def test_resume_from_older_checkpoint_is_gated_by_live_state(runner_env):
    run_dir = await _crashed_run(runner_env)
    runner_env.pipeline = _FakePipeline(runner_env.client)
    # 002_0_train recorded content v1; learning in epoch 1 moved the live data to v2.
    with pytest.raises(RuntimeError, match="does not match checkpoint"):
        await batch_runner.run_batch_train_eval(
            _config(resume_from=str(run_dir), resume_checkpoint="002_0_train.json")
        )
    # Re-running only the epoch-1 eval from 003_0_eval is fine once the content matches again.
    runner_env.client.content = "v1"
    runner_env.pipeline = pipeline = _FakePipeline(runner_env.client)
    report = await batch_runner.run_batch_train_eval(
        _config(resume_from=str(run_dir), resume_checkpoint="003_0_eval.json")
    )
    assert pipeline.stages[0] == ("train", 1)
    assert report.resume["is_latest"] is False
    # The abandoned 004_1_train is not part of the merged report.
    assert [item["epoch"] for item in report.train_epochs] == [0, 1, 2]
    latest = checkpoints.load_chain(run_dir)
    assert [Path(item["_path"]).name for item in latest][:3] == [
        "001_-1_baseline.json",
        "002_0_train.json",
        "003_0_eval.json",
    ]
    assert "004_1_train.json" not in [Path(item["_path"]).name for item in latest]


# ---------------------------------------------------------------- bootstrap from events


def _write_events(path: Path, events: list[dict[str, Any]]) -> None:
    path.write_text("".join(json.dumps(event) + "\n" for event in events))


def test_bootstrap_from_events_skips_interrupted_stage(tmp_path):
    identity = checkpoints.config_identity("tau2", "airline", {"trials": 8})
    events = tmp_path / "events.jsonl"
    _write_events(
        events,
        [
            {"event": "run_start", "sequence": 1, "git": {"commit": "c", "dirty": True}},
            {"event": "baseline_test_rollout", "sequence": 2, "epoch": -1, "accuracy": 0.4},
            {"event": "epoch_start", "epoch": 0},
            {"event": "train_result", "stage": "train", "epoch": 0, "accuracy": 0.9, "time": "t"},
            {"event": "epoch_test_rollout", "epoch": 0, "training": False, "accuracy": 0.7},
            {"event": "train_rollout", "epoch": 1, "rollout_stage": "epoch_test_rollout"},
        ],
    )
    written = checkpoints.bootstrap_from_events(
        tmp_path,
        events,
        identity=identity,
        baseline_event="baseline_test_rollout",
        epoch_eval_event="epoch_test_rollout",
    )
    assert [p.name for p in written] == [
        "001_-1_baseline.json",
        "002_0_train.json",
        "003_0_eval.json",
    ]
    chain = checkpoints.load_chain(tmp_path)
    assert chain[1]["report"] == {"epoch": 0, "accuracy": 0.9}
    assert chain[-1]["policy"] is None and chain[-1]["source"] == "events"
    assert checkpoints.resume_point(chain[-1], eval_each_epoch=True) == (1, False)


def test_bootstrap_with_no_completed_stage_writes_nothing(tmp_path):
    events = tmp_path / "events.jsonl"
    _write_events(events, [{"event": "run_start"}, {"event": "baseline_cache_miss"}])
    assert (
        checkpoints.bootstrap_from_events(
            tmp_path, events, identity={}, baseline_event="b", epoch_eval_event="e"
        )
        == []
    )
    assert checkpoints.list_checkpoints(tmp_path) == []


@pytest.fixture
def real_run_copy(tmp_path):
    if not (REAL_RUN / "events.jsonl").is_file():
        pytest.skip("interrupted tau2 run artifacts are not present")
    run_dir = tmp_path / "result/tau2/train" / REAL_RUN.name
    run_dir.mkdir(parents=True)
    for name in ("events.jsonl", "run_metadata.json", "rollouts_index.json"):
        shutil.copy2(REAL_RUN / name, run_dir / name)
    return run_dir


@pytest.mark.asyncio
async def test_resume_real_interrupted_run_from_events(runner_env, real_run_copy, monkeypatch):
    run_dir = real_run_copy
    original_index = json.loads((run_dir / "rollouts_index.json").read_text())
    runner_env.pipeline = pipeline = _FakePipeline(runner_env.client)
    cli = importlib.import_module("openviking.session.train.run_batch_train_eval")

    monkeypatch.setattr("sys.argv", ["run", "--resume-from", str(run_dir)])
    args = cli.parse_args()
    config = _config(
        epochs=args.epochs,
        trials=args.trials,
        train_trials=args.train_trials,
        eval_each_epoch=args.eval_each_epoch,
        skip_final_eval=args.skip_final_eval,
        max_iterations=args.max_iterations,
        resume_from=args.resume_from,
        run_timestamp="ignored",
    )
    report = await batch_runner.run_batch_train_eval(config)

    names = [path.name for path in checkpoints.list_checkpoints(run_dir)]
    assert names[:4] == [
        "001_-1_baseline.json",
        "002_0_train.json",
        "003_0_eval.json",
        "004_1_train.json",
    ]
    assert pipeline.train_kwargs == {"start_epoch": 1, "skip_start_epoch_training": True}
    assert pipeline.stages == [("eval", 1), ("train", 2), ("eval", 2)]
    assert report.resume["policy_verified"] is False  # events carry no Experience fingerprint
    assert report.baseline_eval["baseline_cache_hit"] is True
    assert [item["epoch"] for item in report.train_epochs] == [0, 1, 2]
    assert report.train_epochs[1]["experience_learning"]["applied_count"] == 1
    assert [item["epoch"] for item in report.epoch_evals] == [0, 1, 2]
    assert report.epoch_evals[0]["accuracy"] == pytest.approx(0.7375)
    index = json.loads((run_dir / "rollouts_index.json").read_text())
    assert len(index["case_groups"]) == len(original_index["case_groups"])


# ---------------------------------------------------------------- CLI and launchers


def test_cli_resume_uses_original_parameters_unless_overridden(tmp_path, monkeypatch):
    cli = importlib.import_module("openviking.session.train.run_batch_train_eval")

    (tmp_path / "run_metadata.json").write_text(
        json.dumps(
            {
                "dataset": "tau2",
                "domain": "airline",
                "run_timestamp": "20261102_145241",
                "parameters": {
                    "epochs": 3,
                    "commit_concurrency": 20,
                    "eval_each_epoch": True,
                    "skip_final_eval": True,
                    "train_index": [1, 5],
                    "eval_split": None,
                    "trials": 8,
                    "train_trials": 8,
                    "baseline_force_recompute": False,
                    "unknown_future_key": 1,
                },
            }
        )
    )
    args = cli.parse_args(["--resume-from", str(tmp_path), "--commit-concurrency", "5"])
    assert (args.dataset, args.domain, args.epochs, args.trials) == ("tau2", "airline", 3, 8)
    assert (args.eval_each_epoch, args.skip_final_eval, args.train_trials) == (True, True, 8)
    assert (args.train_index, args.eval_split) == ("1,5", "none")
    assert args.commit_concurrency == 5
    assert (args.checkpoint, args.force_resume) == ("latest", False)
    with pytest.raises(SystemExit):
        cli.parse_args(["--epochs", "1"])  # dataset/domain still required without resume


def test_launchers_keep_data_only_on_resume():
    server = REPO_ROOT / "bot/scripts/restart_openviking_server.sh"
    launcher = REPO_ROOT / "benchmark/tau2/train/restart_vikingbot_train_eval.sh"
    for script in (server, launcher):
        subprocess.run(["bash", "-n", str(script)], check=True)
    server_text = server.read_text()
    assert "--keep-data" not in server_text  # internal switch only, not a user flag
    assert 'KEEP_DATA="${OPENVIKING_RESTART_KEEP_DATA:-0}"' in server_text
    step = server_text.split("Step 0b", 1)[1].split("Step 0c", 1)[0]
    assert step.index('"$KEEP_DATA" == "1"') < step.index('rm -rf "$DATA_DIR"')
    launcher_text = launcher.read_text()
    assert "--keep-data" not in launcher_text
    assert 'export OPENVIKING_RESTART_KEEP_DATA="${KEEP_DATA}"' in launcher_text


def _parse_launcher(*args: str) -> str:
    """Run only the launcher's argument parsing (no services); print KEEP_DATA|train args."""
    text = (REPO_ROOT / "benchmark/tau2/train/restart_vikingbot_train_eval.sh").read_text()
    parser = text[text.index("parse_launcher_args() {") : text.index("validate_slot() {")]
    script = (
        "set -euo pipefail\nSLOT=0\nAUTO_COMMIT=false\nENABLE_AGENT_EVOLUTION=0\n"
        f"KEEP_DATA=0\ndeclare -a TRAIN_CLI_ARGS=()\n{parser}\n"
        'parse_launcher_args "$@"\necho "${KEEP_DATA}|${TRAIN_CLI_ARGS[*]-}"\n'
    )
    return subprocess.run(
        ["bash", "-c", script, "launcher", *args], check=True, capture_output=True, text=True
    ).stdout.strip()


def test_launcher_resume_from_alone_implies_keep_data():
    assert _parse_launcher("--epochs", "2") == "0|--epochs 2"
    assert _parse_launcher("--resume-from", "result/run_x") == "1|--resume-from result/run_x"
    assert _parse_launcher("--resume-from=result/run_x") == "1|--resume-from=result/run_x"
    assert _parse_launcher("--slot", "1", "--", "--resume-from", "r") == "1|--resume-from r"
