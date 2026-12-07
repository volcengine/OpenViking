"""Dashboard reporting uses the configuration loaded from ov.conf."""

import asyncio
import json
import os
import stat
from unittest.mock import Mock

import pytest

from openviking.config.config_file import preview_config_file
from openviking.observability.events import try_publish_event
from openviking.observability.reporting import runtime
from openviking.observability.reporting.reporter import KafkaEventReporter
from openviking.server.config import EventReportingConfig, load_server_config
from openviking_cli.utils.config.open_viking_config import OpenVikingConfigSingleton


@pytest.fixture
def reporting_ov_conf(tmp_path, monkeypatch):
    monkeypatch.setenv("NACOS_CONFIG_FILE", str(tmp_path / "missing.json"))
    monkeypatch.setenv("NACOS_SERVER_ADDR", "http://127.0.0.1:1")
    monkeypatch.setenv("OV_REPORTING_TEST_FRAGMENT", 'replacement-with-"quotes"')
    monkeypatch.setenv("OV_REPORTING_TEST_PORT", "1944")
    monkeypatch.setenv("OV_REPORTING_TEST_MODEL_KEY", "business-key")
    reporting = {
        "enabled": True,
        "kafka": {
            "bootstrap_servers": "broker:9092",
            "topic": "metric-log",
            "security_protocol": "SASL_SSL",
            "username": "kafka-user",
            "password": "literal-${OV_REPORTING_TEST_FRAGMENT}",
        },
        "file_log": {"path": str(tmp_path / "private" / "logs" / "metric.log")},
        "telemetry": {
            "enabled": True,
            "queue_capacity": 32,
            "deployment": {"account_id": "cloud", "resource_id": "library", "region": "test"},
        },
    }
    content = json.dumps(
        {
            "server": {
                "port": "UNQUOTED_PORT",
                "observability": {"reporting": reporting},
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
    return path, content, reporting


@pytest.mark.asyncio
async def test_reporting_routes_events_from_ov_conf(reporting_ov_conf, monkeypatch, tmp_path):
    path, content, reporting = reporting_ov_conf
    log_path = tmp_path / "private" / "logs" / "metric.log"
    producer = Mock()
    create_kafka = Mock(side_effect=lambda config: KafkaEventReporter(config, producer=producer))
    monkeypatch.setattr(runtime, "KafkaEventReporter", create_kafka)
    request = {"method": "GET", "route": "/health", "status": 200}

    config = load_server_config(str(path))
    assert config.port == 1944
    try:
        assert await runtime.start_reporting(config.observability.reporting) is not None
        try_publish_event("http.request", request)
    finally:
        await runtime.stop_reporting()
    assert not log_path.exists()

    # Empty Kafka configuration selects the JSONL output on the next start.
    path.write_text(content.replace(json.dumps(reporting["kafka"]), "{}", 1), encoding="utf-8")
    config = load_server_config(str(path))
    try:
        reporter = await runtime.start_reporting(config.observability.reporting)
        assert reporter is not None
        try_publish_event("http.request", request)
        await asyncio.to_thread(reporter.flush)
        reporter._handler.rolloverAt = 0
        try_publish_event("http.request", {**request, "route": "/ready"})
    finally:
        await runtime.stop_reporting()

    create_kafka.assert_called_once_with(
        {key: reporting[key] for key in ("kafka", "file_log", "telemetry")}
    )
    producer.send.assert_called_once()
    kafka_event = json.loads(producer.send.call_args.kwargs["value"])
    (rotated_log,) = log_path.parent.glob("metric.log.*")
    before, after = [json.loads(log.read_text(encoding="utf-8")) for log in (rotated_log, log_path)]
    assert [event["http_route"] for event in (kafka_event, before, after)] == [
        "/health",
        "/health",
        "/ready",
    ]
    for event in (kafka_event, before, after):
        assert (event["event_name"], event["account_id"], event["resource_id"]) == (
            "http_request",
            "cloud",
            "library",
        )
    if os.name == "posix":
        assert stat.S_IMODE(log_path.parent.parent.stat().st_mode) == 0o700
        assert stat.S_IMODE(log_path.parent.stat().st_mode) == 0o700
        assert stat.S_IMODE(log_path.stat().st_mode) == 0o600
        assert stat.S_IMODE(rotated_log.stat().st_mode) == 0o600


def test_config_readers_preserve_literal_credentials(reporting_ov_conf, monkeypatch):
    path, content, _ = reporting_ov_conf
    for field in ("_instance", "_config_file", "_config_file_revision", "_config_file_content"):
        monkeypatch.setattr(
            OpenVikingConfigSingleton, field, getattr(OpenVikingConfigSingleton, field)
        )
    config = OpenVikingConfigSingleton.initialize(config_path=str(path))
    assert config.vlm.api_key == "business-key"
    assert preview_config_file(content)["content"] == content


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "settings",
    [EventReportingConfig(telemetry={"enabled": True}), EventReportingConfig(enabled=True)],
)
async def test_reporting_requires_both_enable_switches(settings, monkeypatch):
    create_reporter = Mock()
    monkeypatch.setattr(runtime, "KafkaEventReporter", create_reporter)

    assert await runtime.start_reporting(settings) is None
    create_reporter.assert_not_called()
