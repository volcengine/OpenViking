#!/usr/bin/env python3
# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Evaluate annotated real Sessions through the current extraction loop, without memory writes."""

from __future__ import annotations

import argparse
import asyncio
import copy
import hashlib
import json
import time
from collections import Counter
from datetime import datetime
from pathlib import Path
from typing import Any

from openviking.message import Message
from openviking.server.identity import RequestContext, Role
from openviking.session.memory.experience.feedback import injected_actions
from openviking.session.memory.experience.trajectory_context import (
    AgentTrajectoryContextProvider,
    TrajectoryTarget,
    trajectory_source_steps,
)
from openviking.session.memory.extract_loop import ExtractLoop
from openviking.session.memory.memory_isolation_handler import MemoryIsolationHandler
from openviking.session.memory.memory_type_registry import MemoryTypeRegistry
from openviking_cli.session.user_id import UserIdentifier
from openviking_cli.utils.config.open_viking_config import OpenVikingConfigSingleton

ROOT = Path(__file__).resolve().parents[1]
DEFAULT_DATASET = ROOT / "benchmark/feedback_eval/cases.jsonl"
LABELS = ("positive", "negative", "unscored")
SCORE_LABELS = {1: "positive", -1: "negative", None: "unscored"}


class EmptyMemoryFS:
    """An empty validation namespace, never a connection to VikingFS or AGFS."""

    def _uri_to_path(self, uri: str, **kwargs: Any) -> str:
        return uri.replace("viking://", "/")

    async def exists(self, uri: str, **kwargs: Any) -> bool:
        return False

    async def read_file(self, uri: str, **kwargs: Any) -> str:
        raise FileNotFoundError(uri)

    async def write_file(self, *args: Any, **kwargs: Any) -> None:
        raise RuntimeError("Feedback evaluation must not write memories")


class RecordingVLM:
    """Record extraction requests/replies without changing the model's API arguments."""

    def __init__(self, delegate: Any):
        self.delegate = delegate
        self.calls: list[dict[str, Any]] = []

    def __getattr__(self, name: str) -> Any:
        return getattr(self.delegate, name)

    async def get_completion_async(self, **kwargs: Any) -> Any:
        call = copy.deepcopy(kwargs)
        self.calls.append(call)
        try:
            response = await self.delegate.get_completion_async(**kwargs)
        except Exception as exc:
            call["error"] = f"{type(exc).__name__}: {exc}"
            raise
        call["response"] = str(response)
        return response


def load_dataset(path: Path) -> list[dict[str, Any]]:
    path = path.resolve()
    cases = []
    seen = set()
    for line in path.read_text().splitlines():
        if not line.strip():
            continue
        entry = json.loads(line)
        session_id = entry["session_id"]
        if session_id in seen:
            raise ValueError(f"Duplicate Session: {session_id}")
        seen.add(session_id)
        input_path = (path.parent / entry["input_file"]).resolve()
        if not input_path.is_relative_to(path.parent / "sessions"):
            raise ValueError(f"Input is outside the dataset sessions directory: {input_path}")
        data = json.loads(input_path.read_text())
        if data["session_id"] != session_id or not data["messages"]:
            raise ValueError(f"Invalid Session input: {session_id}")
        canonical = json.dumps(
            data["messages"], ensure_ascii=False, sort_keys=True, separators=(",", ":")
        )
        if hashlib.sha256(canonical.encode()).hexdigest() != entry["source"]["messages_sha256"]:
            raise ValueError(f"Session messages changed without updating provenance: {session_id}")
        bindings = {}
        for target in data["cases"]:
            for action in target["injected_actions"]:
                key = (target["case"]["name"], action["id"])
                if key in bindings:
                    raise ValueError(f"Duplicate action binding in {session_id}: {key}")
                bindings[key] = action["slot_name"]
        annotated = set()
        if not entry["labels"]:
            raise ValueError(f"Session has no annotated targets: {session_id}")
        for label in entry["labels"]:
            key = (label["case_name"], label["action_id"])
            if (
                key in annotated
                or bindings.get(key) != label["slot_name"]
                or label["label"] not in LABELS
            ):
                raise ValueError(f"Invalid annotation in {session_id}: {label}")
            annotated.add(key)
        cases.append({**entry, "input": data})
    if not cases:
        raise ValueError("Dataset is empty")
    return cases


def build_provider(case: dict, vlm: Any, registry: MemoryTypeRegistry, account: str):
    data = case["input"]
    uri_parts = case["source"]["archive_uri"].removeprefix("viking://").split("/")
    if len(uri_parts) < 4 or uri_parts[0] != "user" or uri_parts[2] != "sessions":
        raise ValueError(f"Invalid Session archive URI: {case['source']['archive_uri']}")
    user = uri_parts[1]
    ctx = RequestContext(user=UserIdentifier(account, user), role=Role.ROOT)
    messages = [Message.from_dict(message) for message in data["messages"]]
    targets = []
    for index, supplied in enumerate(data["cases"]):
        # Fixtures capture the model-facing rubric projection (id/description).
        # Rebuild the CaseSpec shape consumed by the production provider (criteria/name).
        original = supplied["case"]
        rubric = {
            "criteria": [
                {"name": r["id"], "description": r["description"]} for r in original["rubric"]
            ]
        }
        external = supplied.get("external_evaluation")
        passed = external.get("passed") if external else None
        outcome = "success" if passed is True else "failure" if passed is False else "unknown"
        # Historical fixtures retain their annotation IDs. Only real URI/slot/text
        # bindings enter the current model request; no A-number aliases are forwarded.
        execution = {}
        for action in supplied["injected_actions"]:
            execution.setdefault(action["experience_uri"], {"delivered_advice": []})[
                "delivered_advice"
            ].append(action)
        targets.append(
            TrajectoryTarget(
                case={**original, "rubric": rubric},
                trajectory_name=f"feedback_eval_{index}",
                target_uri=f"viking://user/{user}/memories/trajectories/{original['name']}/inbox/feedback_eval_{index}.md",
                outcome=outcome,
                task_spec=supplied.get("task_spec"),
                external_evaluation=external,
                injected_actions=injected_actions(execution),
            )
        )
    fs = EmptyMemoryFS()
    provider = AgentTrajectoryContextProvider(
        messages=messages,
        targets=targets,
        source_steps=trajectory_source_steps(messages),
        memory_registry=registry,
        ctx=ctx,
        viking_fs=fs,
        vlm_config=vlm,
    )
    isolation = MemoryIsolationHandler(
        ctx, provider.get_extract_context(), allowed_memory_types={"trajectories"}
    )
    isolation.prepare_messages()
    provider._isolation_handler = isolation
    return provider, ctx, fs, isolation


async def evaluate_session(
    case: dict, vlm: Any, registry: MemoryTypeRegistry, account: str, *, thinking: bool = False
) -> dict:
    started = time.monotonic()
    recorder = RecordingVLM(vlm)
    result = {"session_id": case["session_id"], "source": case["source"], "error": None}
    predictions = {}
    try:
        provider, ctx, fs, isolation = build_provider(case, recorder, registry, account)
        operations, _ = await ExtractLoop(
            vlm=recorder,
            viking_fs=fs,
            ctx=ctx,
            context_provider=provider,
            isolation_handler=isolation,
            thinking=thinking,  # Evaluation-only override; leave ov.conf defaults unchanged.
        ).run()
        errors = await provider.validate_resolved_operations(operations)
        if errors:
            raise ValueError(f"Invalid trajectory output: {errors}")
        for op in operations.upsert_operations:
            for group in op.memory_fields["action_scores"]:
                for score in group["actions"]:
                    key = (
                        op.memory_fields["case_name"],
                        group["experience_uri"],
                        score["slot_name"],
                    )
                    predictions[key] = score
        result["predictions"] = [
            {"case_name": name, "experience_uri": uri, **score}
            for (name, uri, _), score in predictions.items()
        ]
    except Exception as exc:
        result["error"] = f"{type(exc).__name__}: {exc}"
    result["checks"] = []
    annotation_targets = {
        (target["case"]["name"], action["id"]): (action["experience_uri"], action["slot_name"])
        for target in case["input"]["cases"]
        for action in target["injected_actions"]
    }
    for expected in case["labels"]:
        uri, slot = annotation_targets[(expected["case_name"], expected["action_id"])]
        key = (expected["case_name"], uri, slot)
        # An extraction error is not an unscored prediction and must not pass an unscored GT.
        predicted = "error" if result["error"] else SCORE_LABELS[predictions[key].get("score")]
        result["checks"].append(
            {**expected, "predicted": predicted, "correct": predicted == expected["label"]}
        )
    result["elapsed_seconds"] = time.monotonic() - started
    result["model_calls"] = recorder.calls
    return result


def make_report(
    cases: list[dict], results: list[dict], *, state: str, model: str, usage: dict, trials: int = 1
) -> dict:
    checks = [check for result in results for check in result["checks"]]
    correct = sum(check["correct"] for check in checks)
    passed = [
        not result["error"] and all(check["correct"] for check in result["checks"])
        for result in results
    ]
    session_runs = Counter(result["session_id"] for result in results)
    failed_sessions = {
        result["session_id"] for result, ok in zip(results, passed, strict=True) if not ok
    }
    labels_per_trial = sum(len(case["labels"]) for case in cases)
    per_class = {}
    for label in LABELS:
        rows = [check for check in checks if check["label"] == label]
        matched = sum(row["correct"] for row in rows)
        per_class[label] = {
            "count": len(rows),
            "correct": matched,
            "accuracy": matched / len(rows) if rows else None,
        }
    return {
        "state": state,
        "model": model,
        "session_count": len(cases),
        "trials_per_session": trials,
        "evaluation_count": len(cases) * trials,
        "completed_evaluations": len(results),
        "passed_evaluations": sum(passed),
        "completed_sessions": sum(count == trials for count in session_runs.values()),
        "passed_sessions": sum(
            count == trials and session_id not in failed_sessions
            for session_id, count in session_runs.items()
        ),
        "labels_per_trial": labels_per_trial,
        "total_labels": labels_per_trial * trials,
        "evaluated_labels": len(checks),
        "correct_labels": correct,
        "accuracy": correct / len(checks) if checks else None,
        "error_sessions": len({result["session_id"] for result in results if result["error"]}),
        "error_evaluations": sum(bool(result["error"]) for result in results),
        "model_call_count": sum(len(result["model_calls"]) for result in results),
        "per_class": per_class,
        "token_usage": usage,
        "avg_tokens": usage["total_usage"]["total_tokens"] / len(results) if results else None,
        "results": sorted(results, key=lambda result: (result["session_id"], result["eval_trial"])),
    }


def write_report(path: Path, report: dict) -> None:
    temporary = path.with_suffix(path.suffix + ".tmp")
    temporary.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n")
    temporary.replace(path)


async def run_dataset(
    cases: list[dict],
    vlm: Any,
    output: Path,
    concurrency: int,
    account: str,
    *,
    trials: int = 1,
    thinking: bool = False,
) -> dict:
    if concurrency < 1 or trials < 1:
        raise ValueError("concurrency and trials must be positive")
    if output.exists():
        raise FileExistsError(f"Report already exists; choose a new --output path: {output}")
    registry = MemoryTypeRegistry()  # One current schema snapshot for the whole evaluation.
    results = []
    semaphore = asyncio.Semaphore(concurrency)
    output.parent.mkdir(parents=True, exist_ok=True)

    def save(state: str) -> dict:
        report = make_report(
            cases, results, state=state, model=vlm.model, usage=vlm.get_token_usage(), trials=trials
        )
        write_report(output, report)
        return report

    async def run_one(case: dict, trial: int) -> None:
        async with semaphore:
            result = await evaluate_session(
                copy.deepcopy(case), vlm, registry, account, thinking=thinking
            )
            result["eval_trial"] = trial  # Run metadata only; never added to the model input.
            results.append(result)
            save("running")
            matched = sum(check["correct"] for check in result["checks"])
            print(
                f"[{len(results)}/{len(cases) * trials}] {case['session_id']} "
                f"eval_trial={trial}/{trials} labels={matched}/{len(result['checks'])}"
                + (f" error={result['error']}" if result["error"] else ""),
                flush=True,
            )

    save("running")  # Fail an unwritable destination before issuing model requests.
    try:
        await asyncio.gather(
            *(run_one(case, trial) for trial in range(1, trials + 1) for case in cases)
        )
    except BaseException:
        save("interrupted")
        raise
    return save("complete")


def positive_int(value: str) -> int:
    number = int(value)
    if number < 1:
        raise argparse.ArgumentTypeError("must be a positive integer")
    return number


async def main_async(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--dataset", type=Path, default=DEFAULT_DATASET)
    parser.add_argument("--config", help="ov.conf path; otherwise use standard config resolution")
    parser.add_argument(
        "--session-id", action="append", help="select an exact Session ID; repeatable"
    )
    parser.add_argument("--limit", type=positive_int, help="run only the first N selected Sessions")
    parser.add_argument(
        "--trials",
        type=positive_int,
        default=1,
        help="evaluations per Session (default: %(default)s)",
    )
    parser.add_argument(
        "--concurrency",
        type=positive_int,
        default=50,
        help="maximum concurrent evaluations across all trials (default: %(default)s)",
    )
    parser.add_argument(
        "--output",
        type=Path,
        default=ROOT
        / "result/feedback_eval"
        / datetime.now().strftime("%Y%m%d_%H%M%S_%f")
        / "report.json",
    )
    parser.add_argument(
        "--dry-run", action="store_true", help="validate/list selected data without loading a model"
    )
    parser.add_argument(
        "--thinking", action="store_true", help="enable model thinking for this run (default off)"
    )
    args = parser.parse_args(argv)
    try:
        cases = load_dataset(args.dataset)
        if args.session_id:
            selected = set(args.session_id)
            missing = selected - {case["session_id"] for case in cases}
            if missing:
                raise ValueError(f"Unknown Session IDs: {sorted(missing)}")
            cases = [case for case in cases if case["session_id"] in selected]
        if args.limit:
            cases = cases[: args.limit]
    except (OSError, ValueError, KeyError, TypeError) as exc:
        parser.error(str(exc))
    if args.output.resolve().is_relative_to(args.dataset.resolve().parent):
        parser.error("Report output must be outside the dataset directory")
    counts = Counter(label["label"] for case in cases for label in case["labels"])
    print(
        f"[FEEDBACK_EVAL] sessions={len(cases)} trials={args.trials} "
        f"evaluations={len(cases) * args.trials} labels={sum(counts.values()) * args.trials} "
        f"classes_per_trial={dict(counts)}",
        flush=True,
    )
    if args.dry_run:
        for case in cases:
            print(case["session_id"])
        return 0
    try:
        config = OpenVikingConfigSingleton.initialize(config_path=args.config)
        vlm = config.vlm.get_vlm_instance()
    except (OSError, ValueError) as exc:
        parser.error(f"Cannot initialize model configuration: {exc}")
    try:
        report = await run_dataset(
            cases,
            vlm,
            args.output,
            args.concurrency,
            config.default_account,
            trials=args.trials,
            thinking=args.thinking,
        )
    finally:
        config.vlm.close()
    print(
        f"accuracy: {report['accuracy']:.2%} ({report['correct_labels']}/{report['evaluated_labels']})  avg_tokens={report['avg_tokens']:,.1f}  errors={report['error_evaluations']}"
    )
    for label, row in report["per_class"].items():
        print(f"{label}: {row['correct']}/{row['count']}")
    print(f"report: {args.output.resolve()}")
    return int(
        report["error_evaluations"] > 0 or report["correct_labels"] != report["total_labels"]
    )


def main() -> None:
    try:
        code = asyncio.run(main_async())
    except KeyboardInterrupt:
        code = 130
    raise SystemExit(code)


if __name__ == "__main__":
    main()
