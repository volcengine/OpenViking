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
from openviking.server.config import load_server_config
from openviking_cli.utils.config.open_viking_config import OpenVikingConfigSingleton


@pytest.fixture
def reporting_ov_conf(tmp_path, monkeypatch):
    monkeypatch.setenv("NACOS_CONFIG_FILE", str(tmp_path / "missing.json"))
    monkeypatch.setenv("NACOS_SERVER_ADDR", "http://127.0.0.1:1")
    monkeypatch.setenv("OV_REPORTING_TEST_PORT", "1944")
    monkeypatch.setenv("OV_REPORTING_TEST_MODEL_KEY", "business-key")
    content = json.dumps(
        {
            "metric_tracking_logs": {"enabled": True},
            "openviking_store": {
                "file_log_path": str(tmp_path / "private" / "logs" / "metric.log")
            },
            "server": {
                "port": "UNQUOTED_PORT",
                "observability": {
                    "reporting": {
                        "file_log": {
                            "path": str(tmp_path / "legacy.log"),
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
    request = {"method": "GET", "route": "/health", "status": 200}
    config = load_server_config(str(path))
    assert config.port == 1944
    try:
        reporter = await runtime.start_reporting(config.observability.reporting)
        assert reporter is not None
        assert reporter.queue.maxsize == 32
        assert reporter._handler.interval == 7200
        try_publish_event("http.request", request)
        await asyncio.to_thread(reporter.flush)
        reporter._handler.rolloverAt = 0
        try_publish_event("http.request", {**request, "route": "/ready"})
        try_publish_event("file_mutation", {"uri": "viking://resources/file.md"})
    finally:
        await runtime.stop_reporting()

    (rotated_log,) = log_path.parent.glob("metric.log.*")
    before = json.loads(rotated_log.read_text(encoding="utf-8"))
    after, file_event = [
        json.loads(line) for line in log_path.read_text(encoding="utf-8").splitlines()
    ]
    assert [event["http_route"] for event in (before, after)] == ["/health", "/ready"]
    for event in (before, after):
        assert (event["event_name"], event["account_id"], event["resource_id"]) == (
            "http_request",
            "cloud",
            "library",
        )
    assert file_event["event_name"] == "file_mutation"
    assert file_event["collection_version"] == "enterprise"
    assert not (tmp_path / "legacy.log").exists()
    if os.name == "posix":
        assert stat.S_IMODE(log_path.parent.parent.stat().st_mode) == 0o700
        assert stat.S_IMODE(log_path.parent.stat().st_mode) == 0o700
        assert stat.S_IMODE(log_path.stat().st_mode) == 0o600
        assert stat.S_IMODE(rotated_log.stat().st_mode) == 0o600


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
@pytest.mark.parametrize("tracking", [None, {"enabled": False}, {"enabled": True}])
async def test_reporting_only_uses_new_switch_and_file_path(tmp_path, tracking, monkeypatch):
    create_reporter = Mock()
    monkeypatch.setattr(runtime, "FileEventReporter", create_reporter)
    data = {
        "server": {
            "observability": {
                "reporting": {
                    "enabled": True,
                    "file_log": {"path": str(tmp_path / "legacy.log")},
                    "telemetry": {"enabled": True},
                },
            },
        },
        "openviking_store": {
            "file_log_path": str(tmp_path / "dashboard.jsonl") if not tracking else [],
        },
    }
    if tracking is not None:
        data["metric_tracking_logs"] = tracking
    path = tmp_path / "ov.conf"
    path.write_text(json.dumps(data), encoding="utf-8")

    settings = load_server_config(str(path)).observability.reporting
    assert await runtime.start_reporting(settings) is None
    create_reporter.assert_not_called()


@pytest.mark.asyncio
async def test_reporting_file_initialization_failure_stays_local(reporting_ov_conf, monkeypatch):
    path, _ = reporting_ov_conf
    monkeypatch.setattr(runtime, "FileEventReporter", Mock(side_effect=OSError("read-only volume")))
    settings = load_server_config(str(path)).observability.reporting

    assert await runtime.start_reporting(settings) is None
    assert not runtime.is_reporting_enabled()
