# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Collect additive model usage for one execution, independently of telemetry."""

import logging
from collections.abc import Iterable
from contextlib import contextmanager
from contextvars import ContextVar
from threading import Lock
from typing import Any

from openviking.observability.events import (
    ObservabilityEvent,
    register_event_subscriber,
    unregister_event_subscriber,
)
from openviking.observability.provider_usage import understanding_total_tokens

logger = logging.getLogger(__name__)

UsageRows = list[dict[str, Any]]
_DETAIL_COUNTERS = ("prompt_cached", "completion_reasoning")
_COUNTERS = ("input", "output", "total", *_DETAIL_COUNTERS, "missing_calls")
_SUBSCRIBER_NAME = "task_usage"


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
    total = understanding_total_tokens(response)
    if total is None:
        logger.warning("Task token usage unavailable source=understanding")
    collector.record_understanding(
        response_id,
        {
            "source": "understanding",
            "response_id": response_id,
            **({"total": total} if total is not None else {"missing_calls": 1}),
        },
    )


def register_task_usage_subscriber() -> None:
    """Install the process-wide callback; all mutable state belongs to the bound collector."""
    register_event_subscriber(_SUBSCRIBER_NAME, _collect_model_usage)


def unregister_task_usage_subscriber() -> None:
    unregister_event_subscriber(_SUBSCRIBER_NAME)


def _collect_model_usage(event: ObservabilityEvent) -> None:
    collector = _current_usage.get()
    if collector is None:
        return
    name = event.event_name
    if name not in {"vlm.call", "vlm.usage_missing", "embedding.call", "embedding.usage_missing"}:
        return

    payload = event.payload
    source = "llm" if name.startswith("vlm.") else "embedding"
    facts = payload.get("provider_usage") or {}
    input_tokens = payload.get("prompt_tokens")
    output_tokens = payload.get("completion_tokens")
    if source == "embedding":
        # The top-level input can be an estimate. Only count provider measurements.
        input_tokens = facts.get("input")
        if not _valid_count(input_tokens):
            output_tokens = None
    if name.endswith(".usage_missing"):
        input_tokens = output_tokens = None
    elif payload.get("error_code", "OK") != "OK" and not (
        _valid_count(input_tokens) or _valid_count(output_tokens)
    ):
        # Failed attempts without usage did not enter the direct Work accounting path.
        return

    metrics = {}
    for key, value in (
        ("input", input_tokens),
        ("output", output_tokens),
        ("prompt_cached", payload.get("prompt_cached_tokens")),
        ("completion_reasoning", payload.get("completion_reasoning_tokens")),
    ):
        if _valid_count(value):
            metrics[key] = value
    if "input" in metrics and ("output" in metrics or source == "embedding"):
        metrics["total"] = metrics["input"] + metrics.get("output", 0)
    else:
        metrics["missing_calls"] = 1
        if source == "llm" or not _valid_count(payload.get("prompt_tokens")):
            # An estimate is expected for some embedding backends.
            logger.warning("Task token usage unavailable source=%s", source)
    from openviking.telemetry.context import get_current_telemetry_stage

    stage = get_current_telemetry_stage() or ("vlm" if source == "llm" else "")
    collector.record(
        source,
        payload.get("provider") or "unknown",
        facts.get("usage_model") or "unknown",
        metrics,
        stage=stage,
    )


def _add(target, item):
    for key in _COUNTERS:
        if key in item and (key not in _DETAIL_COUNTERS or item[key] > 0):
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
        totals = {key: row[key] for key in fields if key in row}
        _add(result.setdefault(source, {}), totals)
        for key in ("total", "missing_calls"):
            if key in totals:
                result[key] = result.get(key, 0) + totals[key]
        return totals

    for key in sorted(rows):
        source = key[0]
        row = rows[key]
        model_usage = {"model": row["model"], **add_totals(source, row)}
        result[source].setdefault("by_model", []).append(model_usage)
    for row in understanding.values():
        add_totals("understanding", row)
    return result
