#!/usr/bin/env python3
"""CLI for remote benchmark batch policy train/eval."""

from __future__ import annotations

import argparse
import asyncio
import os
import sys
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[3]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))


# run_metadata.json parameter -> argparse dest, for --resume-from defaults.
_RESUME_PARAMETER_DESTS = {
    "epochs": "epochs",
    "batch_size": "batch_size",
    "concurrency": "concurrency",
    "commit_concurrency": "commit_concurrency",
    "rollout_timeout_seconds": "rollout_timeout_seconds",
    "max_iterations": "max_iterations",
    "train_index": "train_index",
    "eval_index": "eval_index",
    "eval_split": "eval_split",
    "trials": "trials",
    "train_trials": "train_trials",
    "eval_each_epoch": "eval_each_epoch",
    "reuse_train_rollout_cache": "reuse_train_rollout_cache",
    "baseline_force_recompute": "force_baseline_recompute",
    "skip_baseline_eval": "skip_baseline_eval",
    "skip_final_eval": "skip_final_eval",
}


def _resume_defaults(run_dir: str) -> dict:
    """Original run parameters become defaults; explicit CLI flags still override them."""
    import json

    metadata = json.loads(
        (Path(run_dir).expanduser() / "run_metadata.json").read_text(encoding="utf-8")
    )
    defaults = {"dataset": metadata["dataset"], "domain": metadata["domain"]}
    for name, value in (metadata.get("parameters") or {}).items():
        if name not in _RESUME_PARAMETER_DESTS:
            continue
        if name in ("train_index", "eval_index") and isinstance(value, list):
            value = ",".join(str(item) for item in value)
        elif name == "eval_split" and value is None:
            value = "none"
        defaults[_RESUME_PARAMETER_DESTS[name]] = value
    return defaults


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    from openviking.session.train.domain import DEFAULT_MAX_ROLLOUT_ITERATIONS

    pre_parser = argparse.ArgumentParser(add_help=False)
    pre_parser.add_argument("--resume-from", default=None)
    resume_from = pre_parser.parse_known_args(argv)[0].resume_from

    parser = argparse.ArgumentParser(description="Run remote benchmark batch policy train/eval")
    parser.add_argument("--dataset", required=resume_from is None, help="Remote benchmark dataset")
    parser.add_argument("--domain", required=resume_from is None, help="Benchmark domain")
    parser.add_argument(
        "--resume-from",
        default=None,
        help=(
            "Resume an interrupted run in place from its run directory: skip completed stages "
            "and continue on the live OpenViking data (never copied or wiped). The original "
            "run_metadata.json parameters become defaults."
        ),
    )
    parser.add_argument(
        "--checkpoint",
        default="latest",
        help="Checkpoint file (or name under <run_dir>/checkpoints) to resume after; "
        "default: latest.",
    )
    parser.add_argument(
        "--force-resume",
        action="store_true",
        help="Resume even if the live Experience state or run config differs from the checkpoint.",
    )
    parser.add_argument("--epochs", type=int, default=1, help="Training epochs (default: 1)")
    parser.add_argument(
        "--batch-size",
        type=int,
        default=None,
        help="Train/eval batch size. Default uses the whole split as one batch.",
    )
    parser.add_argument(
        "--concurrency",
        type=int,
        default=100,
        help="Concurrent rollout executions for train and eval (default: 100)",
    )
    parser.add_argument(
        "--commit-concurrency",
        type=int,
        default=200,
        help="Concurrent OpenViking session.commit submissions during train (default: 200)",
    )
    parser.add_argument(
        "--commit-timeout-seconds",
        type=float,
        default=None,
        help="Max seconds to wait for each OpenViking session.commit task. Default waits indefinitely.",
    )
    parser.add_argument(
        "--rollout-timeout-seconds",
        type=float,
        default=3600.0,
        help=(
            "Max seconds for one rollout, counted from when it gets a service rollout slot "
            "(queueing is excluded). Default: 3600"
        ),
    )
    parser.add_argument("--config", default=None, help="ov.conf path (optional)")
    parser.add_argument(
        "--server-url", default=None, help="OpenViking server URL. Defaults to ov.conf/ovcli.conf"
    )
    parser.add_argument(
        "--api-key", default=None, help="OpenViking API key. Defaults to ov.conf/ovcli.conf"
    )
    parser.add_argument(
        "--account-id", default="default", help="OpenViking trusted account id. Default: default"
    )
    parser.add_argument(
        "--user-id", default="default", help="OpenViking trusted user id. Default: default"
    )
    parser.add_argument("--output", default=None, help="JSON report output path")
    parser.add_argument(
        "--events-output",
        default=None,
        help="Streaming JSONL event output path. Defaults to report directory/events.jsonl.",
    )
    parser.add_argument(
        "--result-dir-name",
        default="train",
        help="Result subdirectory under result/{dataset}/ (default: train).",
    )
    parser.add_argument(
        "--benchmark-service-url",
        default=None,
        help="Benchmark runtime service URL, e.g. http://127.0.0.1:1944",
    )
    parser.add_argument(
        "--max-iterations",
        type=int,
        default=DEFAULT_MAX_ROLLOUT_ITERATIONS,
        help=f"Max steps/iterations per rollout (default: {DEFAULT_MAX_ROLLOUT_ITERATIONS})",
    )
    parser.add_argument(
        "--train-index",
        default=None,
        help=(
            "Run train sample(s) at 0-based split index/indices. "
            "Accepts one index or comma-separated indices, e.g. 7 or 1,5,6."
        ),
    )
    parser.add_argument(
        "--eval-index",
        default=None,
        help=(
            "Run eval/test sample(s) at 0-based split index/indices. "
            "Accepts one index or comma-separated indices, e.g. 3 or 10,14,18. "
            "When omitted, --eval-split train uses --train-index; test evaluation uses the full split."
        ),
    )
    parser.add_argument(
        "--force-baseline-recompute",
        action="store_true",
        help=(
            "Recompute the cached pre-training baseline instead of reusing an existing cache file."
        ),
    )
    parser.add_argument(
        "--skip-baseline-eval",
        action="store_true",
        help="Skip the pre-training baseline eval/cache step.",
    )
    parser.add_argument(
        "--eval-split",
        choices=("train", "test", "none"),
        default="test",
        help="Split used for baseline, per-epoch, and final eval (default: test; none disables eval).",
    )
    parser.add_argument(
        "--eval-each-epoch",
        action="store_true",
        help="Run held-out eval after every training epoch. Disabled by default.",
    )
    parser.add_argument(
        "--skip-final-eval",
        action="store_true",
        help=(
            "Skip the final held-out eval pass. When --eval-each-epoch is enabled, "
            "the last epoch eval is reused as final_eval in the report."
        ),
    )
    parser.add_argument(
        "--trials",
        type=int,
        default=8,
        help="Run each eval split N times and aggregate (default: 8).",
    )
    parser.add_argument(
        "--train-trials",
        type=int,
        default=1,
        help="Run each train case N times per epoch (default: 1).",
    )
    parser.add_argument(
        "--reuse-train-rollout-cache",
        action=argparse.BooleanOptionalAction,
        default=True,
        help=(
            "Reuse cached epoch-0 train rollouts when available (default: on). "
            "Cache misses execute rollouts and populate the cache; "
            "use --no-reuse-train-rollout-cache to disable."
        ),
    )
    parser.add_argument(
        "--keep-recent-results",
        type=int,
        default=5,
        help=(
            "When --clean-result is enabled, keep the most recent N default run_ "
            "directories for the same domain while preserving cache/ and non-run_ "
            "directories (default: 5)."
        ),
    )
    clean_group = parser.add_mutually_exclusive_group()
    clean_group.add_argument(
        "--clean-result",
        dest="clean_result",
        action="store_true",
        default=True,
        help="Clean previous default result/{dataset}/train artifacts before running (default).",
    )
    clean_group.add_argument(
        "--no-clean-result",
        dest="clean_result",
        action="store_false",
        help="Keep previous result artifacts.",
    )
    parser.add_argument(
        "--trajectory-experience-thinking",
        action=argparse.BooleanOptionalAction,
        default=None,
        help="Override thinking for Trajectory extraction and Experience learning in this run; "
        "when omitted, use the server configuration. Does not affect task agents or Edit repair.",
    )
    parser.add_argument(
        "--python-edit-mode",
        choices=("overwrite", "sed", "edit"),
        default=None,
        help="Override the Python memory editing protocol for this run; "
        "when omitted, use memory.python_edit_mode from the server configuration.",
    )
    if resume_from is not None:
        parser.set_defaults(**_resume_defaults(resume_from))
    return parser.parse_args(argv)


def _parse_indices_arg(value: str | None) -> list[int] | None:
    if value is None or not str(value).strip():
        return None
    indices: list[int] = []
    for part in str(value).split(","):
        item = part.strip()
        if not item:
            continue
        index = int(item)
        if index < 0:
            raise ValueError("indices must be >= 0")
        indices.append(index)
    return indices or None


async def main_async() -> int:
    args = parse_args()
    from openviking.session.train.batch_runner import (
        BatchTrainEvalConfig,
        run_batch_train_eval,
    )

    report = await run_batch_train_eval(
        BatchTrainEvalConfig(
            dataset=args.dataset,
            domain=args.domain,
            epochs=args.epochs,
            batch_size=args.batch_size,
            concurrency=args.concurrency,
            commit_concurrency=args.commit_concurrency,
            trajectory_experience_thinking=args.trajectory_experience_thinking,
            python_edit_mode=args.python_edit_mode,
            commit_timeout_seconds=args.commit_timeout_seconds,
            rollout_timeout_seconds=args.rollout_timeout_seconds,
            config_path=str(Path(args.config).expanduser()) if args.config else None,
            server_url=args.server_url,
            api_key=args.api_key,
            account_id=args.account_id,
            user_id=args.user_id,
            output_path=args.output,
            events_path=args.events_output,
            result_dir_name=args.result_dir_name,
            keep_default_tools=True,
            max_iterations=args.max_iterations,
            train_index=_parse_indices_arg(args.train_index),
            eval_index=_parse_indices_arg(args.eval_index),
            benchmark_service_url=args.benchmark_service_url,
            baseline_force_recompute=args.force_baseline_recompute,
            eval_each_epoch=args.eval_each_epoch,
            skip_final_eval=args.skip_final_eval,
            skip_baseline_eval=args.skip_baseline_eval,
            eval_split=args.eval_split,
            trials=args.trials,
            train_trials=args.train_trials,
            reuse_train_rollout_cache=args.reuse_train_rollout_cache,
            clean_result=args.clean_result,
            keep_recent_results=args.keep_recent_results,
            git_notes_commit=os.environ.get("OPENVIKING_TRAIN_GIT_NOTES_COMMIT"),
            git_notes_launch_command=os.environ.get("OPENVIKING_TRAIN_LAUNCH_COMMAND"),
            resume_from=args.resume_from,
            resume_checkpoint=args.checkpoint,
            force_resume=args.force_resume,
        )
    )
    return 1 if any(epoch.get("errors") for epoch in report.train_epochs) else 0


def main() -> None:
    raise SystemExit(asyncio.run(main_async()))


if __name__ == "__main__":
    main()
