# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

"""Directory TTL SQLite backend configuration and storage regression tests."""

import pytest

from openviking.server.config import TTLAdapterConfig
from openviking.ttl.wiring import build_ttl_adapter


def test_ttl_adapter_config_accepts_sqlite_and_rejects_mixed_backends(tmp_path):
    path = str((tmp_path / "_system" / "ttl" / "ttl.db").resolve())
    config = TTLAdapterConfig.model_validate(
        {"enabled": True, "sqlite": {"path": path, "busy_timeout_ms": 2500}}
    )
    assert config.cache is None
    assert config.sqlite is not None
    assert config.sqlite.path == path
    assert config.sqlite.busy_timeout_ms == 2500

    with pytest.raises(ValueError, match="mutually exclusive"):
        TTLAdapterConfig.model_validate(
            {
                "enabled": True,
                "cache": {"instance": "ttl"},
                "sqlite": {"path": path},
            }
        )
    with pytest.raises(ValueError, match="ttl_adapter.sqlite.path"):
        TTLAdapterConfig.model_validate({"enabled": True, "sqlite": {"path": "relative.db"}})


async def test_ttl_adapter_builds_sqlite_storage_without_redis(tmp_path):
    path = str((tmp_path / "_system" / "ttl" / "ttl.db").resolve())
    config = TTLAdapterConfig.model_validate(
        {
            "enabled": True,
            "sqlite": {"path": path},
            "config": {"resource_id": "ttl-sqlite-test"},
        }
    )

    adapter = build_ttl_adapter(config)

    assert adapter is not None
    storage = adapter.cache_runtime
    index = "ttl:{sqlite-test}:sessions"
    await storage.zadd(index, [(100.0, "a"), (200.0, "b")], only_if_not_exists=True)
    await storage.zadd(index, [(50.0, "a"), (300.0, "c")], only_if_greater=True)
    assert await storage.zmscore(index, ["a", "b", "missing"]) == [100.0, 200.0, None]
    assert await storage.zrangebyscore(index, 100.0, 300.0, 10) == [
        ("a", 100.0),
        ("b", 200.0),
        ("c", 300.0),
    ]
    assert await storage.zcard(index) == 3

    prefix = "ttl:{sqlite-test}:backfill:"
    await storage.hsetnx(prefix + "reset_required", {"root": b"token"})
    initial = await storage.execute_script(
        "ttl.v1.read_initial",
        [
            prefix + "initial",
            prefix + "initial:done",
            prefix + "pending",
            prefix + "reset_required",
        ],
        [],
    )
    assert initial[4] == b'{"root":"token"}'
    assert (
        await storage.execute_script(
            "ttl.v1.initial",
            [
                prefix + "initial",
                prefix + "initial:done",
                prefix + "pending",
                prefix + "reset_required",
            ],
            [b'["root"]', b'{"root":0,"stack":[]}', b'{"root":"token"}', b"0"],
        )
        == 1
    )
    assert await storage.get(prefix + "initial:done") is None
    assert await storage.sismember(prefix + "pending", b"initial") is True
    await storage.execute_script(
        "ttl.v1.complete_initial",
        [prefix + "initial:done", prefix + "pending"],
        [b"1", b"initial"],
    )
    assert await storage.get(prefix + "initial:done") == b"1"
    assert await storage.sismember(prefix + "pending", b"initial") is False
    assert await storage.execute_script("ttl.v1.remove", [index], [b"a", b"100"]) == 1
    assert await storage.execute_script("ttl.v1.remove", [index], [b"a", b"100"]) == 0
    await storage.unlink([index, prefix + "initial:done"])
    assert await storage.zcard(index) == 0
    assert await storage.get(prefix + "initial:done") is None
    await adapter.aclose()


async def test_service_wiring_uses_sqlite_without_selecting_redis_runtime(tmp_path, monkeypatch):
    from types import SimpleNamespace
    from unittest.mock import Mock

    from openviking.server.config import ServerConfig
    from openviking.service.core import OpenVikingService
    from openviking.ttl import wiring

    viking_fs = Mock()
    service = SimpleNamespace(
        _pack_service=SimpleNamespace(set_account_manager=Mock()),
        _privacy_config_service=SimpleNamespace(data_policies=Mock()),
        _compile_service=SimpleNamespace(lifecycle=SimpleNamespace(resolve_groups=None)),
        _compile_scheduler=None,
        _server_config=ServerConfig(
            ttl_adapter={
                "enabled": True,
                "sqlite": {"busy_timeout_ms": 2500},
                "config": {"resource_id": "ttl-sqlite-test"},
            }
        ),
        _ttl_adapter=None,
        _config=SimpleNamespace(storage=SimpleNamespace(workspace=str(tmp_path))),
        cache_runtime=Mock(side_effect=AssertionError("Redis runtime must not be selected")),
        runtime_config_manager=object(),
        _viking_fs=viking_fs,
        viking_fs=viking_fs,
    )
    monkeypatch.setattr(wiring, "_adapter", None)

    OpenVikingService.wire_runtime(service, None)

    adapter = service._ttl_adapter
    assert adapter is not None
    expected = str((tmp_path / "_system" / "ttl" / "ttl.db").resolve())
    assert adapter.cache_runtime.path == expected
    assert adapter.cache_runtime.busy_timeout_ms == 2500
    service.cache_runtime.assert_not_called()
    await adapter.aclose()
