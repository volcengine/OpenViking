"""Trigger information for the Dashboard export of model calls."""

from __future__ import annotations

from contextlib import contextmanager
from contextvars import ContextVar
from typing import Iterator

from openviking.telemetry import get_ingestion_source_type

from .fact_context import event_context

_source_type: ContextVar[str | None] = ContextVar("dashboard_token_source_type", default=None)
_task_sources = frozenset(
    {"session_commit", "add_resource", "add_skill", "content_write", "reindex", "compile"}
)
_semantic_sources = {
    "content_write": "content_write",
    "reindex": "reindex",
    "skill_ingest": "add_skill",
}


@contextmanager
def bind_dashboard_token_source_type(source_type: str | None) -> Iterator[None]:
    token = _source_type.set(source_type)
    try:
        yield
    finally:
        _source_type.reset(token)


def get_dashboard_token_source_type(
    task_type: str | None = None, *, generation_trigger: str | None = None
) -> str | None:
    source_type = _source_type.get()
    if source_type:
        return source_type
    if task_type is None:
        task_type = event_context("embedding.call").get("task_type")
    if task_type == "admin_reindex":
        return "reindex"
    if isinstance(task_type, str) and task_type in _task_sources:
        return task_type
    return _semantic_sources.get(generation_trigger) if generation_trigger else None


def get_model_source_type(task_type: str | None = None) -> str:
    """Resolve model-call sources in the Dashboard export's existing order."""
    return get_ingestion_source_type() or get_dashboard_token_source_type(task_type) or "unknown"


def _usage_purpose(name, payload):
    purpose = payload.get("usage_purpose")
    if name in {"understanding_call", "understanding_parse_usage"}:
        if isinstance(purpose, str) and purpose.strip() not in {"", "unknown", "other"}:
            return purpose
        source_type = payload.get("source_type")
        if isinstance(source_type, str):
            source_type = source_type.strip()
        if not isinstance(source_type, str) or source_type in {"", "unknown", "other"}:
            return "other"
        return {
            "session_commit": "memory_extract",
            "add_resource": "resource_parse",
            "document": "resource_parse",
            "repository": "resource_parse",
        }.get(source_type, source_type)
    if isinstance(purpose, str) and purpose.strip() and purpose != "unknown":
        return purpose
    source_type = payload["source_type"]
    if source_type in {"semantic_search", "skill_search"}:
        return "search_query"
    if name == "embedding_call":
        return {
            "session_commit": "memory",
            "add_skill": "skill",
            "add_resource": "resource",
            "content_write": "resource",
        }.get(source_type, "unknown")
    if name == "vlm_call":
        return {
            "session_commit": "memory_extract",
            "add_resource": "resource_parse",
            "content_write": "resource_parse",
            "document": "resource_parse",
            "repository": "resource_parse",
            "compile": "compile",
            "add_skill": "other",
        }.get(source_type, "unknown")
    return "unknown"
