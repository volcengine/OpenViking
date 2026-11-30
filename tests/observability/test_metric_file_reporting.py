"""Select the configured event export and verify local delivery."""

import asyncio
import json
import os
import stat
import subprocess
import sys
from pathlib import Path
from queue import Full
from threading import Event
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest

from openviking.observability.events import get_event_bus, try_publish_event
from openviking.observability.reporting import facts, runtime
from openviking.observability.reporting.file_reporter import FileEventReporter
from openviking.server.api_keys.key_mgr import APIKeyManager
from openviking.server.config import EventReportingConfig
from openviking.storage.viking_fs._ops import _OpsMixin


@pytest.mark.asyncio
async def test_file_reporting_preserves_events_without_kafka(tmp_path, monkeypatch):
    path = tmp_path / "metric_logs" / "metric.log"
    kafka_factory = Mock(side_effect=AssertionError("file output must not connect to Kafka"))
    monkeypatch.setattr(runtime, "KafkaEventReporter", kafka_factory)
    settings = EventReportingConfig(
        enabled=True,
        file_log={"path": str(path), "rotation_interval_hours": 1, "backup_count": 24},
        telemetry={
            "enabled": True,
            "deployment": {"account_id": "cloud", "resource_id": "library", "region": "local"},
        },
    )
    try:
        reporter = await runtime.start_reporting(settings)
        assert isinstance(reporter, FileEventReporter)
        try_publish_event("http.request", {"method": "GET", "route": "/health", "status": 200})
    finally:
        await runtime.stop_reporting()
    rows = [json.loads(line) for line in path.read_text().splitlines()]
    assert len(rows) == 1
    assert rows[0]["event_name"] == "http_request"
    assert rows[0]["account_id"] == "cloud"
    assert rows[0]["resource_id"] == "library"
    assert rows[0]["log_source"] == "ov"
    assert isinstance(rows[0]["timestamp"], int)
    assert rows[0]["event_id"]
    kafka_factory.assert_not_called()


@pytest.mark.asyncio
async def test_explicit_kafka_takes_precedence_over_file_reporting(tmp_path, monkeypatch):
    kafka_reporter = Mock()
    kafka_factory = Mock(return_value=kafka_reporter)
    file_factory = Mock(side_effect=AssertionError("configured Kafka is the only output"))
    monkeypatch.setattr(runtime, "KafkaEventReporter", kafka_factory)
    monkeypatch.setattr(runtime, "FileEventReporter", file_factory)
    settings = EventReportingConfig(
        enabled=True,
        kafka={"bootstrap_servers": "broker:9092", "topic": "metric-log"},
        file_log={"path": str(tmp_path / "metric.log")},
        telemetry={"enabled": True},
    )
    try:
        assert await runtime.start_reporting(settings) is kafka_reporter
        try_publish_event("http.request", {"method": "GET", "route": "/health", "status": 200})
        kafka_reporter.report.assert_called_once()
    finally:
        await runtime.stop_reporting()
    kafka_factory.assert_called_once()
    file_factory.assert_not_called()


def test_file_reporting_keeps_json_types_and_escapes_newlines(tmp_path):
    path = tmp_path / "metric.log"
    reporter = FileEventReporter({"file_log": {"path": str(path)}})
    event = {
        "event_id": "stable",
        "source_type": "create_collection",
        "prompt_tokens": None,
        "completion_tokens": 0,
        "request_id": "request",
        "uri": "文件\n第二行",
    }
    assert reporter.report(event)
    reporter.close()
    assert len(path.read_text().splitlines()) == 1
    assert json.loads(path.read_text()) == event
    assert not reporter.report(event)


def test_file_reporting_rollover_preserves_all_events(tmp_path):
    path = tmp_path / "metric.log"
    reporter = FileEventReporter({"file_log": {"path": str(path)}})
    assert reporter.report({"event_id": "before"})
    reporter.flush()
    reporter._handler.rolloverAt = 0
    assert reporter.report({"event_id": "after"})
    reporter.close()
    ids = [
        json.loads(line)["event_id"]
        for file in tmp_path.glob("metric.log*")
        for line in file.read_text().splitlines()
    ]
    assert sorted(ids) == ["after", "before"]


@pytest.mark.skipif(os.name != "posix", reason="POSIX permission bits")
@pytest.mark.parametrize("mask", [0o022, 0o000])
@pytest.mark.parametrize(
    ("settings", "directory_mode", "file_mode"),
    [
        ({}, 0o700, 0o600),
        ({"directory_mode": "0750", "file_mode": "0640"}, 0o750, 0o640),
    ],
)
def test_file_reporting_permissions_at_creation_and_rollover(
    tmp_path, mask, settings, directory_mode, file_mode
):
    # Isolate umask from pytest and any writer threads in the parent process.
    script = """
import json
import os
import stat
import sys
from pathlib import Path
from openviking.observability.reporting.file_reporter import FileEventReporter

path = Path(sys.argv[1])
mask, directory_mode, file_mode = map(int, sys.argv[2:5])
settings = json.loads(sys.argv[5])
os.umask(mask)
original_fchmod = os.fchmod
created_modes = []

def check_creation_mode(descriptor, mode):
    actual = stat.S_IMODE(os.fstat(descriptor).st_mode)
    assert actual == file_mode & ~mask, (actual, file_mode, mask)
    created_modes.append(actual)
    original_fchmod(descriptor, mode)

os.fchmod = check_creation_mode
reporter = FileEventReporter({"file_log": {"path": str(path), **settings}})
try:
    assert reporter.report({"event_id": "before"})
    reporter.flush()
    assert stat.S_IMODE(path.stat().st_mode) == file_mode
    reporter._handler.rolloverAt = 0
    assert reporter.report({"event_id": "after"})
finally:
    reporter.close()

logs = sorted(path.parent.glob("metric.log*"))
assert len(logs) == 2
assert len(created_modes) >= 2
assert all(stat.S_IMODE(p.stat().st_mode) == file_mode for p in logs)
assert stat.S_IMODE(path.parent.stat().st_mode) == directory_mode & ~mask
assert stat.S_IMODE(path.parent.parent.stat().st_mode) == directory_mode & ~mask
assert stat.S_IMODE((path.parent / ".metric.log.lock").stat().st_mode) == 0o600
assert sorted(json.loads(line)["event_id"] for p in logs for line in p.read_text().splitlines()) == ["after", "before"]
assert os.umask(mask) == mask
"""
    result = subprocess.run(
        [
            sys.executable,
            "-c",
            script,
            str(tmp_path / "new" / "nested" / "metric.log"),
            str(mask),
            str(directory_mode),
            str(file_mode),
            json.dumps(settings),
        ],
        cwd=Path(__file__).resolve().parents[2],
        capture_output=True,
        text=True,
        timeout=60,
    )
    assert result.returncode == 0, result.stdout + result.stderr


@pytest.mark.skipif(os.name != "posix", reason="POSIX permission bits")
def test_file_reporting_restricts_existing_log_without_changing_shared_parent(tmp_path):
    tmp_path.chmod(0o755)
    path = tmp_path / "metric.log"
    path.write_text('{"event_id":"existing"}\n')
    path.chmod(0o644)
    reporter = FileEventReporter({"file_log": {"path": str(path)}})
    try:
        assert stat.S_IMODE(path.stat().st_mode) == 0o600
        assert reporter.report({"event_id": "appended"})
    finally:
        reporter.close()
    assert stat.S_IMODE(tmp_path.stat().st_mode) == 0o755
    assert [json.loads(line)["event_id"] for line in path.read_text().splitlines()] == [
        "existing",
        "appended",
    ]


@pytest.mark.skipif(os.name != "posix", reason="POSIX permission bits")
def test_file_reporting_keeps_permissions_after_another_writer_rotates(tmp_path):
    path = tmp_path / "metric.log"
    first = FileEventReporter({"file_log": {"path": str(path)}})
    second = FileEventReporter({"file_log": {"path": str(path)}})
    try:
        for reporter, event_id in [(first, "first_before"), (second, "second_before")]:
            assert reporter.report({"event_id": event_id})
            reporter.flush()
        first._handler.rolloverAt = 0
        for reporter, event_id in [(first, "first_after"), (second, "second_after")]:
            assert reporter.report({"event_id": event_id})
            reporter.flush()
    finally:
        first.close()
        second.close()
    logs = list(tmp_path.glob("metric.log*"))
    assert len(logs) == 2
    assert all(stat.S_IMODE(log.stat().st_mode) == 0o600 for log in logs)
    assert sorted(
        json.loads(line)["event_id"] for log in logs for line in log.read_text().splitlines()
    ) == ["first_after", "first_before", "second_after", "second_before"]


@pytest.mark.skipif(not hasattr(os, "O_NOFOLLOW"), reason="O_NOFOLLOW unavailable")
def test_file_reporting_does_not_follow_a_log_file_symlink(tmp_path):
    target = tmp_path / "other.log"
    target.write_text("unrelated data")
    target.chmod(0o644)
    path = tmp_path / "metric.log"
    path.symlink_to(target)
    with pytest.raises(OSError):
        FileEventReporter({"file_log": {"path": str(path)}})
    assert target.read_text() == "unrelated data"
    assert stat.S_IMODE(target.stat().st_mode) == 0o644


@pytest.mark.parametrize(
    ("setting", "mode"),
    [
        ("file_mode", "0644"),
        ("file_mode", "0666"),
        ("file_mode", "invalid"),
        ("file_mode", True),
        ("directory_mode", "0755"),
        ("directory_mode", "0777"),
    ],
)
def test_file_reporting_rejects_permissions_for_other_users(tmp_path, setting, mode):
    path = tmp_path / "not_created" / "metric.log"
    with pytest.raises(ValueError, match=setting):
        FileEventReporter({"file_log": {"path": str(path), setting: mode}})
    assert not path.parent.exists()


def test_file_reporting_exposes_write_failure(tmp_path, monkeypatch):
    reporter = FileEventReporter({"file_log": {"path": str(tmp_path / "metric.log")}})

    def fail(record):
        raise OSError("disk unavailable")

    monkeypatch.setattr(reporter._handler, "handle", fail)
    assert reporter.report({"event_id": "write_failure"})
    with pytest.raises(RuntimeError, match="delivery incomplete"):
        reporter.flush()
    with pytest.raises(RuntimeError, match="lost events"):
        reporter.close()
    assert reporter.failed == 1
    assert reporter.sent == 0


def test_file_reporting_exposes_queue_overflow(tmp_path, monkeypatch):
    reporter = FileEventReporter({"file_log": {"path": str(tmp_path / "metric.log")}})
    monkeypatch.setattr(reporter.queue, "put_nowait", Mock(side_effect=Full))

    assert not reporter.report({"event_id": "overflow"})
    with pytest.raises(RuntimeError, match="delivery incomplete"):
        reporter.flush()
    with pytest.raises(RuntimeError, match="lost events"):
        reporter.close()
    assert reporter.dropped == 1
    assert reporter.failed == 0


@pytest.mark.asyncio
async def test_registry_change_returns_while_file_writer_is_blocked(tmp_path, monkeypatch):
    path = tmp_path / "metric.log"
    settings = EventReportingConfig(
        enabled=True, file_log={"path": str(path)}, telemetry={"enabled": True}
    )
    write_started = Event()
    release_write = Event()
    reporter = await runtime.start_reporting(settings)
    assert isinstance(reporter, FileEventReporter)
    handle_record = reporter._handler.handle

    def wait_to_write(record):
        write_started.set()
        if not release_write.wait(10):
            raise TimeoutError("test writer was not released")
        handle_record(record)

    monkeypatch.setattr(reporter._handler, "handle", wait_to_write)
    manager = APIKeyManager("root", AsyncMock(), issue_user_keys=False)
    try:
        await asyncio.wait_for(
            asyncio.to_thread(asyncio.run, manager.create_account("space", "admin")), timeout=5
        )
        assert await asyncio.to_thread(write_started.wait, 5)
        assert reporter.sent == 0
    finally:
        release_write.set()
        await runtime.stop_reporting()
    assert [json.loads(line)["event_name"] for line in path.read_text().splitlines()] == [
        "space_change",
        "membership_change",
    ]


@pytest.mark.asyncio
async def test_dashboard_lifecycle_and_usage_are_written_with_source_identity(tmp_path):
    target = tmp_path / "metric.log"
    settings = EventReportingConfig(
        enabled=True,
        file_log={"path": str(target)},
        telemetry={
            "enabled": True,
            "deployment": {"account_id": "cloud", "resource_id": "library", "region": "local"},
        },
    )
    store = AsyncMock()
    store.begin_deletion.side_effect = [
        ({"task_id": "delete"}, True),
        ({"task_id": "delete"}, False),
    ]
    manager = APIKeyManager("root", store, issue_user_keys=False)
    try:
        await runtime.start_reporting(settings)
        await manager.create_account("space", "admin")
        await manager.register_user("space", "alice")
        await manager.set_role("space", "alice", "admin")
        await manager.begin_deletion("space", "alice", task_id="delete")
        await manager.begin_deletion("space", "alice", task_id="retry")
        try_publish_event(
            "embedding.call",
            {
                "account_id": "space",
                "user_id": "admin",
                "source_type": "semantic_search",
                "prompt_tokens": 12,
            },
        )
    finally:
        await runtime.stop_reporting()
    events = [json.loads(line) for line in target.read_text().splitlines()]
    assert len(events) == 6
    assert [(row["event_name"], row["change_type"]) for row in events[:5]] == [
        ("space_change", "created"),
        ("membership_change", "created"),
        ("membership_change", "created"),
        ("membership_change", "updated"),
        ("membership_change", "deleted"),
    ]
    assert [row["ov_user_id"] for row in events[2:5]] == ["alice"] * 3
    assert events[3]["role"] == "admin"
    assert [row.get("registration_source") for row in events[:5]] == [
        "admin_api",
        "admin_api",
        "admin_api",
        None,
        None,
    ]
    assert events[5]["usage_purpose"] == "search_query"
    assert events[5]["call_count"] == 1
    assert events[5]["prompt_tokens"] == 12
    assert all(row["ov_account_id"] == "space" and row["account_id"] == "cloud" for row in events)


@pytest.mark.asyncio
async def test_copies_keep_transfer_contract_and_report_the_target_state(monkeypatch):
    monkeypatch.setattr(runtime, "is_reporting_enabled", lambda: True)
    publish = Mock()
    monkeypatch.setattr(get_event_bus(), "publish", publish)
    filesystem = _OpsMixin()
    filesystem._async_agfs = SimpleNamespace(
        stat=AsyncMock(side_effect=[FileNotFoundError(), {"isDir": False}])
    )
    created = "viking://resources/new.md"
    overwritten = "viking://resources/existing.md"
    with facts.observe_copy_targets() as targets:
        assert await filesystem._ensure_transfer_target_type("/new", created, is_dir=False) is None
        assert (
            await filesystem._ensure_transfer_target_type("/existing", overwritten, is_dir=False)
            is None
        )
    entries = [
        SimpleNamespace(source_path="/source/note.md", target_uri=uri, is_dir=False)
        for uri in (created, overwritten)
    ]
    actor = SimpleNamespace(account_id="space", user=SimpleNamespace(user_id="alice"))
    facts.report_copied_files(entries, targets, actor, copy_semantic_sidecars=True)
    first, second = [call.args[0].payload for call in publish.call_args_list]
    assert filesystem._async_agfs.stat.await_count == 2
    assert first["change_type"] == "added"
    assert first["first_contributor_user_id"] == "alice"
    assert second["change_type"] == "modified"
    assert second["operation"] == "copy"


@pytest.mark.parametrize(
    "source_type", ["create_collection", "workspace_init", "create_account", "register_user"]
)
def test_reporting_includes_initialized_files_moved_descendants_and_restored_paths(
    monkeypatch, source_type
):
    monkeypatch.setattr(runtime, "is_reporting_enabled", lambda: True)
    sink = Mock()
    monkeypatch.setattr(
        get_event_bus(),
        "publish",
        runtime.make_subscriber(
            sink, {"telemetry": {"deployment": {"collection_version": "enterprise"}}}
        ),
    )
    actor = SimpleNamespace(account_id="space", user=SimpleNamespace(user_id="alice"))
    resource = "viking://resources"
    initialize = SimpleNamespace(
        dashboard_source_type=source_type, context_data={"uri": resource, "level": 0}
    )
    facts.report_initialized_directory_summary(initialize, actor)
    unrelated = SimpleNamespace(
        dashboard_source_type="add_resource", context_data={"uri": resource, "level": 1}
    )
    facts.report_initialized_directory_summary(unrelated, actor)
    facts.report_indexed_descendant_moves(
        [
            SimpleNamespace(
                source_uri=f"{resource}/old.md", target_uri=f"{resource}/moved.md", is_dir=False
            )
        ],
        resource,
        actor,
    )
    facts.report_restored_files(
        [f"{resource}/restored.md"],
        [f"{resource}/deleted.md"],
        str,
        actor,
        SimpleNamespace(task_id="restore", task_type="snapshot_restore_reindex"),
    )

    initial, move, restore, deleted = [call.args[0] for call in sink.report.call_args_list]
    assert initial["event_name"] == "file_mutation"
    assert initial["uri"] == f"{resource}/.abstract.md"
    assert initial["context_type"] == "resource" and initial["level"] == 0
    assert initial["operation"] == source_type
    assert move["event_name"] == "file_index_move"
    assert move["old_uri"] == f"{resource}/old.md"
    assert restore["operation"] == "snapshot_restore" and restore["task_id"] == "restore"
    assert deleted["change_type"] == "deleted"
    assert all(
        event["collection_version"] == "enterprise" for event in (initial, move, restore, deleted)
    )
