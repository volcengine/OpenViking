"""Trigger information for the Dashboard export of model calls."""

from __future__ import annotations

from contextlib import contextmanager
from contextvars import ContextVar
from typing import Any, Iterator, Mapping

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


def _known_source(value: Any) -> str | None:
    if isinstance(value, str):
        value = value.strip()
        if value and value not in {"unknown", "other"}:
            return value
    return None


def get_understanding_usage_source(
    fields: Mapping[str, Any],
    *,
    fallback_source: str | None = None,
    use_ambient_context: bool = True,
) -> str:
    """Prefer an actual task or source over the enclosing resource operation."""
    source = _known_source(fields.get("task_type")) or _known_source(fields.get("source_type"))
    if source is None and use_ambient_context:
        source = _known_source(get_dashboard_token_source_type()) or _known_source(
            get_ingestion_source_type()
        )
    return (
        source
        or _known_source(fields.get("usage_purpose"))
        or _known_source(fallback_source)
        or "other"
    )


def get_understanding_usage_purpose(
    fields: Mapping[str, Any], *, use_ambient_context: bool = True
) -> str:
    """Keep a resolved purpose; infer it only if the producer has not set it."""
    purpose = fields.get("usage_purpose")
    if isinstance(purpose, str):
        if _known_source(purpose):
            return purpose
        if purpose.strip() == "other":
            # A producer's fallback may be refined by recorded fields, but a
            # later exporter's unrelated context is not evidence of its purpose.
            use_ambient_context = False
    source = get_understanding_usage_source(fields, use_ambient_context=use_ambient_context)
    return {
        "add_resource": "resource_parse",
        "document": "resource_parse",
        "repository": "resource_parse",
        "session_commit": "memory_extract",
    }.get(source, source)
