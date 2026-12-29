# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: Apache-2.0
"""Focused tests for core service behavior."""

import json
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest

from openviking.scheduling.expiry.config import ExpiryConfig
from openviking.server.config import AccountStoreConfig, ServerConfig
from openviking.service.core import OpenVikingService
from openviking.storage.queuefs import get_queue_manager
from openviking_cli.utils.config.open_viking_config import (
    OpenVikingConfig,
    OpenVikingConfigSingleton,
)
from openviking_cli.utils.config.vlm_config import VLMConfig


@pytest.mark.parametrize("sections", [{"embedding"}, {"vectordb"}])
async def test_vector_config_refresh_releases_both_resources(sections):
    from openviking.config.manager import ConfigChangeReason

    service = SimpleNamespace(release_account_vector_resources=AsyncMock())
    event = SimpleNamespace(
        scope=SimpleNamespace(key="acct"),
        changed_sections=sections,
        reason=ConfigChangeReason.UPDATE,
    )
    await OpenVikingService._on_account_vector_config_change(service, event)
    service.release_account_vector_resources.assert_awaited_once_with("acct")


async def test_service_applies_configured_queue_worker_limits(tmp_path, monkeypatch) -> None:
    from openviking.service.task.tracker import set_task_tracker

    config_file = tmp_path / "ov.conf"
    config_file.write_text(
        json.dumps(
            {
                "storage": {"workspace": str(tmp_path / "workspace")},
                "vlm": {"provider": "openai", "model": "test-vlm", "api_key": "unused"},
                "embedding": {
                    "dense": {
                        "provider": "openai",
                        "model": "offline",
                        "api_key": "unused",
                        "dimension": 4,
                    }
                },
                "queue_workers": {
                    "idle_poll_interval_seconds": 5,
                    "external_parse": {"max_concurrent": 9},
                    "add_resource": {"max_concurrent": 7},
                    "reindex": {"max_concurrent": 4},
                    "session_commit": {"max_concurrent": 5},
                    "external_task": {"max_concurrent": 6},
                },
            }
        ),
        encoding="utf-8",
    )
    monkeypatch.setenv("OPENVIKING_CONFIG_FILE", str(config_file))
    monkeypatch.setattr("openviking.server.dependencies._server_config", None)
    OpenVikingConfigSingleton.reset_instance()
    service = OpenVikingService()
    try:
        assert service.pack._mount_store is service._live_context_mount_store
        assert service._mcp_service._mount_store is service._live_context_mount_store
        manager = get_queue_manager()
        assert manager._idle_poll_interval_seconds == 5
        assert manager._max_concurrent_for_queue(manager.EXTERNAL_PARSE) == 9
        assert manager._max_concurrent_for_queue(manager.ADD_RESOURCE) == 7
        assert manager._max_concurrent_for_queue(manager.REINDEX) == 4
        assert manager._max_concurrent_for_queue(manager.SESSION_COMMIT) == 5
        assert manager._max_concurrent_for_queue(manager.EXTERNAL_TASK) == 6
        assert manager._max_concurrent_for_queue(manager.DIRECTORY_TASK) == 1
    finally:
        await service.close()
        set_task_tracker(None)
        OpenVikingConfigSingleton.reset_instance()


async def test_prepare_background_wires_all_consumers_to_sqlite_expiry(
    tmp_path, monkeypatch
) -> None:
    scheduler = object()
    created = []

    class Runtime:
        def __init__(self, config, *, cache_runtime, roles):
            assert config.sqlite is not None
            assert cache_runtime is None
            assert roles.report and roles.publish and roles.consume
            self.scheduler = scheduler
            self.start_storage = AsyncMock()
            self.install_snapshot_gc = Mock()
            created.append(self)

    session = SimpleNamespace(configure_expiry=Mock())
    compile_scheduler = SimpleNamespace(install_expiry=Mock())
    expiry = ExpiryConfig(
        service_name="test",
        shard_count=1,
        publisher_separate_process=False,
        sqlite={"path": str((tmp_path / "expiry.db").resolve())},
    )
    config = SimpleNamespace(
        expiry=expiry,
        memory=SimpleNamespace(session_auto_commit=SimpleNamespace(enabled=True)),
        uses_snapshot_gc_expiry=lambda: True,
    )
    service = OpenVikingService.__new__(OpenVikingService)
    service._background_prepared = False
    service._shared_initialized = True
    service._compile_scheduler = compile_scheduler
    service._agfs_client = None
    service._viking_fs = SimpleNamespace(_async_agfs=object(), set_snapshot_gc_reporter=Mock())
    service._session_service = session
    service._expiry_runtime = None
    config.pdf = SimpleNamespace(strategy="auto", mineru_endpoint=None, mineru_token=None)
    service._config = config

    monkeypatch.setattr("openviking.scheduling.expiry.runtime.ExpiryRuntime", Runtime)

    await service.prepare_background(queue_worker=True, scheduler=True)

    assert len(created) == 1
    session.configure_expiry.assert_called_once_with(
        scheduler,
        consumer_concurrency=expiry.session_consumer_concurrency,
    )
    compile_scheduler.install_expiry.assert_called_once_with(scheduler)
    created[0].install_snapshot_gc.assert_called_once_with(service._viking_fs._async_agfs)
    service._viking_fs.set_snapshot_gc_reporter.assert_called_once_with(
        created[0].install_snapshot_gc.return_value
    )
    created[0].start_storage.assert_awaited_once()


async def test_read_only_replica_with_all_expiry_features_off_does_not_open_storage(tmp_path):
    service = OpenVikingService.__new__(OpenVikingService)
    service._config = OpenVikingConfig.from_dict(
        {
            "storage": {"workspace": str(tmp_path)},
            "git": {"enabled": True, "snapshot": {"gc": {"enabled": False}}},
        }
    )
    service._shared_initialized = True
    service._background_prepared = False
    service._compile_scheduler = None
    service._expiry_runtime = None
    await service.prepare_background(queue_worker=False, scheduler=False)
    assert service._background_prepared and service._expiry_runtime is None
    assert service._config.git.enabled
    assert not (tmp_path / "_system" / "expiry").exists()


@pytest.mark.parametrize("source", ["file", "registered", "registered-over-file"])
@pytest.mark.parametrize(
    ("provider", "label"), [("redis_mysql", "MySQL"), ("redis_postgres", "PostgreSQL")]
)
def test_service_loads_account_store_runtime_from_config_file(
    tmp_path, monkeypatch, source, provider, label
):
    registered = None
    config_file = None
    cache = {"instance": "accountstore", "ttl_seconds": 120}
    if source != "registered":
        config_file = tmp_path / "ov.conf"
        account_store = {
            "provider": f" {provider.upper()} " if source == "file" else "file",
            "params": {"cache": cache} if source == "file" else {},
        }
        config_file.write_text(json.dumps({"server": {"account_store": account_store}}))
    if source != "file":
        registered = ServerConfig(
            account_store=AccountStoreConfig(
                provider=f" {provider.upper()} ",
                params={"cache": cache},
            )
        )

    monkeypatch.setattr(OpenVikingConfigSingleton, "get_config_file", lambda: config_file)
    monkeypatch.setattr("openviking.server.dependencies._server_config", registered)
    service = OpenVikingService.__new__(OpenVikingService)
    service._config = OpenVikingConfig.model_validate(
        {
            "storage": {"workspace": str(tmp_path)},
            "cache": {
                "instances": {
                    "default": {"provider": "dynamic"},
                    "accountstore": {
                        "provider": "redis",
                        "params": {"endpoints": ["redis://127.0.0.1:6380"]},
                    },
                },
            },
        }
    )

    binding = service._build_ragfs_binding_config()
    assert binding.required_cache_instances == {f"Redis {label} Account Store": "accountstore"}
    cache = binding.to_binding_dict()["cache"]
    assert cache["runtime_enabled"] is True
    assert cache["cachefs"]["enabled"] is False
    assert cache["instances"]["accountstore"]["provider"] == "redis"
    assert cache["instances"]["accountstore"]["redis"]["endpoints"] == ["redis://127.0.0.1:6380"]


@pytest.mark.asyncio
async def test_close_stops_queue_manager_before_ragfs_binding(monkeypatch) -> None:
    events: list[str] = []

    monkeypatch.setattr(
        "openviking.service.core.get_task_tracker", lambda: SimpleNamespace(close=AsyncMock())
    )

    class ResourceService:
        async def close_background_tasks(self) -> None:
            events.append("resource_tasks")

    class QueueManager:
        def stop_workers(self) -> None:
            events.append("queue_manager")

        def stop(self) -> None:
            pass

    class RagfsClient:
        def close(self) -> None:
            events.append("ragfs_binding")

    service = OpenVikingService.__new__(OpenVikingService)
    service._resource_service = ResourceService()
    service._config = SimpleNamespace(vlm=VLMConfig())
    service._compile_scheduler = None
    service._expiry_runtime = SimpleNamespace(
        stop_roles=AsyncMock(side_effect=lambda **_: events.append("expiry_roles")),
        close=AsyncMock(side_effect=lambda: events.append("expiry_storage")),
    )
    service._session_service = SimpleNamespace(
        set_session_expiry_adapter=lambda _: None, set_usage_reporter=Mock()
    )
    service._runtime_config_manager = None
    service._watch_runtime = None
    service._watch_manager = None
    service._queue_manager = QueueManager()
    service._vikingdb_manager = None
    service._agfs_client = RagfsClient()
    service._viking_fs = SimpleNamespace(set_snapshot_gc_reporter=Mock())
    service._resource_processor = object()
    service._skill_processor = object()
    service._session_compressor = object()
    service._directory_initializer = object()
    service._privacy_config_service = object()
    service._initialized = True
    monkeypatch.setattr(
        OpenVikingService,
        "_release_data_dir_lock",
        lambda self: events.append("data_dir_lock"),
    )

    await service.close()

    assert events.index("queue_manager") < events.index("ragfs_binding")
    assert events.index("expiry_roles") < events.index("queue_manager")
    assert events.index("queue_manager") < events.index("expiry_storage")
    assert events.index("expiry_storage") < events.index("ragfs_binding")
    assert events[-1] == "data_dir_lock"
