# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Collect additive model usage for one execution, independently of telemetry."""

from collections.abc import Iterable
from contextlib import contextmanager
from contextvars import ContextVar
from threading import Lock
from typing import Any

UsageRows = list[dict[str, Any]]
_COUNTERS = ("input", "output", "total", "prompt_cached", "completion_reasoning", "missing_calls")


class UsageCollector:
    def __init__(self) -> None:
        self._rows: dict[tuple[str, str, str, str], dict[str, Any]] = {}
        self._understanding: dict[str, dict[str, Any]] = {}
        self._lock = Lock()

    def record(self, source, provider, model, metrics, *, stage="") -> None:
        key = (source, provider, model, stage)
        with self._lock:
            row = self._rows.setdefault(
                key, {"source": source, "provider": provider, "model": model}
            )
            if stage:
                row["stage"] = stage
            _add(row, metrics)

    def snapshot(self) -> UsageRows:
        with self._lock:
            return [row.copy() for row in (*self._rows.values(), *self._understanding.values())]

    def record_understanding(self, response_id: str, row: dict[str, Any]) -> None:
        with self._lock:
            _keep_measured(self._understanding, response_id, row)


_current_usage: ContextVar[UsageCollector | None] = ContextVar("task_model_usage", default=None)


@contextmanager
def bind_usage(collector: UsageCollector | None):
    token = _current_usage.set(collector)
    try:
        yield
    finally:
        _current_usage.reset(token)


def merge_prepared_usage(rows: UsageRows) -> None:
    """Attach pre-enqueue parsing usage to the Work that owns the prepared input."""
    collector = _current_usage.get()
    if collector is None:
        return
    for row in rows:
        if row["source"] == "understanding":
            collector.record_understanding(row["response_id"], row)
        else:
            collector.record(
                row["source"], row["provider"], row["model"], row, stage=row.get("stage", "")
            )


def _valid_count(value):
    return type(value) is int and value >= 0


def _keep_measured(rows, response_id, row):
    previous = rows.get(response_id)
    if previous is None or ("total" in row and "total" not in previous):
        rows[response_id] = row


def record_understanding_usage(response_id: str, response: dict) -> None:
    collector = _current_usage.get()
    if collector is None:
        return
    usage = response.get("usage")
    total = (
        usage.get("total_tokens")
        if isinstance(usage, dict) and usage.get("status") == "complete"
        else None
    )
    collector.record_understanding(
        response_id,
        {
            "source": "understanding",
            "response_id": response_id,
            **({"total": total} if _valid_count(total) else {"missing_calls": 1}),
        },
    )


def record_model_usage(
    source, provider, facts, input_tokens, output_tokens, *, cached=None, reasoning=None
):
    collector = _current_usage.get()
    if collector is None:
        return
    metrics = {}
    for key, value in (
        ("input", input_tokens),
        ("output", output_tokens),
        ("prompt_cached", cached),
        ("completion_reasoning", reasoning),
    ):
        if _valid_count(value):
            metrics[key] = value
    if "input" in metrics and ("output" in metrics or source == "embedding"):
        metrics["total"] = metrics["input"] + metrics.get("output", 0)
    else:
        metrics["missing_calls"] = 1
    from openviking.telemetry.context import get_current_telemetry_stage

    stage = get_current_telemetry_stage() or ("vlm" if source == "llm" else "")
    collector.record(
        source, provider, (facts or {}).get("usage_model") or "unknown", metrics, stage=stage
    )


def _add(target, item):
    for key in _COUNTERS:
        if key in item:
            target[key] = target.get(key, 0) + item[key]


def summarize_usage(work_rows: Iterable[dict[str, Any]]) -> dict[str, Any] | None:
    rows: dict[tuple[str, str], dict] = {}
    stages: dict[str, dict] = {}
    understanding: dict[str, dict[str, Any]] = {}

    def merge(row):
        key = row["source"], row["model"]
        bucket = rows.setdefault(key, {"model": key[1]})
        _add(bucket, row)
        if stage := row.get("stage"):
            source = row["source"]
            fields = _COUNTERS if source == "llm" else ("total",)
            for field in fields:
                if field != "missing_calls" and row.get(field, 0) > 0:
                    output = stages.setdefault(stage, {}).setdefault(source, {})
                    output[field] = output.get(field, 0) + row[field]

    for row in work_rows:
        if row["source"] == "understanding":
            _keep_measured(understanding, row["response_id"], row)
        else:
            merge(row)
    if not rows and not understanding:
        return None
    result: dict[str, Any] = {}
    if stages:
        result["stages"] = stages

    def add_totals(source, row):
        fields = _COUNTERS if source == "llm" else ("total", "missing_calls")
        _add(result.setdefault(source, {}), {key: row[key] for key in fields if key in row})
        for key in ("total", "missing_calls"):
            if key in row:
                result[key] = result.get(key, 0) + row[key]

    for key in sorted(rows):
        source = key[0]
        row = rows[key]
        add_totals(source, row)
        model_usage = (
            {name: value for name, value in row.items() if name not in ("input", "output")}
            if source == "embedding"
            else row
        )
        result[source].setdefault("by_model", []).append(model_usage)
    for row in understanding.values():
        add_totals("understanding", row)
    return result
