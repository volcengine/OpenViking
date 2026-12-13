#!/usr/bin/env python3
"""Evaluate real DAG slot-fill decisions without recall, rollout, or memory writes."""

from __future__ import annotations

import argparse
import asyncio
import copy
import hashlib
import json
from collections import Counter
from datetime import datetime
from pathlib import Path
from typing import Any

from openviking.models.jev import JevClient
from openviking.service.experience_dag_decider import (
    ExperienceDagDecider,
    _answer_value,
    _build_questions,
    _unit_score,
)
from openviking.session.memory.experience.dag import (
    Dag,
    DagInstance,
    EnumValueSchema,
    GeneralNode,
    IntValueSchema,
    StateProbe,
    TellAgent,
)
from openviking_cli.utils.config.agent_evolution_config import DagDeciderConfig

ROOT = Path(__file__).resolve().parents[1]
DEFAULT_DATASET = ROOT / "benchmark/jev_slot_fill_eval/cases.jsonl"


def _load_eval_dag(raw: dict[str, Any]) -> Dag:
    """Load an SMT-LIB 2.6 Dag or project a historical snapshot's GeneralNodes for slot-fill eval."""
    if isinstance(raw.get("smt_source"), str) and raw["smt_source"].strip():
        dag = Dag.model_validate(raw)
        dag.validate_graph()
        return dag
    nodes: dict[int, GeneralNode] = {}
    for key, node in (raw.get("nodes") or {}).items():
        if not isinstance(node, dict):
            continue
        if node.get("node_type") in {"AllOfNode", "AnyOfNode"}:
            continue
        nid = int(node.get("id", key))
        nodes[nid] = GeneralNode(
            id=nid,
            predecessors=[],
            slot_name=node["slot_name"],
            slot_provider=node["slot_provider"],
            value_schema=node.get("value_schema") or {"type": "boolean"},
        )
    return Dag(applicability=str(raw.get("applicability") or ""), nodes=nodes)


def fingerprint(value: Any) -> str:
    raw = json.dumps(
        value, ensure_ascii=False, sort_keys=True, separators=(",", ":"), allow_nan=False
    )
    return hashlib.sha256(raw.encode()).hexdigest()


def load_dataset(path: Path) -> list[dict]:
    path = path.resolve()
    cases, seen = [], set()
    for line in path.read_text().splitlines():
        if not line.strip():
            continue
        case = json.loads(line)
        case_id = case["id"]
        if not isinstance(case_id, str) or not case_id or case_id in seen:
            raise ValueError(f"Invalid or duplicate case ID: {case_id}")
        seen.add(case_id)
        source = (path.parent / case["input_file"]).resolve()
        if not source.is_relative_to(path.parent / "inputs"):
            raise ValueError(f"Input outside dataset inputs: {source}")
        data = json.loads(source.read_text())
        if fingerprint(data) != case["input_sha256"]:
            raise ValueError(f"Input fingerprint mismatch: {case_id}")
        if set(data) != {"experience_uri", "dag", "state"}:
            raise ValueError(f"Unexpected input fields: {case_id}")
        if not isinstance(data["state"], list) or not data["state"]:
            raise ValueError(f"Empty/non-message state: {case_id}")
        snapshot_path = (path.parent / case["source"]["snapshot_file"]).resolve()
        if not snapshot_path.is_relative_to(path.parent / "snapshots"):
            raise ValueError(f"Snapshot outside dataset: {case_id}")
        snapshot = json.loads(snapshot_path.read_text())
        if fingerprint(snapshot) != case["source"]["snapshot_sha256"]:
            raise ValueError(f"Snapshot fingerprint mismatch: {case_id}")
        if snapshot["dag"] != data["dag"] or snapshot["experience_uri"] != data["experience_uri"]:
            raise ValueError(f"DAG differs from historical snapshot: {case_id}")
        dag = _load_eval_dag(data["dag"])
        nodes = {n.slot_name: n for n in dag.nodes.values()}
        annotated = set()
        if not case["labels"]:
            raise ValueError(f"No labels: {case_id}")
        for label in case["labels"]:
            name, expected = label["slot_name"], label["expected"]
            node = nodes.get(name)
            if (
                name in annotated
                or not isinstance(node, GeneralNode)
                or isinstance(node.slot_provider, (TellAgent, StateProbe))
            ):
                raise ValueError(f"Invalid/duplicate/non-information slot: {case_id}/{name}")
            annotated.add(name)
            valid = expected is None
            if isinstance(node.value_schema, EnumValueSchema):
                valid |= isinstance(expected, str) and expected in node.value_schema.choices
            elif isinstance(node.value_schema, IntValueSchema):
                valid |= type(expected) is int
            else:
                valid |= type(expected) is bool
            if not valid:
                raise ValueError(f"Invalid GT type/value: {case_id}/{name}")
        if not isinstance(case["observed_slot_values"], dict):
            raise ValueError(f"Missing historical result: {case_id}")
        if fingerprint(case["observed_slot_values"]) != case["source"]["observed_values_sha256"]:
            raise ValueError(f"Historical result fingerprint mismatch: {case_id}")
        cases.append({**case, "input": data})
    if not cases:
        raise ValueError("Empty dataset")
    return cases


class RecordingEvaluator:
    def __init__(self, delegate: Any):
        self.delegate = delegate
        self.request: dict | None = None
        self.answers: dict | None = None

    async def evaluate(self, **kwargs: Any) -> dict:
        self.request = copy.deepcopy(kwargs)
        self.answers = await self.delegate.evaluate(**kwargs)
        return self.answers


def answer_error(answer: Any, target: Any) -> str | None:
    if not isinstance(answer, dict) or answer.get("type") != target.question_type:
        return "wrong answer type"
    if target.question_type == "noul":
        return None if _unit_score(answer.get("noul")) is not None else "invalid noul"
    if target.question_type == "int":
        return None if type(answer.get("value")) is int else "invalid int"
    if _unit_score(answer.get("confidence")) is None:
        return "invalid choice confidence"
    if answer.get("choice") not in (*target.choices, "__unknown__"):
        return "undeclared choice"
    return None


def check_labels(case: dict, values: dict, *, error: str | None = None, slot_errors=None) -> list:
    slot_errors = slot_errors or {}
    checks = []
    for label in case["labels"]:
        name, expected = label["slot_name"], label["expected"]
        predicted = values.get(name)
        failure = error or slot_errors.get(name)
        checks.append(
            {
                "slot_name": name,
                "expected": expected,
                "predicted": predicted,
                "error": failure,
                "correct": not failure
                and type(predicted) is type(expected)
                and predicted == expected,
            }
        )
    return checks


async def evaluate_case(case: dict, evaluator: Any, config: DagDeciderConfig) -> dict:
    """Use current production prompts and thresholds, but do not grade relevance selection."""
    recorder = RecordingEvaluator(evaluator)
    data = case["input"]
    instance = DagInstance(
        experience_uri=data["experience_uri"], dag=_load_eval_dag(data["dag"])
    )
    values, errors, error = {}, {}, None
    try:
        # Keep the same relevance question in the batch as semantic search. Its score/selection
        # is not a slot-fill label; parse information answers before relevance filtering below.
        await ExperienceDagDecider(evaluator=recorder, config=config).decide(
            [instance], state=copy.deepcopy(data["state"]), select_limit=1
        )
        _, targets = _build_questions([instance])
        answers = recorder.answers
        if not isinstance(answers, dict):
            raise ValueError("answers must be an object")
        unexpected = set(answers) - set(recorder.request["questions"])
        if unexpected:
            raise ValueError(f"Undefined question IDs: {sorted(unexpected)}")
        for question_id, target in targets.items():
            if question_id not in answers:
                continue  # A genuinely omitted answer is unknown, not false.
            if problem := answer_error(answers[question_id], target):
                errors[target.slot_name] = problem
                continue
            value = _answer_value(answers[question_id], target, config)
            if value is not None:
                values[target.slot_name] = value
    except Exception as exc:
        error = f"{type(exc).__name__}: {exc}"
    return {
        "id": case["id"],
        "error": error,
        "slot_errors": errors,
        "slot_values": values,
        "checks": check_labels(case, values, error=error, slot_errors=errors),
        "request": recorder.request,
        "answers": recorder.answers,
    }


def label_class(value: Any) -> str:
    if value is None:
        return "unknown"
    if type(value) is bool:
        return "true" if value else "false"
    if type(value) is int:
        return "int"
    return "enum"


def report_for(results: list[dict], *, mode: str, total: int, model: str | None) -> dict:
    checks = [c for row in results for c in row["checks"]]
    counts = Counter(label_class(c["expected"]) for c in checks)
    correct = Counter(label_class(c["expected"]) for c in checks if c["correct"])
    return {
        "state": "complete" if len(results) == total else "partial",
        "mode": mode,
        "model": model,
        "completed_evaluations": len(results),
        "total_evaluations": total,
        "correct_slots": sum(correct.values()),
        "evaluated_slots": len(checks),
        "slot_accuracy": sum(correct.values()) / len(checks) if checks else None,
        "passed_evaluations": sum(all(c["correct"] for c in row["checks"]) for row in results),
        "error_evaluations": sum(
            bool(row.get("error") or row.get("slot_errors")) for row in results
        ),
        "macro_slot_accuracy": sum(correct[k] / v for k, v in counts.items()) / len(counts)
        if counts
        else None,
        "confusion": dict(
            Counter(
                f"{label_class(c['expected'])}->{('error' if c['error'] else label_class(c['predicted']))}"
                for c in checks
            )
        ),
        "per_class": {
            label: {"correct": correct[label], "total": count, "accuracy": correct[label] / count}
            for label, count in counts.items()
        },
        "results": results,
    }


def positive_int(value: str) -> int:
    result = int(value)
    if result < 1:
        raise argparse.ArgumentTypeError("must be positive")
    return result


async def main_async(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--dataset", type=Path, default=DEFAULT_DATASET)
    parser.add_argument("--config", help="ov.conf path; never modified")
    parser.add_argument("--case-id", action="append", help="exact dataset case ID; repeatable")
    parser.add_argument("--limit", type=positive_int)
    parser.add_argument("--trials", type=positive_int, default=1)
    parser.add_argument("--concurrency", type=positive_int, default=4)
    parser.add_argument(
        "--dry-run", action="store_true", help="validate/list data, no model/config load"
    )
    parser.add_argument(
        "--historical", action="store_true", help="score saved historical slot values; no model"
    )
    parser.add_argument(
        "--output",
        type=Path,
        default=ROOT
        / "result/jev_slot_fill_eval"
        / datetime.now().strftime("%Y%m%d_%H%M%S_%f")
        / "report.json",
    )
    args = parser.parse_args(argv)
    try:
        cases = load_dataset(args.dataset)
        if args.case_id:
            unknown = set(args.case_id) - {c["id"] for c in cases}
            if unknown:
                raise ValueError(f"Unknown cases: {sorted(unknown)}")
            cases = [c for c in cases if c["id"] in args.case_id]
        if args.limit:
            cases = cases[: args.limit]
        if args.historical and args.trials != 1:
            raise ValueError("Historical results are fixed; do not multiply them into extra trials")
    except (ValueError, KeyError, OSError, TypeError) as exc:
        parser.error(str(exc))
    if args.output.resolve().is_relative_to(args.dataset.resolve().parent):
        parser.error("Report must be outside the dataset directory")
    if args.output.exists():
        parser.error("Report already exists; use a new output path")
    if args.dry_run:
        print(
            json.dumps(
                {
                    "cases": len(cases),
                    "labels_per_trial": sum(len(c["labels"]) for c in cases),
                    "trials": args.trials,
                    "ids": [c["id"] for c in cases],
                },
                ensure_ascii=False,
            )
        )
        return 0
    evaluator, config, model = None, None, None
    if not args.historical:
        from openviking_cli.utils.config.open_viking_config import OpenVikingConfigSingleton

        try:
            cfg = OpenVikingConfigSingleton.initialize(config_path=args.config)
            if cfg.jev is None:
                parser.error("JEV is not configured; supply --config with a jev section")
            evaluator = JevClient(cfg.jev)
            config = cfg.agent_evolution.dag_decider or DagDeciderConfig()
            model = cfg.jev.model
        except (OSError, ValueError) as exc:
            parser.error(f"Cannot initialize JEV configuration ({type(exc).__name__})")
    results = []
    mode = "historical_observed_values" if args.historical else "current_jev_slot_fill"
    total = len(cases) * args.trials
    semaphore = asyncio.Semaphore(args.concurrency)
    args.output.parent.mkdir(parents=True, exist_ok=True)

    async def one(case: dict, trial: int) -> None:
        async with semaphore:
            if args.historical:
                values = case["observed_slot_values"]
                row = {
                    "id": case["id"],
                    "slot_values": values,
                    "checks": check_labels(case, values),
                    "error": None,
                }
            else:
                row = await evaluate_case(case, evaluator, config)
            row["trial"] = trial
            row["category"] = case.get("category")
            row["input_sha256"] = case["input_sha256"]
            results.append(row)
            report = report_for(results, mode=mode, total=total, model=model)
            temporary = args.output.with_suffix(".tmp")
            temporary.write_text(json.dumps(report, ensure_ascii=False, indent=2))
            temporary.replace(args.output)
            print(
                f"[{len(results)}/{total}] {case['id']} trial={trial} slots="
                f"{sum(c['correct'] for c in row['checks'])}/{len(row['checks'])}",
                flush=True,
            )

    await asyncio.gather(
        *(one(case, trial) for trial in range(1, args.trials + 1) for case in cases)
    )
    final = report_for(results, mode=mode, total=total, model=model)
    print(
        f"{mode}: macro_accuracy={final['macro_slot_accuracy']:.2%} "
        f"slot_accuracy={final['slot_accuracy']:.2%} "
        f"({final['correct_slots']}/{final['evaluated_slots']}) errors={final['error_evaluations']}"
    )
    print(f"Report: {args.output}")
    return 0 if not final["error_evaluations"] else 1


if __name__ == "__main__":
    raise SystemExit(asyncio.run(main_async()))
