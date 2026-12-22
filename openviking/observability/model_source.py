# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Resolve the initiating operation for work that may cross a queue boundary."""

from openviking.core.model_context import current_model_source

_task_sources = frozenset(
    {"session_commit", "add_resource", "add_skill", "content_write", "reindex", "compile"}
)
_semantic_sources = {
    "content_write": "content_write",
    "reindex": "reindex",
    "skill_ingest": "add_skill",
}


def get_model_source(
    task_type: str | None = None, *, generation_trigger: str | None = None
) -> str | None:
    source_type = current_model_source()
    if source_type:
        return source_type
    if task_type is None:
        # A missing observation must not prevent task delivery or retries.
        try:
            from .reporting.fact_context import event_context

            task_type = event_context("embedding.call").get("task_type")
        except Exception:
            task_type = None
    if task_type == "admin_reindex":
        return "reindex"
    if isinstance(task_type, str) and task_type in _task_sources:
        return task_type
    return (
        _semantic_sources.get(generation_trigger) if isinstance(generation_trigger, str) else None
    )
