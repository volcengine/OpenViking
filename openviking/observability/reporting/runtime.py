"""Shared event-bus adapter. Raw OV identities are mapped only at the exporter."""

from __future__ import annotations

import asyncio
import hashlib
import logging
import os
import uuid
from pathlib import Path

from openviking.observability.events import (
    build_event,
    register_event_subscriber,
    unregister_event_subscriber,
)
from openviking.telemetry import get_ingestion_source_type

from .config import load_configuration
from .file_reporter import FileEventReporter
from .token_sources import get_dashboard_token_source_type

logger = logging.getLogger(__name__)
_reporter = None
_execution_reporter = None
_EXECUTION_SUBSCRIBER = "execution_reporting"
_reporting_subscriber = None
_SUBSCRIBER = "remote_event_reporting"
_NAMES = {
    "http.request": "http_request",
    "vlm.call": "vlm_call",
    "embedding.call": "embedding_call",
}
_FIELDS = frozenset(
    "task_id source_task_ids task_type mode uri old_uri skill_uri operation change_type registration_source is_dir is_new_file scope output_role visibility_scope owner_user_id context_type level memory_type memory_group template_id peer_id source_type usage_purpose cost_bearer status created_at updated_at model_name provider prompt_tokens completion_tokens error_code role first_contributor_user_id".split()
)

_REGISTRY_EVENTS = {"space_change", "membership_change"}
_HTTP_TASK_TYPES = {"add_resource", "content_write", "add_skill", "session_commit", "compile"}


def needs_execution_id(name):
    return _execution_reporter is not None and name in {
        "vlm.call",
        "embedding.call",
        "vlm.usage_missing",
        "embedding.usage_missing",
    }


def is_reporting_enabled():
    return _reporter is not None


def report_understanding_usage(response_id: str, response: dict) -> None:
    """Send finalized usage to Dashboard from the response the importer already read."""
    subscriber = _reporting_subscriber
    if subscriber is None:
        return
    usage = response.get("usage")
    if not isinstance(usage, dict) or usage.get("status") != "complete":
        return
    tokens = usage.get("total_tokens")
    updated_at = response.get("updated_at")
    if type(tokens) is not int or not 0 <= tokens <= 2**63 - 1:
        return
    if type(updated_at) is not int or not 0 < updated_at <= (2**63 - 1) // 1000:
        return
    try:
        # Use the Dashboard subscriber directly to keep usage out of audit and monitoring.
        name = "understanding_parse_usage"
        identity = f"{name}|{response_id}"
        subscriber(
            build_event(
                name,
                {
                    "event_id": "evt_" + hashlib.sha256(identity.encode()).hexdigest(),
                    "response_id": response_id,
                    "total_tokens": tokens,
                    "timestamp": updated_at * 1000,
                    "provider": "understanding_api",
                    "usage_purpose": "resource_parse",
                },
            )
        )
    except Exception:
        logger.info("Dashboard Understanding usage could not be reported")


def _is_dashboard_http_task(fields):
    task_id = fields.get("task_id")
    return (
        isinstance(task_id, str) and bool(task_id) and fields.get("task_type") in _HTTP_TASK_TYPES
    )


def make_subscriber(reporter, config, *, execution=False):
    deployment = config.get("telemetry", {}).get("deployment", {})
    collection_version = deployment.get("collection_version")

    def subscriber(event):
        name = _NAMES.get(event.event_name, event.event_name)
        if execution:
            name = {
                "vlm.usage_missing": "vlm_call",
                "embedding.usage_missing": "embedding_call",
            }.get(name, name)
            if name not in {"vlm_call", "embedding_call"}:
                return
        if name not in _REGISTRY_EVENTS and name not in {
            "http_request",
            "vlm_call",
            "embedding_call",
            "understanding_call",
            "understanding_parse_usage",
            "task_terminal",
            "file_mutation",
            "skill_mutation",
            "file_index_move",
            "public_asset_attribution",
        }:
            return
        source = event.payload
        tasks = None
        http_status = None
        if name == "http_request":
            if source.get("method") in {"GET", "HEAD", "OPTIONS"}:
                return
            http_status = int(source.get("status", 0))
            if not 200 <= http_status <= 399:
                return
            request_tasks = source.get("metric_tasks")
            if request_tasks:
                tasks = [task for task in request_tasks if _is_dashboard_http_task(task)]
                if not tasks:
                    return
            elif not _is_dashboard_http_task(source):
                return
        payload = {key: source[key] for key in _FIELDS if key in source}
        payload.update(
            schema_version="1.0",
            event_name=name,
            log_source="ov",
            timestamp=int(event.timestamp.timestamp() * 1000),
            account_id=deployment.get("account_id") or os.getenv("OV_METRICS_ACCOUNT_ID"),
            resource_id=deployment.get("resource_id") or os.getenv("OV_RESOURCE_ID"),
            region=deployment.get("region") or os.getenv("OV_REGION"),
            ov_account_id=event.account_id,
            ov_user_id=event.user_id,
            request_id=event.request_id,
        )
        if (
            name in {"file_mutation", "skill_mutation", "file_index_move"}
            and isinstance(collection_version, str)
            and collection_version
        ):
            payload["collection_version"] = collection_version
        if http_status is not None:
            payload.update(
                http_method=source.get("method"),
                http_route=source.get("route"),
                http_status_code=http_status,
                duration_ms=float(source.get("duration_seconds", 0)) * 1000,
            )
        elif "duration_seconds" in source:
            payload["duration_ms"] = float(source["duration_seconds"]) * 1000
        # Keep the original event id on retransmission. Task terminal ids are deterministic.
        payload["event_id"] = source.get("event_id") or "evt_" + uuid.uuid4().hex
        if name == "understanding_parse_usage":
            if not event.account_id or not event.user_id:
                return
            payload.update(
                response_id=source["response_id"],
                total_tokens=source["total_tokens"],
                timestamp=source["timestamp"],
            )
        elif name == "task_terminal" and source.get("task_id"):
            identity = "|".join(
                str(payload.get(k) or "")
                for k in (
                    "account_id",
                    "resource_id",
                    "ov_account_id",
                    "task_id",
                    "status",
                    "updated_at",
                )
            )
            payload["event_id"] = "evt_" + hashlib.sha256(identity.encode()).hexdigest()
            payload["timestamp"] = int(source.get("updated_at") or payload["timestamp"])
        elif name == "file_mutation" and source.get("operation") == "compile_commit":
            payload["timestamp"] = int(source.get("updated_at") or payload["timestamp"])
        if name in {"vlm_call", "embedding_call", "understanding_call"}:
            source_type = payload.get("source_type")
            if not isinstance(source_type, str) or not source_type.strip():
                payload["source_type"] = (
                    get_ingestion_source_type()
                    or get_dashboard_token_source_type(source.get("task_type"))
                    or "unknown"
                )
            payload["usage_purpose"] = _usage_purpose(name, payload)
            payload["call_count"] = 1
        if execution:
            if source.get("execution_context_failed"):
                # The event bus isolates and counts subscriber failures. Never
                # attribute an execution using a potentially unrelated caller.
                raise ValueError("missing execution attribution")
            if source.get("usage_missing"):
                payload["prompt_tokens"] = payload["completion_tokens"] = None
            _execution_usage(payload, source)
            payload["schema_version"] = "2.0"
            payload["event_name"] = "model_execution_usage"
        if name in {"vlm_call", "embedding_call"} and payload.get("cost_bearer") not in (
            "ov",
            "customer",
            "unknown",
        ):
            payload["cost_bearer"] = "unknown"
        if tasks:
            for task in tasks:
                task_event_id = (
                    "evt_"
                    + hashlib.sha256(
                        (payload["event_id"] + "|" + task["task_id"]).encode()
                    ).hexdigest()
                )
                reporter.report({**payload, **task, "event_id": task_event_id})
        else:
            reporter.report(payload)

    return subscriber


def _execution_usage(payload, source):
    """One fact per provider invocation, including failures that consumed tokens."""
    embedding = payload["event_name"] == "embedding_call"
    inputs = payload.get("prompt_tokens")
    outputs = payload.get("completion_tokens")

    # Keep each known component independently. Absence of a provider measurement
    # is distinct from an explicit 0, including on failed calls.
    def component(value):
        if value is None:
            return "missing"
        return "complete" if type(value) is int and 0 <= value < 2**53 else "invalid"

    input_status = component(inputs)
    output_status = "not_applicable" if embedding else component(outputs)
    if input_status != "complete":
        payload["prompt_tokens"] = None
    if not embedding and output_status != "complete":
        payload["completion_tokens"] = None
    valid = input_status == "complete" and (embedding or output_status == "complete")
    payload.update(
        execution_namespace="ov",
        execution_id=source.get("attempt_id") or payload["event_id"],
        execution_id_source="attempt" if source.get("attempt_id") else "event",
        usage_revision=1,
        scene="embedding" if embedding else "knowledge_memory",
        input_status=input_status,
        output_status=output_status,
        usage_status="complete" if valid else "missing",
        channel=source.get("channel", "unknown"),
    )
    if source.get("model_id"):
        payload["model_id"] = source["model_id"]
        payload["model_id_source"] = source.get("model_id_source", "unknown")
    purpose = source.get("execution_purpose")
    if purpose:
        payload["usage_purpose"] = purpose
    payload["purpose_source"] = (
        "call_site"
        if purpose
        else ("unknown" if payload["usage_purpose"] == "unknown" else "inferred")
    )
    system_task = source.get("execution_system_task")
    if system_task:
        payload["system_task"] = system_task
    # Account-bound embedding clients can outlive the request context. Use their
    # owner on every outcome, without attaching another space's member to it.
    if embedding and (owner := source.get("execution_account_id")):
        payload["ov_account_id"] = owner
    if embedding and source.get("execution_skip_member"):
        payload["ov_user_id"] = None
    payload["actor_type"] = (
        "system" if system_task else ("user" if payload.get("ov_user_id") else "unknown")
    )
    if not payload.get("account_id") or not payload.get("resource_id"):
        payload["scope_type"] = "unknown"
    elif payload.get("ov_account_id"):
        payload["scope_type"] = "space"
    elif system_task:
        payload["scope_type"] = "library_system"
        payload["ov_user_id"] = None
    else:
        payload["scope_type"] = "unknown"
    payload["model_id_status"] = "reported" if payload.get("model_id") else "missing"
    code = payload.get("error_code")
    if source.get("execution_failed"):
        payload["execution_status"] = "failed"
    else:
        payload["execution_status"] = (
            "success" if code == "OK" else ("failed" if code and code != "unknown" else "unknown")
        )
    # Compile-triggered extraction is an OV subcall, never a managed main execution.
    if not embedding and payload["usage_purpose"] == "compile":
        payload["usage_purpose"] = "compile_subcall"
    if embedding:
        payload["cache_status"] = "not_applicable"
    else:
        cached = source.get("cached_input_tokens")
        if type(cached) is int and input_status == "complete" and 0 <= cached <= inputs:
            payload.update(cached_input_tokens=cached, cache_status="complete")
        else:
            payload["cache_status"] = "missing" if cached is None else "invalid"


def _usage_purpose(name, payload):
    purpose = payload.get("usage_purpose")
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


async def _start_execution_reporting(settings):
    """Use a separate bounded writer. Sharing the collector requires explicit opt-in."""
    global _execution_reporter
    section = settings.telemetry.get("execution", {})
    if not isinstance(section, dict) or section.get("enabled") is not True:
        return
    path = section.get("path")
    legacy = settings.file_log.get("path")

    def resolved(value):
        return Path(os.path.expandvars(value.strip())).expanduser().resolve()

    if not isinstance(path, str) or not path.strip():
        raise ValueError("execution reporting requires a path")
    reuse = section.get("reuse_metric_ingest") is True
    if reuse:
        if not settings.enabled or not legacy or path != legacy:
            raise ValueError("reuse requires the active collector path")
    elif legacy:
        target, original = resolved(path), resolved(legacy)
        if target == original or (
            target.exists() and original.exists() and target.samefile(original)
        ):
            raise ValueError("execution reporting requires a separate file")
    config = {
        # The process-safe rotating handler coordinates both writers. Keep
        # rotation, permissions and retention identical, but never share queues.
        "file_log": dict(settings.file_log) if reuse else {"path": path},
        "telemetry": {
            "queue_capacity": section.get("queue_capacity", 1024),
            "deployment": settings.telemetry.get("deployment", {}),
        },
    }
    reporter = await asyncio.to_thread(FileEventReporter, config)
    try:
        register_event_subscriber(
            _EXECUTION_SUBSCRIBER, make_subscriber(reporter, config, execution=True)
        )
    except Exception:
        await asyncio.to_thread(reporter.close)
        raise
    _execution_reporter = reporter


async def start_reporting(settings):
    global _reporter, _reporting_subscriber
    try:
        await _start_execution_reporting(settings)
    except Exception:
        logger.error("Execution reporting disabled: check file isolation and queue settings")
    if not settings.enabled:
        return None
    path = settings.file_log.get("path")
    if not isinstance(path, str) or not path.strip():
        logger.error("Dashboard reporting requires server.observability.reporting.file_log.path")
        return None
    try:
        config = load_configuration(settings)
        reporter = await asyncio.to_thread(FileEventReporter, config)
        subscriber = make_subscriber(reporter, config)
        register_event_subscriber(_SUBSCRIBER, subscriber)
        _reporter = reporter
        _reporting_subscriber = subscriber
        return reporter
    except Exception:
        # Credentials and raw connection exceptions must not reach public logs.
        logger.error("Remote reporting initialization failed; business service remains available")
        return None


async def _close_reporter(reporter, label):
    if reporter is None:
        return
    try:
        await asyncio.to_thread(reporter.close)
    except Exception:
        logger.error("%s reporting shutdown did not finish flushing", label)


async def stop_reporting():
    global _reporter, _reporting_subscriber, _execution_reporter
    if _execution_reporter is not None:
        unregister_event_subscriber(_EXECUTION_SUBSCRIBER)
    _reporting_subscriber = None
    unregister_event_subscriber(_SUBSCRIBER)
    reporter, _reporter = _reporter, None
    execution, _execution_reporter = _execution_reporter, None
    # Both writers begin draining immediately, even if one filesystem is slow.
    await asyncio.gather(
        _close_reporter(reporter, "Remote"), _close_reporter(execution, "Execution")
    )
