"""Dashboard reporting uses the configuration loaded from ov.conf."""

import asyncio
import hashlib
import json
import os
import stat
import subprocess
import sys
from textwrap import dedent
from types import SimpleNamespace
from unittest.mock import Mock

import pytest

from openviking.config.config_file import preview_config_file
from openviking.observability.events import ObservabilityEvent, build_event, try_publish_event
from openviking.observability.reporting import runtime
from openviking.observability.reporting.fact_context import bind_understanding_context
from openviking.observability.reporting.token_sources import bind_dashboard_token_source_type
from openviking.server.config import load_server_config
from openviking.service.task.work_index import bind_task_context
from openviking.telemetry import bind_ingestion_source_type
from openviking_cli.utils.config.open_viking_config import (
    OpenVikingConfig,
    OpenVikingConfigSingleton,
)


@pytest.fixture
def reporting_ov_conf(tmp_path, monkeypatch):
    monkeypatch.setenv("NACOS_CONFIG_FILE", str(tmp_path / "missing.json"))
    monkeypatch.setenv("NACOS_SERVER_ADDR", "http://127.0.0.1:1")
    monkeypatch.setenv("OV_REPORTING_TEST_PORT", "1944")
    monkeypatch.setenv("OV_REPORTING_TEST_MODEL_KEY", "business-key")
    content = json.dumps(
        {
            "server": {
                "port": "UNQUOTED_PORT",
                "observability": {
                    "reporting": {
                        "enabled": True,
                        "file_log": {
                            "path": str(tmp_path / "private" / "logs" / "metric.log"),
                            "rotation_interval_hours": 2,
                        },
                        "telemetry": {
                            "queue_capacity": 32,
                            "deployment": {
                                "account_id": "cloud",
                                "resource_id": "library",
                                "region": "test",
                                "collection_version": "enterprise",
                            },
                        },
                    },
                },
            },
            "storage": {"workspace": str(tmp_path / "data")},
            "vlm": {
                "provider": "openai",
                "model": "gpt-4o",
                "api_key": "${OV_REPORTING_TEST_MODEL_KEY}",
            },
        }
    ).replace('"UNQUOTED_PORT"', "${OV_REPORTING_TEST_PORT}")
    path = tmp_path / "ov.conf"
    path.write_text(content, encoding="utf-8")
    return path, content


@pytest.mark.asyncio
async def test_reporting_routes_events_to_jsonl_from_ov_conf(reporting_ov_conf, tmp_path):
    path, _ = reporting_ov_conf
    log_path = tmp_path / "private" / "logs" / "metric.log"
    request = {"method": "POST", "status": "202"}
    config = load_server_config(str(path))
    assert config.port == 1944
    try:
        reporter = await runtime.start_reporting(config.observability.reporting)
        assert reporter is not None
        assert reporter.queue.maxsize == 32
        assert reporter._handler.interval == 7200
        try_publish_event("http.request", {"method": "GET", "route": "/health", "status": 200})
        try_publish_event(
            "http.request",
            {
                **request,
                "route": "/api/v1/resources",
                "task_type": "add_resource",
                "task_id": "add",
            },
        )
        await asyncio.to_thread(reporter.flush)
        reporter._handler.rolloverAt = 0
        try_publish_event(
            "http.request", {"method": "POST", "route": "/api/v1/search/find", "status": 200}
        )
        try_publish_event(
            "http.request",
            {
                **request,
                "route": "/api/v1/content/write",
                "request_id": "write-request",
                "metric_tasks": [
                    {"task_type": "content_write", "task_id": "write", "mode": "create"}
                ],
            },
        )
        try_publish_event("file_mutation", {"uri": "viking://resources/file.md"})
    finally:
        await runtime.stop_reporting()

    (rotated_log,) = log_path.parent.glob("metric.log.*")
    before = json.loads(rotated_log.read_text(encoding="utf-8"))
    after, file_event = [
        json.loads(line) for line in log_path.read_text(encoding="utf-8").splitlines()
    ]
    assert (before["http_route"], before["task_id"]) == ("/api/v1/resources", "add")
    assert (after["http_route"], after["task_id"]) == ("/api/v1/content/write", "write")
    assert (after["request_id"], after["mode"]) == ("write-request", "create")
    for event in (before, after):
        assert (event["event_name"], event["account_id"], event["resource_id"]) == (
            "http_request",
            "cloud",
            "library",
        )
    assert file_event["event_name"] == "file_mutation"
    assert file_event["collection_version"] == "enterprise"
    if os.name == "posix":
        assert stat.S_IMODE(log_path.parent.parent.stat().st_mode) == 0o700
        assert stat.S_IMODE(log_path.parent.stat().st_mode) == 0o700
        assert stat.S_IMODE(log_path.stat().st_mode) == 0o600
        assert stat.S_IMODE(rotated_log.stat().st_mode) == 0o600


@pytest.mark.parametrize(
    ("usage", "expected"),
    [
        (None, None),
        ({"status": "unavailable", "total_tokens": None}, None),
        ({"status": "complete", "total_tokens": -1}, None),
        ({"status": "complete", "total_tokens": True}, None),
        ({"status": "complete", "total_tokens": 0}, 0),
    ],
)
def test_understanding_usage_preserves_zero_and_skips_unknown(monkeypatch, usage, expected):
    subscriber = Mock()
    monkeypatch.setattr(runtime, "_reporting_subscriber", subscriber)
    runtime.report_understanding_usage("response", {"usage": usage, "updated_at": 1796745600})
    if expected is None:
        subscriber.assert_not_called()
    else:
        subscriber.assert_called_once()
        assert subscriber.call_args.args[0].payload["total_tokens"] == expected


@pytest.mark.parametrize(
    ("task_type", "ingestion_source", "dashboard_source", "expected"),
    [
        ("add_resource", None, None, "resource_parse"),
        ("content_write", None, None, "content_write"),
        ("connector_import", None, None, "connector_import"),
        ("session_commit", "document", None, "memory_extract"),
        ("compile", "document", None, "compile"),
        ("rule_compile", None, None, "rule_compile"),
        ("add_skill", None, None, "add_skill"),
        ("admin_reindex", None, None, "admin_reindex"),
        ("", "document", None, "resource_parse"),
        ("", "repository", None, "resource_parse"),
        ("", "document", "session_commit", "memory_extract"),
        ("", None, "semantic_search", "semantic_search"),
        ("unknown", "document", None, "resource_parse"),
        ("unknown", None, None, "other"),
        ("", None, None, "other"),
    ],
)
def test_understanding_usage_reports_purpose_without_changing_usage(
    monkeypatch, task_type, ingestion_source, dashboard_source, expected
):
    reporter = Mock()
    subscriber = runtime.make_subscriber(
        reporter,
        {
            "telemetry": {
                "deployment": {"account_id": "cloud", "resource_id": "library", "region": "test"}
            }
        },
    )
    monkeypatch.setattr(runtime, "_reporting_subscriber", subscriber)
    response = {"usage": {"status": "complete", "total_tokens": 6584}, "updated_at": 1796745600}

    with (
        bind_task_context("task-1", "space", "member", task_type=task_type),
        bind_ingestion_source_type(ingestion_source),
        bind_dashboard_token_source_type(dashboard_source),
    ):
        runtime.report_understanding_usage("response-1", response)
        runtime.report_understanding_usage("response-1", response)
        subscriber(build_event("understanding_call", {"provider": "understanding_api"}))

    usage, replay, submission = [call.args[0] for call in reporter.report.call_args_list]
    assert usage["usage_purpose"] == expected
    assert submission["usage_purpose"] == expected
    assert replay == usage
    assert usage["event_name"] == "understanding_parse_usage"
    assert (
        usage["event_id"]
        == "evt_" + hashlib.sha256(b"understanding_parse_usage|response-1").hexdigest()
    )
    assert usage["response_id"] == "response-1"
    assert usage["total_tokens"] == 6584
    assert usage["timestamp"] == 1796745600000
    assert (usage["ov_account_id"], usage["ov_user_id"], usage["task_id"]) == (
        "space",
        "member",
        "task-1",
    )
    assert "call_count" not in usage


@pytest.mark.parametrize(
    ("dashboard_source", "ingestion_source", "expected_source", "expected_purpose"),
    [
        ("session_commit", "document", "session_commit", "memory_extract"),
        (None, "connector_import", "connector_import", "connector_import"),
        ("unknown", "repository", "repository", "resource_parse"),
        (None, None, "add_resource", "resource_parse"),
    ],
)
def test_understanding_resource_context_is_fallback_for_actual_source(
    monkeypatch, dashboard_source, ingestion_source, expected_source, expected_purpose
):
    reporter = Mock()
    subscriber = runtime.make_subscriber(reporter, {})
    monkeypatch.setattr(runtime, "_reporting_subscriber", subscriber)
    ctx = SimpleNamespace(account_id="space", user=SimpleNamespace(user_id="member"))
    with (
        bind_understanding_context(ctx, source_type="add_resource"),
        bind_dashboard_token_source_type(dashboard_source),
        bind_ingestion_source_type(ingestion_source),
    ):
        runtime.report_understanding_usage(
            "response-1",
            {"usage": {"status": "complete", "total_tokens": 42}, "updated_at": 1796745600},
        )
        subscriber(build_event("understanding_call", {"provider": "understanding_api"}))

    for report in reporter.report.call_args_list:
        event = report.args[0]
        assert event["source_type"] == expected_source
        assert event["usage_purpose"] == expected_purpose
        assert (event["ov_account_id"], event["ov_user_id"]) == ("space", "member")
    assert reporter.report.call_count == 2


@pytest.mark.parametrize(
    ("task_owner", "source_type", "expected_purpose", "expected_task_id"),
    [
        ("space", "add_resource", "memory_extract", "commit-1"),
        ("old-space", "add_resource", "resource_parse", None),
        ("old-space", "other", "other", None),
    ],
)
def test_understanding_context_uses_only_matching_task_ownership(
    monkeypatch, task_owner, source_type, expected_purpose, expected_task_id
):
    reporter = Mock()
    subscriber = runtime.make_subscriber(reporter, {})
    monkeypatch.setattr(runtime, "_reporting_subscriber", subscriber)
    ctx = SimpleNamespace(account_id="space", user=SimpleNamespace(user_id="member"))
    with (
        bind_task_context("commit-1", task_owner, "member", task_type="session_commit"),
        bind_dashboard_token_source_type("session_commit"),
        bind_understanding_context(ctx, source_type=source_type),
    ):
        runtime.report_understanding_usage(
            "response-1",
            {"usage": {"status": "complete", "total_tokens": 42}, "updated_at": 1796745600},
        )
        subscriber(build_event("understanding_call", {"provider": "understanding_api"}))

    assert reporter.report.call_count == 2
    for report in reporter.report.call_args_list:
        event = report.args[0]
        assert (event["ov_account_id"], event["ov_user_id"]) == ("space", "member")
        assert event["usage_purpose"] == expected_purpose
        assert event.get("task_id") == expected_task_id


@pytest.mark.parametrize("event_name", ["understanding_call", "understanding_parse_usage"])
@pytest.mark.parametrize(
    ("purpose", "source_type", "expected"),
    [
        ("memory_extract", "document", "memory_extract"),
        ("resource_parse", "session_commit", "resource_parse"),
        ("connector_import", "document", "connector_import"),
        ("other", None, "other"),
        ("other", "document", "resource_parse"),
        ("unknown", "document", "resource_parse"),
        ("", "document", "resource_parse"),
        (None, "document", "resource_parse"),
    ],
)
def test_understanding_export_preserves_explicit_purpose(
    event_name, purpose, source_type, expected
):
    reporter = Mock()
    subscriber = runtime.make_subscriber(reporter, {})
    fields: dict[str, object] = {
        "provider": "understanding_api",
        "account_id": "space",
        "user_id": "member",
        "usage_purpose": purpose,
        "source_type": source_type,
    }
    if event_name == "understanding_parse_usage":
        fields.update(response_id="response-1", total_tokens=42, timestamp=1796745600000)
    event = build_event(event_name, fields)

    with bind_dashboard_token_source_type("session_commit"):
        subscriber(event)

    assert reporter.report.call_args.args[0]["usage_purpose"] == expected


@pytest.mark.parametrize("event_name", ["understanding_call", "understanding_parse_usage"])
def test_understanding_export_preserves_purpose_after_context_changes(event_name):
    reporter = Mock()
    subscriber = runtime.make_subscriber(reporter, {})
    fields: dict[str, object] = {
        "provider": "understanding_api",
        "account_id": "space",
        "user_id": "member",
    }
    if event_name == "understanding_parse_usage":
        fields.update(response_id="response-1", total_tokens=42, timestamp=1796745600000)
    with bind_dashboard_token_source_type("session_commit"):
        event = build_event(event_name, fields)
    assert event.payload["usage_purpose"] == "memory_extract"

    with bind_dashboard_token_source_type("document"):
        subscriber(event)

    assert reporter.report.call_args.args[0]["usage_purpose"] == "memory_extract"


def test_understanding_usage_reporter_failure_stays_local(monkeypatch):
    subscriber = Mock(side_effect=RuntimeError("writer unavailable"))
    monkeypatch.setattr(runtime, "_reporting_subscriber", subscriber)
    runtime.report_understanding_usage(
        "response",
        {"usage": {"status": "complete", "total_tokens": 6584}, "updated_at": 1796745600},
    )
    subscriber.assert_called_once()


def test_dashboard_http_reports_only_accepted_phase_one_tasks():
    reporter = Mock()
    subscriber = runtime.make_subscriber(reporter, {})
    task_types = ("add_resource", "content_write", "add_skill", "session_commit", "compile")
    tasks = [{"task_type": name, "task_id": f"task-{name}"} for name in task_types]
    tasks.extend(
        [{"task_type": "backup", "task_id": "backup"}, {"task_type": "compile", "task_id": ""}]
    )
    request = {"method": "POST", "metric_tasks": tasks, "event_id": "batch"}

    subscriber(ObservabilityEvent("http.request", {**request, "status": 400}))
    subscriber(ObservabilityEvent("http.request", {**tasks[0], "method": "GET", "status": 200}))
    subscriber(
        ObservabilityEvent("http.request", {**request, "status": 202, "metric_tasks": tasks[-2:]})
    )
    reporter.report.assert_not_called()

    subscriber(ObservabilityEvent("http.request", {**request, "status": 202}, request_id="request"))
    reports = [call.args[0] for call in reporter.report.call_args_list]
    assert [event["task_type"] for event in reports] == list(task_types)
    assert [event["task_id"] for event in reports] == [f"task-{name}" for name in task_types]
    assert all(
        event["request_id"] == "request" and event["http_status_code"] == 202 for event in reports
    )
    assert len({event["event_id"] for event in reports}) == len(task_types)


def test_reporting_process_exits_when_file_writer_stalls(tmp_path):
    script = dedent(
        """
        import sys
        from threading import Event

        from openviking.observability.reporting.file_reporter import FileEventReporter

        reporter = FileEventReporter({"file_log": {"path": sys.argv[1]}})
        started = Event()
        stalled = Event()

        def blocked_emit(record):
            started.set()
            stalled.wait()

        reporter._handler.emit = blocked_emit
        assert reporter.report({"event_name": "file_mutation"})
        assert started.wait(5), "writer did not enter emit"
        try:
            reporter.close(timeout=0.05)
        except TimeoutError:
            pass
        else:
            raise AssertionError("reporter did not observe the blocked writer")
        """
    )
    result = subprocess.run(
        [sys.executable, "-c", script, str(tmp_path / "dashboard.jsonl")],
        capture_output=True,
        text=True,
        timeout=12,
    )
    assert result.returncode == 0, result.stderr


def test_config_readers_preserve_literal_credentials(reporting_ov_conf, monkeypatch):
    path, content = reporting_ov_conf
    for field in ("_instance", "_config_file", "_config_file_revision", "_config_file_content"):
        monkeypatch.setattr(
            OpenVikingConfigSingleton, field, getattr(OpenVikingConfigSingleton, field)
        )
    config = OpenVikingConfigSingleton.initialize(config_path=str(path))
    assert config.vlm.api_key == "business-key"
    assert preview_config_file(content)["content"] == content


@pytest.mark.asyncio
@pytest.mark.parametrize(("enabled", "valid_path"), [(None, True), (False, True), (True, False)])
async def test_invalid_or_disabled_reporting_config_stays_local(
    tmp_path, enabled, valid_path, monkeypatch
):
    create_reporter = Mock()
    monkeypatch.setattr(runtime, "FileEventReporter", create_reporter)
    data = {
        "server": {
            "observability": {
                "reporting": {
                    "enabled": enabled,
                    "file_log": {"path": str(tmp_path / "dashboard.jsonl") if valid_path else []},
                },
            },
        },
    }
    path = tmp_path / "ov.conf"
    path.write_text(json.dumps(data), encoding="utf-8")

    settings = load_server_config(str(path)).observability.reporting
    assert await runtime.start_reporting(settings) is None
    create_reporter.assert_not_called()


def test_top_level_reporting_fields_are_ignored(tmp_path, monkeypatch):
    path = tmp_path / "ov.conf"
    data = {
        "storage": {"workspace": str(tmp_path / "data")},
        "metric_tracking_logs": {"enabled": True},
        "openviking_store": {"file_log_path": str(tmp_path / "legacy.jsonl")},
    }
    path.write_text(json.dumps(data), encoding="utf-8")

    settings = load_server_config(str(path)).observability.reporting
    assert not settings.enabled
    assert settings.file_log == {}

    config_logger = Mock()
    monkeypatch.setattr(f"{OpenVikingConfig.__module__}._get_config_logger", lambda: config_logger)
    OpenVikingConfig.from_dict(data)
    config_logger.info.assert_called_once_with(
        "unknown configuration fields ignored skipped=%d", 2, extra={"degraded": True}
    )


@pytest.mark.parametrize("event_name", ["vlm.call", "embedding.call"])
def test_model_billing_ownership_comes_from_the_call(event_name, monkeypatch):
    monkeypatch.setenv("OV_MODEL_COST_BEARER", "ov")
    config = {
        "telemetry": {
            "deployment": {"model_cost_bearer": "ov"},
            "model_cost_bearers": [
                {"provider": "openai", "model_name": "test", "cost_bearer": "customer"}
            ],
        },
    }
    reporter = Mock()
    subscriber = runtime.make_subscriber(reporter, config)
    call = {"provider": "openai", "model_name": "test"}
    subscriber(ObservabilityEvent(event_name, call))
    subscriber(ObservabilityEvent(event_name, {**call, "cost_bearer": "customer"}))
    assert [call.args[0]["cost_bearer"] for call in reporter.report.call_args_list] == [
        "unknown",
        "customer",
    ]


@pytest.mark.asyncio
async def test_reporting_file_initialization_failure_stays_local(reporting_ov_conf, monkeypatch):
    path, _ = reporting_ov_conf
    monkeypatch.setattr(runtime, "FileEventReporter", Mock(side_effect=OSError("read-only volume")))
    settings = load_server_config(str(path)).observability.reporting

    assert await runtime.start_reporting(settings) is None
    assert not runtime.is_reporting_enabled()
