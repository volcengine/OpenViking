#!/usr/bin/env python3
# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Test if config validators work correctly"""

import json
import sys
from contextlib import AsyncExitStack, asynccontextmanager
from pathlib import Path

import pytest

from openviking.scheduling.expiry.config import ExpiryConfig
from openviking.utils.agfs_utils import (
    RagfsBindingConfig,
    _cache_shares_redis_backend,
    _generate_plugin_config,
    _redis_service_keys,
    build_runtime_ragfs_binding_config,
    create_agfs_client,
    mount_agfs_backend,
)
from openviking_cli.utils.config.agfs_config import AGFSConfig, RedisCacheConfig, S3Config
from openviking_cli.utils.config.cache_config import CacheConfig
from openviking_cli.utils.config.consts import OPENVIKING_CONFIG_ENV
from openviking_cli.utils.config.embedding_config import EmbeddingConfig, EmbeddingModelConfig
from openviking_cli.utils.config.open_viking_config import (
    OpenVikingConfig,
    initialize_openviking_config,
    is_valid_openviking_config,
)
from openviking_cli.utils.config.storage_config import StorageConfig
from openviking_cli.utils.config.vectordb_config import (
    PgvectorConfig,
    VectorDBBackendConfig,
    VolcengineConfig,
)
from openviking_cli.utils.config.vlm_config import VLMConfig


@pytest.mark.parametrize("timeout", [None, 1, 800, 5000, 0, -1])
def test_redis_command_timeout_is_positive(timeout):
    from pydantic import ValidationError

    params = {} if timeout is None else {"command_timeout_ms": timeout}
    if timeout is not None and timeout <= 0:
        with pytest.raises(ValidationError, match="command_timeout_ms"):
            RedisCacheConfig.model_validate(params)
    else:
        assert RedisCacheConfig.model_validate(params).command_timeout_ms == (
            5000 if timeout is None else timeout
        )


def test_postgres_pathlock_binding_without_redis(tmp_path):
    config = AGFSConfig(
        path=str(tmp_path),
        pathlock={"provider": "postgres", "postgres_dsn_env": "OV_POSTGRES_DSN"},
    )
    binding = RagfsBindingConfig(agfs=config, service_name="pg-community").to_binding_dict()
    assert binding["pathlock"]["provider"] == "postgres"
    assert binding["pathlock"]["postgres_dsn_env"] == "OV_POSTGRES_DSN"
    assert binding["service_name"] == "pg-community"
    assert not binding["cache"]["enabled"]


def test_postgres_queuefs_binding_without_redis(tmp_path):
    config = AGFSConfig(
        path=str(tmp_path),
        queuefs={
            "backend": "postgres",
            "postgres_dsn_env": "OV_QUEUE_PG_DSN",
            "postgres_lease_seconds": 45,
        },
    )
    binding = RagfsBindingConfig(agfs=config, service_name="pg-queues").to_binding_dict()
    plugins = _generate_plugin_config(config, tmp_path, service_name="pg-queues")
    assert plugins["queuefs"]["config"] == {
        "backend": "postgres",
        "service_name": "pg-queues",
        "postgres_dsn_env": "OV_QUEUE_PG_DSN",
        "postgres_lease_seconds": 45,
    }
    assert not binding["cache"]["enabled"]
    assert "db_path" not in plugins["queuefs"]["config"]


@pytest.mark.parametrize("value", [None, "", "  ", "dsn-url://secret", "9ENV", "非ASCII", 42])
def test_postgres_queuefs_requires_dsn_environment_name(value):
    with pytest.raises(ValueError):
        AGFSConfig(queuefs={"backend": "postgres", "postgres_dsn_env": value})


@pytest.mark.parametrize("seconds", [0, 9, 86401, "invalid"])
def test_postgres_queuefs_rejects_invalid_lease(seconds):
    with pytest.raises(ValueError):
        AGFSConfig(queuefs={
            "backend": "postgres",
            "postgres_dsn_env": "OV_QUEUE_PG_DSN",
            "postgres_lease_seconds": seconds,
        })


@pytest.mark.parametrize("value", [None, "", "  ", 42])
def test_postgres_pathlock_requires_dsn_environment_name(value):
    with pytest.raises(ValueError):
        AGFSConfig(pathlock={"provider": "postgres", "postgres_dsn_env": value})


def test_agfs_validation():
    """Test AGFS config validation"""
    print("=" * 60)
    print("Test AGFS config validation")
    print("=" * 60)

    # Test 1: local backend missing path (should use default)
    print("\n1. Test local backend (use default path)...")
    try:
        config = AGFSConfig(backend="local")
        print(f"   Pass (path={config.path})")
    except ValueError as e:
        print(f"   Fail: {e}")


def test_agfs_local_to_nas_enables_parallel_plugin_params(tmp_path):
    """Verify NAS mounts enable both parallel plugin options."""
    config = AGFSConfig(backend="local_to_nas")

    plugins = _generate_plugin_config(config, tmp_path)

    localfs_config = plugins["localfs"]["config"]
    assert localfs_config["local_dir"] == str(tmp_path / "viking")
    assert localfs_config["parallel_grep"] is True
    assert localfs_config["parallel_stat"] is True
    assert localfs_config["grep_respect_ignore_files"] is True


def test_agfs_local_backend_keeps_parallel_plugin_params_disabled_by_default(tmp_path):
    """Verify local mounts leave both parallel plugin options disabled."""
    config = AGFSConfig(backend="local")

    plugins = _generate_plugin_config(config, tmp_path)

    localfs_config = plugins["localfs"]["config"]
    assert localfs_config["local_dir"] == str(tmp_path / "viking")
    assert "parallel_grep" not in localfs_config
    assert "parallel_stat" not in localfs_config
    assert localfs_config["grep_respect_ignore_files"] is True


@pytest.mark.parametrize("backend", ["local", "local_to_nas"])
@pytest.mark.parametrize("respect", [True, False])
def test_agfs_grep_ignore_override_is_forwarded(backend, respect, tmp_path):
    config = AGFSConfig(backend=backend, grep_respect_ignore_files=respect)
    plugins = _generate_plugin_config(config, tmp_path)
    assert plugins["localfs"]["config"]["grep_respect_ignore_files"] is respect


@pytest.mark.parametrize("backend", ["local", "local_to_nas"])
def test_agfs_null_grep_ignore_respects_rules(backend, tmp_path):
    config = AGFSConfig(backend=backend, grep_respect_ignore_files=None)
    plugins = _generate_plugin_config(config, tmp_path)
    assert plugins["localfs"]["config"]["grep_respect_ignore_files"] is True


def test_agfs_s3_normalize_encoding_chars_defaults_to_target_set():
    config = AGFSConfig(
        backend="s3",
        s3=S3Config(
            bucket="my-bucket",
            region="us-west-1",
            access_key="fake-access-key-for-testing",
            secret_key="fake-secret-key-for-testing-12345",
            endpoint="https://s3.amazonaws.com",
        ),
    )

    assert config.s3.normalize_encoding_chars == "?#%+@"


def test_agfs_s3_normalize_encoding_chars_is_forwarded_to_ragfs_plugin_config():
    config = AGFSConfig(
        path="/tmp/ov-test",
        backend="s3",
        s3=S3Config(
            bucket="my-bucket",
            region="us-west-1",
            access_key="fake-access-key-for-testing",
            secret_key="fake-secret-key-for-testing-12345",
            endpoint="https://s3.amazonaws.com",
            normalize_encoding_chars="?#",
        ),
    )

    plugins = _generate_plugin_config(config, Path("/tmp/ov-test"))

    assert plugins["s3fs"]["config"]["normalize_encoding_chars"] == "?#"


@pytest.mark.parametrize("cache_enabled", [None, True, False])
def test_s3_cache_setting_reaches_primary_and_backup_plugins(tmp_path, cache_enabled):
    s3 = {
        "bucket": "test-bucket",
        "region": "cn-beijing",
        "access_key": "test-access",
        "secret_key": "test-secret",
        "endpoint": "https://s3.example.com",
    }
    if cache_enabled is not None:
        s3["cache_enabled"] = cache_enabled
    config = AGFSConfig.model_validate(
        {
            "backend": "s3",
            "s3": s3,
            "backups": {"items": [{"name": "backup", "backend": "s3", "s3": s3}]},
        }
    )
    plugins = _generate_plugin_config(config, tmp_path)
    primary = plugins["s3fs"]["config"]
    expected = True if cache_enabled is None else cache_enabled
    assert primary["cache_enabled"] is expected
    assert primary["backups"]["items"][0]["params"]["cache_enabled"] is expected


def test_agfs_s3_auto_detect_content_type_defaults_to_false():
    config = AGFSConfig(
        backend="s3",
        s3=S3Config(
            bucket="my-bucket",
            region="us-west-1",
            access_key="fake-access-key-for-testing",
            secret_key="fake-secret-key-for-testing-12345",
            endpoint="https://s3.amazonaws.com",
        ),
    )

    assert config.s3.auto_detect_content_type is False


def test_agfs_s3_auto_detect_content_type_is_forwarded_to_ragfs_plugin_config():
    config = AGFSConfig(
        path="/tmp/ov-test",
        backend="s3",
        s3=S3Config(
            bucket="my-bucket",
            region="us-west-1",
            access_key="fake-access-key-for-testing",
            secret_key="fake-secret-key-for-testing-12345",
            endpoint="https://s3.amazonaws.com",
            auto_detect_content_type=True,
        ),
    )

    plugins = _generate_plugin_config(config, Path("/tmp/ov-test"))

    assert plugins["s3fs"]["config"]["auto_detect_content_type"] is True

    # Test 2: invalid backend
    print("\n2. Test invalid backend...")
    try:
        config = AGFSConfig(backend="invalid")
        print("   Should fail but passed")
    except ValueError as e:
        print(f"   Correctly raised exception: {e}")

    # Test 3: S3 backend missing required fields
    print("\n3. Test S3 backend missing required fields...")
    try:
        config = AGFSConfig(backend="s3")
        print("   Should fail but passed")
    except ValueError as e:
        print(f"   Correctly raised exception: {e}")

    # Test 4: S3 backend complete config
    print("\n4. Test S3 backend complete config...")
    try:
        config = AGFSConfig(
            backend="s3",
            s3=S3Config(
                bucket="my-bucket",
                region="us-west-1",
                access_key="fake-access-key-for-testing",
                secret_key="fake-secret-key-for-testing-12345",
                endpoint="https://s3.amazonaws.com",
            ),
        )
        print("   Pass")
    except ValueError as e:
        print(f"   Fail: {e}")


@pytest.mark.parametrize(
    ("queuefs", "expected"),
    [
        (
            None,
            {
                "mode": "shared",
                "backend": "sqlite",
                "recover_stale_sec": 0,
                "busy_timeout_ms": 5000,
            },
        ),
        (
            {"mode": "worker", "backend": "memory"},
            {
                "mode": "worker",
                "backend": "memory",
                "recover_stale_sec": 0,
                "busy_timeout_ms": 5000,
            },
        ),
    ],
)
def test_agfs_queuefs_validation_accepts_supported_shapes(queuefs, expected):
    config_kwargs = {"path": "/tmp/ov-test", "backend": "local"}
    if queuefs is not None:
        config_kwargs["queuefs"] = queuefs

    config = AGFSConfig(**config_kwargs)

    assert config.queuefs.mode == expected["mode"]
    assert config.queuefs.backend == expected["backend"]
    assert config.queuefs.recover_stale_sec == expected["recover_stale_sec"]
    assert config.queuefs.busy_timeout_ms == expected["busy_timeout_ms"]


@pytest.mark.parametrize(
    ("queuefs", "match"),
    [
        ({"mode": "process"}, "queuefs mode"),
        ({"backend": "bogus"}, "queuefs"),
        ({"busy_timeout_ms": -1}, "busy_timeout_ms"),
        ({"recover_stale_sec": -1}, "recover_stale_sec"),
        ({"backend": "redis", "redis": {"key_prefix": ""}}, "redis"),
    ],
)
def test_agfs_queuefs_validation_rejects_invalid_shapes(queuefs, match):
    with pytest.raises(ValueError, match=match):
        AGFSConfig(path="/tmp/ov-test", backend="local", queuefs=queuefs)


@pytest.mark.parametrize("length", [64, 65])
def test_service_name_length_limit(length):
    """Check a configured service name of length characters; return None."""
    service_name = "s" * length
    if length <= 64:
        assert OpenVikingConfig.from_dict({"service_name": service_name}).service_name == service_name
    else:
        with pytest.raises(ValueError, match="service_name.*64"):
            OpenVikingConfig.from_dict({"service_name": service_name})


def test_cache_instances_build_redis_binding_config():
    assert OpenVikingConfig.from_dict({}).service_name == "openviking-server"

    config = OpenVikingConfig.from_dict({
        "service_name": "tenant-a",
        "cache": {
            "instances": {
                "default": {
                    "provider": "redis",
                    "params": {
                        "mode": "sentinel",
                        "endpoints": [
                            "redis://sentinel-1:26379",
                            "redis://sentinel-2:26379",
                        ],
                        "master_name": "mymaster",
                        "command_timeout_ms": 1000,
                    },
                },
            },
        },
        "storage": {
            "workspace": "/tmp/ov-test",
            "agfs": {"cachefs": {"backend": "cache"}},
        },
    })

    binding = RagfsBindingConfig(
        agfs=config.storage.agfs,
        cache=config.cache,
        service_name=config.service_name,
    ).to_binding_dict()

    assert config.cache.instances["default"].provider == "redis"
    assert config.cache.instances["default"].params["mode"] == "sentinel"
    assert binding["service_name"] == "tenant-a"
    assert binding["cache"]["enabled"] is True
    assert binding["cache"]["runtime_enabled"] is True
    assert binding["cache"]["instances"]["default"]["provider"] == "redis"
    assert binding["cache"]["instances"]["default"]["redis"]["mode"] == "sentinel"
    assert binding["cache"]["instances"]["default"]["redis"]["master_name"] == "mymaster"


def test_cache_instances_require_default():
    """Reject cache instance maps without the mandatory default entry."""
    with pytest.raises(ValueError, match="default"):
        OpenVikingConfig.model_validate({
            "cache": {"instances": {"locks": {"provider": "redis", "params": {}}}}
        })


def test_cache_instances_reject_legacy_provider_schema():
    """Reject the removed single-provider cache configuration."""
    with pytest.raises(ValueError, match="instances"):
        OpenVikingConfig.model_validate({
            "cache": {"provider": "redis", "params": {}}
        })


def test_cache_binding_routes_named_instances_to_consumers(tmp_path):
    """Serialize selected cache instance names for PathLock and QueueFS."""
    config = OpenVikingConfig.model_validate({
        "service_name": "named-runtimes",
        "cache": {
            "instances": {
                "default": {
                    "provider": "redis",
                    "params": {"endpoints": ["redis://query:6379"]},
                },
                "locks": {
                    "provider": "redis",
                    "params": {"endpoints": ["redis://locks:6379"]},
                },
                "state": {
                    "provider": "redis",
                    "params": {"endpoints": ["redis://state:6379"]},
                },
            },
        },
        "storage": {
            "workspace": str(tmp_path),
            "agfs": {
                "pathlock": {"provider": "cache", "instance": "locks"},
                "queuefs": {"backend": "cache", "instance": "state"},
            },
        },
    })

    binding = RagfsBindingConfig(
        agfs=config.storage.agfs,
        cache=config.cache,
        service_name=config.service_name,
    ).to_binding_dict()
    plugins = _generate_plugin_config(
        config.storage.agfs,
        tmp_path,
        service_name=config.service_name,
    )

    assert binding["cache"]["instances"]["locks"]["redis"]["endpoints"] == [
        "redis://locks:6379"
    ]
    assert binding["pathlock"]["instance"] == "locks"
    assert plugins["queuefs"]["config"]["instance"] == "state"


def test_queuefs_cache_uses_default_instance_without_enabling_cachefs():
    config = OpenVikingConfig.model_validate({
        "service_name": "queue-runtime",
        "cache": {
            "instances": {
                "default": {
                    "provider": "redis",
                    "params": {"endpoints": ["redis://redis:6379"]},
                },
            },
        },
        "storage": {
            "workspace": "/tmp/ov-test",
            "agfs": {
                "cachefs": {"backend": "local"},
                "queuefs": {"backend": "cache"},
            },
        },
    })

    binding = RagfsBindingConfig(
        agfs=config.storage.agfs,
        cache=config.cache,
        service_name=config.service_name,
    ).to_binding_dict()

    assert binding["cache"]["enabled"] is False
    assert binding["cache"]["runtime_enabled"] is True
    assert binding["cache"]["instances"]["default"]["redis"]["endpoints"] == [
        "redis://redis:6379"
    ]

    plugins = _generate_plugin_config(
        config.storage.agfs,
        Path("/tmp/ov-test"),
        service_name=config.service_name,
    )
    assert plugins["queuefs"]["config"]["service_name"] == "queue-runtime"
    assert plugins["queuefs"]["config"]["instance"] == "default"


def test_cache_instance_params_ignore_removed_replica_read_config():
    config = OpenVikingConfig.model_validate({
        "cache": {
            "instances": {
                "default": {
                    "provider": "redis",
                    "params": {
                        "mode": "cluster",
                        "endpoints": [
                            "redis://cluster-1:6379",
                            "redis://cluster-2:6379",
                        ],
                        "db": 0,
                        "read_from_replica": True,
                    },
                },
            },
        },
        "storage": {"agfs": {"queuefs": {"backend": "cache"}}},
    })

    binding = RagfsBindingConfig(
        agfs=config.storage.agfs,
        cache=config.cache,
    ).to_binding_dict()
    assert "read_from_replica" not in binding["cache"]["instances"]["default"]["redis"]


def test_cache_backend_requires_top_level_cache_config():
    with pytest.raises(ValueError, match="top-level cache config"):
        OpenVikingConfig.model_validate({
            "storage": {
                "workspace": "/tmp/ov-test",
                "agfs": {"cachefs": {"backend": "cache"}},
            }
        })


def test_cache_instance_repr_hides_provider_params():
    config = CacheConfig(
        instances={
            "default": {
                "provider": "redis",
                "params": {"password": "top-secret"},
            },
        },
    )

    assert "top-secret" not in repr(config)


def test_cache_provider_name_is_trimmed():
    """Normalize surrounding whitespace in configured cache provider names."""
    config = CacheConfig(
        instances={"default": {"provider": " redis ", "params": {}}}
    )

    assert config.instances["default"].provider == "redis"


def test_unused_dynamic_cache_instance_does_not_enable_runtime():
    config = OpenVikingConfig.model_validate({
        "cache": {
            "instances": {
                "default": {
                    "provider": "dynamic",
                    "params": {"provider_owned": True},
                },
            },
        }
    })

    binding = RagfsBindingConfig(
        agfs=config.storage.agfs,
        cache=config.cache,
    ).to_binding_dict()

    assert binding["cache"]["enabled"] is False
    assert binding["cache"]["runtime_enabled"] is False
    assert binding["cache"]["instances"]["default"]["dynamic"] == {"provider_owned": True}


def test_openviking_config_dump_uses_only_canonical_cache_schema():
    config = OpenVikingConfig.model_validate({
        "cache": {
            "instances": {
                "default": {"provider": "redis", "params": {}},
            },
        },
        "storage": {
            "agfs": {
                "cachefs": {
                    "backend": "cache",
                    "max_file_size_bytes": 1024,
                    "traversal_mode": "cached_traversal",
                    "bypass_prefixes": ["/queue"],
                }
            }
        },
    })

    dumped = config.to_dict()
    binding = RagfsBindingConfig(
        agfs=config.storage.agfs,
        cache=config.cache,
    ).to_binding_dict()

    assert dumped["cache"] == {
        "instances": {
            "default": {"provider": "redis", "params": {}},
        },
    }
    assert dumped["storage"]["agfs"]["cachefs"] == {
        "backend": "cache",
        "instance": "default",
        "shared_redis_ttl_seconds": 0,
    }
    assert "cache" not in dumped["storage"]["agfs"]
    assert "max_file_size_bytes" not in binding["cache"]
    assert "traversal_mode" not in binding["cache"]
    assert "bypass_prefixes" not in binding["cache"]
    assert OpenVikingConfig.from_dict(dumped).storage.agfs.cachefs.instance == "default"


def test_openviking_config_defaults_roundtrip():
    """Serialize defaults without selectors invalid for their inactive backends."""
    dumped = OpenVikingConfig.from_dict({}).to_dict()
    agfs = dumped["storage"]["agfs"]

    assert "cache" not in dumped
    assert "instance" not in agfs["queuefs"]
    assert "instance" not in agfs["cachefs"]
    assert "instance" not in agfs["pathlock"]
    assert "instance" not in agfs["coordination"]
    assert OpenVikingConfig.from_dict(dumped)


@pytest.mark.parametrize("section", ["queuefs", "cachefs", "pathlock", "coordination"])
def test_openviking_config_rejects_explicit_inactive_cache_instance(section):
    """Reject explicitly configured selectors for inactive cache consumers."""
    with pytest.raises(ValueError, match=rf"storage\.agfs\.{section}.*instance requires"):
        OpenVikingConfig.from_dict({"storage": {"agfs": {section: {"instance": "custom"}}}})


def test_openviking_config_rejects_removed_queuefs_redis_schema():
    with pytest.raises(ValueError, match="backend='redis'.*removed"):
        OpenVikingConfig.model_validate({
            "storage": {
                "agfs": {
                    "queuefs": {
                        "backend": "redis",
                        "redis": {"endpoints": ["redis://redis:6379"]},
                    }
                }
            }
        })


def test_rediss_scheme_enables_tls_without_boolean_flag():
    config = OpenVikingConfig.model_validate({
        "cache": {
            "instances": {
                "default": {
                    "provider": "redis",
                    "params": {"endpoints": ["rediss://redis.example.com:6380"]},
                },
            },
        },
        "storage": {"agfs": {"cachefs": {"backend": "cache"}}},
    })

    binding = RagfsBindingConfig(config.storage.agfs, cache=config.cache).to_binding_dict()

    redis = binding["cache"]["instances"]["default"]["redis"]
    assert redis["endpoints"] == ["rediss://redis.example.com:6380"]
    assert "tls_enabled" not in redis


@pytest.mark.parametrize(
    ("queuefs", "queue_db_path", "expected"),
    [
        (
            {"backend": "memory"},
            None,
            {"backend": "memory", "db_path": None},
        ),
        (
            {"backend": "sqlite", "db_path": "/tmp/new-queue.db"},
            "/tmp/legacy-queue.db",
            {"backend": "sqlite", "db_path": str(Path("/tmp/new-queue.db").resolve())},
        ),
        (
            None,
            "/tmp/legacy-queue.db",
            {"backend": "sqlite", "db_path": str(Path("/tmp/legacy-queue.db").resolve())},
        ),
        (
            None,
            None,
            {"backend": "sqlite", "db_path": "/tmp/ov-test/_system/queue/queue.db"},
        ),
        (
            {"backend": "memory", "db_path": "/tmp/new-queue.db"},
            "/tmp/legacy-queue.db",
            {"backend": "memory", "db_path": None},
        ),
    ],
)
def test_generate_plugin_config_materializes_queuefs_paths(queuefs, queue_db_path, expected):
    config_kwargs = {
        "path": "/tmp/ov-test",
        "backend": "local",
        "queue_db_path": queue_db_path,
    }
    if queuefs is not None:
        config_kwargs["queuefs"] = queuefs

    config = AGFSConfig(**config_kwargs)
    plugins = _generate_plugin_config(config, Path("/tmp/ov-test"))

    queuefs_config = plugins["queuefs"]["config"]
    assert queuefs_config["backend"] == expected["backend"]
    if expected["db_path"] is None:
        assert "db_path" not in queuefs_config
    else:
        assert queuefs_config["db_path"] == expected["db_path"]


def test_generate_plugin_config_forwards_queuefs_runtime_options():
    config = AGFSConfig(
        path="/tmp/ov-test",
        backend="local",
        queuefs={
            "backend": "sqlite3",
            "recover_stale_sec": 17,
            "busy_timeout_ms": 1234,
        },
    )

    plugins = _generate_plugin_config(config, Path("/tmp/ov-test"))

    assert plugins["queuefs"]["config"]["backend"] == "sqlite3"
    assert plugins["queuefs"]["config"]["recover_stale_sec"] == 17
    assert plugins["queuefs"]["config"]["busy_timeout_ms"] == 1234


def test_agfs_redirects_without_backups_are_parse_only():
    """Legacy redirects must remain constructible without enabling multi-write."""
    redirects = [
        {
            "type": "FileExtensionPolicy",
            "extensions": ["(md)"],
            "target": ["missing-backup"],
        }
    ]

    config = AGFSConfig(
        path="/tmp/ov-test",
        backend="local",
        redirects=redirects,
    )

    assert config.redirects == redirects


def test_generate_plugin_config_ignores_redirects_without_backups(tmp_path):
    """Legacy redirects must not alter a single-backend mount config."""
    redirects = [
        {
            "type": "FileExtensionPolicy",
            "extensions": ["(md)"],
            "target": ["missing-backup"],
        }
    ]
    config = AGFSConfig(path=str(tmp_path), backend="local", redirects=redirects)
    plain_config = AGFSConfig(path=str(tmp_path), backend="local")

    mount_config = _generate_plugin_config(config, tmp_path)["localfs"]["config"]
    plain_mount_config = _generate_plugin_config(plain_config, tmp_path)["localfs"]["config"]

    assert mount_config == plain_mount_config


def test_generate_plugin_config_ignores_redirects_with_backups(tmp_path):
    """Legacy redirects must remain accepted without reaching Rust."""
    redirects = [
        {
            "type": "FileExtensionPolicy",
            "extensions": ["(md)"],
            "target": ["missing-backup"],
        }
    ]
    config = AGFSConfig(
        path=str(tmp_path),
        backend="local",
        backups={"items": [{"name": "mem-backup", "backend": "memory"}]},
        redirects=redirects,
    )

    mount_config = _generate_plugin_config(config, tmp_path)["localfs"]["config"]

    assert "primary_redirects" not in mount_config


def test_generate_plugin_config_passes_multiwrite_encryption_flag(tmp_path):
    """Multi-write mount config must reflect the real server encryption state."""
    config = AGFSConfig(
        path=str(tmp_path),
        backend="local",
        backups={
            "items": [
                {
                    "name": "mem-backup",
                    "backend": "memory",
                }
            ]
        },
    )

    plugins = _generate_plugin_config(config, tmp_path, server_encryption_enabled=True)

    mount_config = plugins["localfs"]["config"]
    assert mount_config["server_encryption_enabled"] is True
    assert mount_config["primary_encryption_enabled"] is True


def test_generate_plugin_config_preserves_v2_backups_without_sync_type(tmp_path):
    """V2 backup fields must pass through without injecting a V1 sync mode."""
    config = AGFSConfig(
        path=str(tmp_path),
        backend="local",
        backups={
            "initial_partitions": 32,
            "checkpoint_interval_secs": 120,
            "provider": "filesystem",
            "items": [{"name": "mem-backup", "backend": "memory"}],
        },
    )

    backups = _generate_plugin_config(config, tmp_path)["localfs"]["config"]["backups"]

    assert backups["initial_partitions"] == 32
    assert backups["checkpoint_interval_secs"] == 120
    assert backups["provider"] == "filesystem"
    assert "sync_type" not in backups


@pytest.mark.parametrize("provider", ["filesystem", "cache"])
def test_agfs_config_accepts_supported_v2_backup_providers(provider):
    """AGFS config must accept each specified metadata provider."""
    config = AGFSConfig(
        path="/tmp/ov-test",
        backend="local",
        backups={"provider": provider, "items": []},
    )

    assert config.backups["provider"] == provider


@pytest.mark.parametrize(
    ("backups", "expected"),
    [
        ({"initial_partitions": 0, "items": []}, "initial_partitions"),
        ({"initial_partitions": 1025, "items": []}, "initial_partitions"),
        ({"checkpoint_interval_secs": 59, "items": []}, "checkpoint_interval_secs"),
        ({"provider": "memory", "items": []}, "provider"),
        ({"provider": "redis", "items": []}, "provider"),
        ({"items": [{"name": " ", "backend": "memory"}]}, "name"),
        ({"items": [{"name": "primary", "backend": "memory"}]}, "primary"),
        (
            {
                "items": [
                    {"name": "backup-a", "backend": "memory"},
                    {"name": "backup-a", "backend": "memory"},
                ]
            },
            "unique",
        ),
    ],
)
def test_agfs_config_rejects_invalid_v2_backups(backups, expected):
    """AGFS config must reject invalid V2 backup fields before Rust startup."""
    with pytest.raises(ValueError, match=expected):
        AGFSConfig(path="/tmp/ov-test", backend="local", backups=backups)


def test_generate_plugin_config_strips_legacy_multiwrite_fields(tmp_path):
    """Plugin config generation should strip legacy fields before calling Rust."""
    explicit_backup_dir = tmp_path / "backup-local-no-mkdir"
    config = AGFSConfig(
        path=str(tmp_path),
        backend="local",
        backups={
            "sync_type": "async",
            "write_ack_count": 1,
            "write_ack_timeout_ms": 1000,
            "write_concurrency": 2,
            "items": [
                {
                    "name": "local-explicit",
                    "backend": "local",
                    "params": {"workspace": str(explicit_backup_dir)},
                    "timeout": 10,
                    "operations": [{"operation": "write", "priority": 1}],
                    "excludes": [{"type": "FileExtensionPolicy", "extensions": [".tmp"]}],
                },
                {
                    "name": "local-default",
                    "backend": "local",
                },
                {
                    "name": "s3-backup",
                    "backend": "s3",
                    "s3": {
                        "bucket": "backup-bucket",
                        "region": "cn-beijing",
                        "access_key": "test-access-key",
                        "secret_key": "test-secret-key",
                        "endpoint": "https://tos.example.com",
                        "prefix": "backup-prefix",
                        "use_ssl": False,
                        "use_path_style": False,
                        "normalize_encoding_chars": "#?",
                    },
                },
            ],
        },
    )

    plugins = _generate_plugin_config(config, tmp_path)

    mount_backups = plugins["localfs"]["config"]["backups"]
    assert {
        "sync_type",
        "write_ack_count",
        "write_ack_timeout_ms",
        "write_concurrency",
    }.isdisjoint(mount_backups)

    explicit_local, default_local, s3_backup = mount_backups["items"]
    assert explicit_local["backend"] == "localfs"
    assert explicit_local["params"]["local_dir"] == str(explicit_backup_dir)
    assert {"timeout", "operations", "excludes"}.isdisjoint(explicit_local)
    assert not explicit_backup_dir.exists()

    assert default_local["backend"] == "localfs"
    assert default_local["params"]["local_dir"] == str(tmp_path / "_backups" / "local-default")

    assert s3_backup["backend"] == "s3fs"
    assert s3_backup["params"] == {
        "bucket": "backup-bucket",
        "region": "cn-beijing",
        "access_key_id": "test-access-key",
        "secret_access_key": "test-secret-key",
        "endpoint": "https://tos.example.com",
        "prefix": "backup-prefix",
        "disable_ssl": True,
        "use_path_style": False,
        "directory_marker_mode": None,
        "disable_batch_delete": False,
        "normalize_encoding_chars": "#?",
        "auto_detect_content_type": False,
        "cache_enabled": True,
    }


class _FakeMountClient:
    def __init__(self):
        self.mount_calls = []

    def mount(self, plugin_name, mount_path, config):
        self.mount_calls.append((plugin_name, mount_path, config))

    def unmount(self, _mount_path):
        return None


class _FailingMountClient(_FakeMountClient):
    def mount(self, plugin_name, mount_path, config):
        raise RuntimeError(f"mount failed: {plugin_name}:{mount_path}")


class _FakeBindingClient:
    def __init__(self, config_arg=None, *, config=None):
        self.config_arg = config_arg
        self.config = config
        self.mount_calls = []

    def mount(self, plugin_name, mount_path, config):
        self.mount_calls.append((plugin_name, mount_path, config))

    def unmount(self, _mount_path):
        return None


def test_mount_agfs_backend_skips_queue_sqlite_dirs_for_memory_backend(tmp_path):
    config = AGFSConfig(
        path=str(tmp_path),
        backend="local",
        queuefs={"backend": "memory"},
    )
    client = _FakeMountClient()

    mount_agfs_backend(client, config)

    assert (tmp_path / "viking").exists()
    assert not (tmp_path / "_system" / "queue").exists()
    queuefs_mount = next(call for call in client.mount_calls if call[0] == "queuefs")
    assert queuefs_mount[2]["backend"] == "memory"
    assert "db_path" not in queuefs_mount[2]


def test_mount_agfs_backend_creates_queue_sqlite_dirs_for_sqlite_backend(tmp_path):
    queue_db_path = tmp_path / "custom-queue" / "queue.db"
    config = AGFSConfig(
        path=str(tmp_path),
        backend="local",
        queuefs={"backend": "sqlite", "db_path": str(queue_db_path)},
    )
    client = _FakeMountClient()

    mount_agfs_backend(client, config)

    assert (tmp_path / "viking").exists()
    assert queue_db_path.parent.exists()
    queuefs_mount = next(call for call in client.mount_calls if call[0] == "queuefs")
    assert queuefs_mount[2]["backend"] == "sqlite"
    assert queuefs_mount[2]["db_path"] == str(queue_db_path.resolve())


def test_mount_agfs_backend_raises_mount_error(tmp_path):
    """Mount failures must fail fast instead of being delayed to later filesystem calls."""
    config = AGFSConfig(path=str(tmp_path), backend="local")
    client = _FailingMountClient()

    with pytest.raises(RuntimeError, match="mount failed"):
        mount_agfs_backend(client, config)


def test_ragfs_binding_config_builds_single_binding_dict_for_local_backend(tmp_path):
    agfs_config = AGFSConfig(
        path=str(tmp_path),
        backend="local",
        cachefs={"backend": "cache"},
    )

    config = RagfsBindingConfig(
        agfs=agfs_config,
        cache=CacheConfig(instances={"default": {"provider": "redis", "params": {}}}),
        root_key=b"\x01" * 32,
        provider_type=7,
        service_name="runtime-cache",
    )

    binding = config.to_binding_dict()

    assert binding["encryption"] == {
        "root_key": b"\x01" * 32,
        "provider_type": 7,
    }
    assert binding["cache"]["enabled"] is True
    assert binding["cache"]["runtime_enabled"] is True
    assert binding["service_name"] == "runtime-cache"
    assert binding["pathlock"] == {
        "provider": "filesystem",
        "lock_expire_secs": 30.0,
        "lock_timeout_secs": 0.0,
    }
    assert binding["coordination"] == {"provider": "memory"}


def test_ragfs_binding_enables_runtime_for_queuefs_cache_backend(tmp_path):
    agfs_config = AGFSConfig(
        path=str(tmp_path),
        backend="local",
        queuefs={"backend": "cache"},
    )

    binding = RagfsBindingConfig(
        agfs=agfs_config,
        cache=CacheConfig(instances={"default": {"provider": "redis", "params": {}}}),
        service_name="queue-runtime",
    ).to_binding_dict()

    assert binding["cache"]["enabled"] is False
    assert binding["cache"]["runtime_enabled"] is True


def test_ragfs_binding_enables_runtime_for_multiwrite_cache_provider(tmp_path):
    """Multi-write cache metadata should enable Runtime without CacheFS."""
    agfs_config = AGFSConfig(
        path=str(tmp_path),
        backend="local",
        backups={"provider": "cache", "items": []},
    )

    binding = RagfsBindingConfig(
        agfs=agfs_config,
        cache=CacheConfig(instances={"default": {"provider": "redis", "params": {}}}),
        service_name="mw-runtime",
    ).to_binding_dict()

    assert binding["service_name"] == "mw-runtime"
    assert binding["cache"]["enabled"] is False
    assert binding["cache"]["runtime_enabled"] is True

    backups = _generate_plugin_config(
        agfs_config,
        tmp_path,
        service_name="mw-runtime",
    )["localfs"]["config"]["backups"]
    assert backups["service_name"] == "mw-runtime"


def test_agfs_pathlock_config_validates_provider_and_expiry(tmp_path):
    """PathLock config validates provider and expiry boundaries."""
    config = AGFSConfig(
        path=str(tmp_path),
        backend="local",
        pathlock={
            "provider": "cache",
            "lock_expire_secs": 60.0,
        },
    )

    assert config.pathlock.provider == "cache"
    assert config.pathlock.lock_expire_secs == 60.0

    with pytest.raises(ValueError, match="lock_expire_secs"):
        AGFSConfig(path=str(tmp_path), pathlock={"lock_expire_secs": 0.0})


def test_redis_pathlock_enables_shared_runtime_without_cachefs(tmp_path):
    """Redis PathLock alone should enable the configured Redis Runtime."""
    config = OpenVikingConfig.from_dict({
        "cache": {
            "instances": {
                "default": {
                    "provider": "redis",
                    "params": {"endpoints": ["redis://redis:6379"]},
                },
            },
        },
        "storage": {
            "workspace": str(tmp_path),
            "agfs": {"pathlock": {"provider": "cache"}},
        },
        "service_name": "prod-a",
    })

    binding = RagfsBindingConfig(
        agfs=config.storage.agfs,
        cache=config.cache,
        service_name=config.service_name,
    ).to_binding_dict()

    assert binding["cache"]["enabled"] is False
    assert binding["cache"]["runtime_enabled"] is True
    assert binding["pathlock"] == {
        "provider": "cache",
        "instance": "default",
        "lock_expire_secs": 30.0,
        "lock_timeout_secs": 0.0,
    }
    assert binding["service_name"] == "prod-a"


def test_sqlite_pathlock_binding_without_redis(tmp_path):
    database = str(tmp_path / "custom" / "locks.sqlite3")
    config = AGFSConfig(
        path=str(tmp_path), pathlock={"provider": "sqlite", "sqlite_path": database}
    )
    binding = RagfsBindingConfig(agfs=config, service_name="local-a").to_binding_dict()
    assert binding["pathlock"]["sqlite_path"] == database
    assert binding["pathlock"]["provider"] == "sqlite"
    assert binding["cache"]["runtime_enabled"] is False
    assert Path(database).parent.is_dir()
    for path in ["", "relative.sqlite3", ":memory:"]:
        with pytest.raises(ValueError, match="sqlite_path"):
            AGFSConfig(path=str(tmp_path), pathlock={"provider": "sqlite", "sqlite_path": path})


@pytest.mark.parametrize("sqlite_path", [{}, {"sqlite_path": None}])
def test_sqlite_pathlock_default_uses_final_workspace(tmp_path, monkeypatch, sqlite_path):
    initial = tmp_path / "initial"
    storage = StorageConfig(
        workspace=str(initial),
        agfs={"pathlock": {"provider": "sqlite", **sqlite_path}},
    )
    assert storage.agfs.pathlock.sqlite_path is None
    assert not (initial / "_system" / "pathlock").exists()

    # Runtime workspace overrides happen after model validation.
    final = tmp_path / "final"
    storage.workspace = str(final)
    storage.agfs.path = str(final)
    binding_config = RagfsBindingConfig(agfs=storage.agfs, service_name="local-a")
    expected = final / "_system" / "pathlock" / "pathlock.db"
    first = binding_config.to_binding_dict()
    assert first["pathlock"]["sqlite_path"] == str(expected)
    assert expected.parent.is_dir()
    assert not (initial / "_system" / "pathlock").exists()
    assert storage.agfs.pathlock.sqlite_path is None
    assert first["cache"]["runtime_enabled"] is False

    # Another process with a different cwd resolves the same absolute workspace.
    monkeypatch.chdir(initial)
    second = RagfsBindingConfig(agfs=storage.agfs, service_name="local-a").to_binding_dict()
    assert second["pathlock"]["sqlite_path"] == first["pathlock"]["sqlite_path"]


def test_sqlite_pathlock_explicit_path_survives_workspace_override(tmp_path):
    database = tmp_path / "custom" / "locks.db"
    config = AGFSConfig(
        path=str(tmp_path / "initial"),
        pathlock={"provider": "sqlite", "sqlite_path": str(database)},
    )
    config.path = str(tmp_path / "final")
    binding = RagfsBindingConfig(agfs=config).to_binding_dict()
    assert binding["pathlock"]["sqlite_path"] == str(database)
    assert database.parent.is_dir()
    assert not (tmp_path / "final" / "_system" / "pathlock").exists()


def test_sqlite_pathlock_default_requires_workspace_and_leaves_other_providers_alone(tmp_path):
    config = AGFSConfig(pathlock={"provider": "sqlite"})
    with pytest.raises(ValueError, match="agfs_config.path"):
        RagfsBindingConfig(agfs=config).to_binding_dict()
    workspace = tmp_path / "unused"
    config = AGFSConfig(path=str(workspace))
    binding = RagfsBindingConfig(agfs=config).to_binding_dict()
    assert "sqlite_path" not in binding["pathlock"]
    assert not workspace.exists()


def test_create_agfs_client_uses_single_binding_config_object(monkeypatch, tmp_path):
    agfs_config = AGFSConfig(
        path=str(tmp_path),
        backend="memory",
        cachefs={"backend": "cache"},
    )

    def _fake_get_binding_client():
        return (_FakeBindingClient, None)

    monkeypatch.setattr("openviking.pyagfs.get_binding_client", _fake_get_binding_client)

    config = RagfsBindingConfig(
        agfs=agfs_config,
        cache=CacheConfig(instances={"default": {"provider": "redis", "params": {}}}),
        service_name="runtime-cache",
    )
    client = create_agfs_client(config)

    assert isinstance(client, _FakeBindingClient)
    assert client.config["service_name"] == "runtime-cache"
    assert client.config["cache"]["enabled"] is True
    assert any(call[0] == "memfs" for call in client.mount_calls)


def test_create_agfs_client_passes_resolved_ov_conf_path(monkeypatch, tmp_path):
    config_path = tmp_path / "ov.conf"
    config_path.write_text('{"storage": {"agfs": {"cachefs": {"backend": "local"}}}}')
    monkeypatch.setenv(OPENVIKING_CONFIG_ENV, str(config_path))

    class FakeRAGFSBindingClient(_FakeBindingClient):
        pass

    monkeypatch.setattr(
        "openviking.pyagfs.get_binding_client",
        lambda: (FakeRAGFSBindingClient, None),
    )

    config = RagfsBindingConfig(agfs=AGFSConfig(path=str(tmp_path), backend="memory"))
    client = create_agfs_client(config)

    assert isinstance(client, FakeRAGFSBindingClient)
    assert client.config_arg == str(config_path)


def test_vectordb_validation():
    """Test VectorDB config validation"""
    print("\n" + "=" * 60)
    print("Test VectorDB config validation")
    print("=" * 60)

    # Test 1: local backend missing path
    print("\n1. Test local backend missing path...")
    try:
        _ = VectorDBBackendConfig(backend="local", path=None)
        print("   Should fail but passed")
    except ValueError as e:
        print(f"   Correctly raised exception: {e}")

    # Test 2: http backend missing url
    print("\n2. Test http backend missing url...")
    try:
        _ = VectorDBBackendConfig(backend="http", url=None)
        print("   Should fail but passed")
    except ValueError as e:
        print(f"   Correctly raised exception: {e}")

    # Test 3: volcengine backend complete config
    print("\n3. Test volcengine backend complete config...")
    try:
        _ = VectorDBBackendConfig(
            backend="volcengine",
            volcengine=VolcengineConfig(ak="test_ak", sk="test_sk", region="cn-beijing"),
        )
        print("   Pass")
    except ValueError as e:
        print(f"   Fail: {e}")

    # Test 4: volcengine backend with api_key complete config
    print("\n4. Test volcengine backend with api_key complete config...")
    try:
        _ = VectorDBBackendConfig(
            backend="volcengine",
            volcengine=VolcengineConfig(
                api_key="vk-test-token",
                host="api-vikingdb.vikingdb.cn-beijing.volces.com",
            ),
        )
        print("   Pass")
    except ValueError as e:
        print(f"   Fail: {e}")


def test_vectordb_volcengine_validation_accepts_api_key_without_ak_sk():
    config = VectorDBBackendConfig(
        backend="volcengine",
        volcengine=VolcengineConfig(
            api_key="vk-test-token",
            host="api-vikingdb.vikingdb.cn-beijing.volces.com",
        ),
    )

    assert config.backend == "volcengine"
    assert config.volcengine is not None
    assert config.volcengine.api_key == "vk-test-token"
    assert config.volcengine.host == "api-vikingdb.vikingdb.cn-beijing.volces.com"


def test_vectordb_volcengine_without_api_key_still_requires_ak_sk():
    try:
        VectorDBBackendConfig(
            backend="volcengine",
            volcengine=VolcengineConfig(host="api-vikingdb.vikingdb.cn-beijing.volces.com"),
        )
        raise AssertionError("Expected ValueError for missing ak/sk")
    except ValueError as e:
        assert "ak" in str(e)


def test_removed_volcengine_api_key_backend_name_is_rejected():
    try:
        VectorDBBackendConfig(
            backend="volcengine_api_key",
        )
        raise AssertionError("Expected ValueError for removed backend name")
    except ValueError as e:
        assert "volcengine_api_key" in str(e)


@pytest.mark.parametrize("backend", ["qdrant"])
def test_removed_third_party_vectordb_backends_are_rejected(backend):
    with pytest.raises(ValueError) as exc_info:
        VectorDBBackendConfig(backend=backend)

    message = str(exc_info.value)
    assert backend in message
    assert "local" in message
    assert "volcengine" in message
    assert "vikingdb" in message


def test_opengauss_backend_is_accepted_with_defaults():
    config = VectorDBBackendConfig(backend="opengauss")
    assert config.backend == "opengauss"
    assert config.opengauss is not None
    assert config.opengauss.host == "127.0.0.1"
    assert config.opengauss.index_type == "hnsw"
    assert config.opengauss.mode == "standalone"


def test_opengauss_backend_requires_host():
    from openviking_cli.utils.config.vectordb_config import OpenGaussConfig

    with pytest.raises(ValueError, match="opengauss.host"):
        VectorDBBackendConfig(backend="opengauss", opengauss=OpenGaussConfig(host=""))


def test_opengauss_l1_requires_hnsw():
    from openviking_cli.utils.config.vectordb_config import OpenGaussConfig

    with pytest.raises(ValueError, match="l1"):
        VectorDBBackendConfig(
            backend="opengauss",
            distance_metric="l1",
            opengauss=OpenGaussConfig(index_type="ivfflat", build_params={"lists": 100}),
        )


def test_pgvector_split_field_defaults_prefer_sslmode():
    config = PgvectorConfig(dsn_env="OV_POSTGRES_DSN")
    assert config.host == "127.0.0.1"
    assert config.port == 5432
    assert config.user == "postgres"
    assert config.password == ""
    assert config.db_name == "openviking"
    assert config.sslmode == "prefer"


def test_pgvector_split_fields_with_default_dsn_env_succeeds():
    config = PgvectorConfig(host="pg.example.com", password="p@ss:w/rd")
    assert config.host == "pg.example.com"
    assert config.dsn_env == "OV_POSTGRES_DSN"
    assert "dsn_env" not in config.model_fields_set
    assert "host" in config.model_fields_set


def test_pgvector_dsn_env_only_succeeds():
    config = PgvectorConfig(dsn_env="MY_PG_DSN")
    assert config.dsn_env == "MY_PG_DSN"


@pytest.mark.parametrize(
    "mode", ["disable", "allow", "prefer", "require", "verify-ca", "verify-full"]
)
def test_pgvector_sslmode_is_accepted(mode):
    config = PgvectorConfig(host="pg.example.com", sslmode=mode)
    assert config.sslmode == mode


def test_pgvector_sslmode_rejects_unknown_value():
    from pydantic import ValidationError

    with pytest.raises(ValidationError, match="Invalid PostgreSQL sslmode"):
        PgvectorConfig(host="pg.example.com", sslmode="reqire-typo")


def test_pgvector_split_fields_and_explicit_dsn_env_are_mutually_exclusive():
    with pytest.raises(ValueError, match="'host'.*cannot both be configured") as caught:
        PgvectorConfig(dsn_env="MY_PG_DSN", host="pg.example.com")
    assert "dsn_env" in str(caught.value)
    with pytest.raises(ValueError, match="'host'.*'sslmode'.*cannot both be configured"):
        PgvectorConfig(dsn_env="MY_PG_DSN", host="pg.example.com", sslmode="require")


def test_vectordb_volcengine_api_key_auth_requires_host_or_region():
    try:
        VectorDBBackendConfig(
            backend="volcengine",
            volcengine=VolcengineConfig(api_key="vk-test-token"),
        )
        raise AssertionError("Expected ValueError for missing host/region in api_key mode")
    except ValueError as e:
        assert "host' or 'region" in str(e)


def test_vectordb_index_name_defaults_and_overrides():
    default_config = VectorDBBackendConfig()
    assert default_config.index_name == "default"

    custom_config = VectorDBBackendConfig(index_name="context_idx")
    assert custom_config.index_name == "context_idx"


def test_embedding_validation():
    """Test Embedding config validation"""
    print("\n" + "=" * 60)
    print("Test Embedding config validation")
    print("=" * 60)

    # Test 1: no embedder config -> default local dense
    print("\n1. Test no embedder config...")
    try:
        config = EmbeddingConfig()
        assert config.dense is not None
        print(
            f"   Pass (default provider={config.dense.provider}, model={config.dense.model}, dim={config.dimension})"
        )
    except ValueError as e:
        print(f"   Fail: {e}")

    # Test 2: OpenAI provider missing api_key
    print("\n2. Test OpenAI provider missing api_key...")
    try:
        _ = EmbeddingConfig(
            dense=EmbeddingModelConfig(provider="openai", model="text-embedding-3-small")
        )
        print("   Should fail but passed")
    except ValueError as e:
        print(f"   Correctly raised exception: {e}")

    # Test 3: OpenAI provider complete config
    print("\n3. Test OpenAI provider complete config...")
    try:
        _ = EmbeddingConfig(
            dense=EmbeddingModelConfig(
                provider="openai",
                model="text-embedding-3-small",
                api_key="fake-api-key-for-testing",
                dimension=1536,
            )
        )
        print("   Pass")
    except ValueError as e:
        print(f"   Fail: {e}")

    # Test 4: Embedding Provider/Backend sync
    print("\n4. Test Embedding Provider/Backend sync...")
    # Case A: Only backend provided -> provider should be synced
    config_a = EmbeddingModelConfig(
        backend="openai", model="text-embedding-3-small", api_key="test-key", dimension=1536
    )
    if config_a.provider == "openai":
        print("   Pass (backend='openai' -> provider='openai')")
    else:
        print(f"   Fail (backend='openai' -> provider='{config_a.provider}')")

    # Case B: Both provided -> provider takes precedence
    config_b = EmbeddingModelConfig(
        provider="volcengine",
        backend="openai",  # Conflicting backend
        model="doubao",
        api_key="test-key",
        dimension=1024,
    )
    if config_b.provider == "volcengine":
        print("   Pass (provider='volcengine' priority over backend='openai')")
    else:
        print(f"   Fail (provider='volcengine' should have priority, got '{config_b.provider}')")

    # Test 5: Ollama provider (no API key required)
    print("\n5. Test Ollama provider (no API key required)...")
    try:
        _ = EmbeddingConfig(
            dense=EmbeddingModelConfig(
                provider="ollama",
                model="nomic-embed-text",
                dimension=768,
            )
        )
        print("   Pass (Ollama does not require API key)")
    except ValueError as e:
        print(f"   Fail: {e}")

    # Test 6: Ollama provider with custom api_base
    print("\n6. Test Ollama provider with custom api_base...")
    try:
        _ = EmbeddingConfig(
            dense=EmbeddingModelConfig(
                provider="ollama",
                model="nomic-embed-text",
                api_base="http://localhost:11434/v1",
                dimension=768,
            )
        )
        print("   Pass")
    except ValueError as e:
        print(f"   Fail: {e}")

    # Test 7: OpenAI provider with api_base but no api_key (local OpenAI-compatible server)
    print("\n7. Test OpenAI provider with api_base but no api_key...")
    try:
        _ = EmbeddingConfig(
            dense=EmbeddingModelConfig(
                provider="openai",
                model="text-embedding-3-small",
                api_base="http://localhost:8080/v1",
                dimension=1536,
            )
        )
        print("   Pass (OpenAI provider allows missing api_key when api_base is set)")
    except ValueError as e:
        print(f"   Fail: {e}")


def test_vlm_validation():
    """Test VLM config validation"""
    print("\n" + "=" * 60)
    print("Test VLM config validation")
    print("=" * 60)

    embedding = {"dense": {"provider": "local", "model": "bge-small-zh-v1.5-f16"}}
    config = OpenVikingConfig.from_dict({"embedding": embedding})
    with pytest.raises(ValueError, match="A VLM is required"):
        is_valid_openviking_config(config)

    with pytest.raises(ValueError, match="api_key"):
        VLMConfig(model="gpt-4")

    config = OpenVikingConfig.from_dict(
        {
            "embedding": embedding,
            "vlm": {"provider": "openai", "model": "gpt-4", "api_key": "test-key"},
        }
    )
    assert is_valid_openviking_config(config)

    # Test 4: VLM Provider/Backend sync
    print("\n4. Test VLM Provider/Backend sync...")
    # Case A: Only backend provided -> provider should be synced
    config_a = VLMConfig(backend="openai", model="gpt-4", api_key="test-key")
    if config_a.provider == "openai":
        print("   Pass (backend='openai' -> provider='openai')")
    else:
        print(f"   Fail (backend='openai' -> provider='{config_a.provider}')")

    # Case B: Both provided -> provider takes precedence
    config_b = VLMConfig(
        provider="volcengine", backend="openai", model="doubao", api_key="test-key"
    )
    if config_b.provider == "volcengine":
        print("   Pass (provider='volcengine' priority over backend='openai')")
    else:
        print(f"   Fail (provider='volcengine' should have priority, got '{config_b.provider}')")


if __name__ == "__main__":
    print("\nStarting config validator tests...\n")

    try:
        test_agfs_validation()
        test_vectordb_validation()
        test_embedding_validation()
        test_vlm_validation()

        print("\n" + "=" * 60)
        print("All tests completed!")
        print("=" * 60)

    except Exception as e:
        print(f"\nUnexpected error during tests: {e}")
        import traceback

        traceback.print_exc()
        sys.exit(1)


def _mysql_watch_store_config(watch_params):
    mysql = {"user": "u", "password": "p", "database": "d"}
    return {
        "storage": {
            "watch_store": {"provider": "mysql", "params": {**mysql, **watch_params}},
        },
    }


def test_watch_store_defaults_to_file_and_rejects_unknown_providers(tmp_path):
    from openviking.server.config import load_server_config

    assert OpenVikingConfig.from_dict({}).storage.watch_store.provider == "file"
    with pytest.raises(ValueError, match=r"watch_store\.provider must be"):
        OpenVikingConfig.from_dict({"storage": {"watch_store": {"provider": "unknown"}}})

    key = "a" * 43 + "="
    data = {
        "storage": {
            "meta_store": {
                "provider": "http",
                "params": {
                    "base_url": "https://store.internal",
                    "token": "service",
                    "encryption_key": key,
                },
            },
            "agfs": {"coordination": {"provider": "memory"}},
        },
        "server": {
            "account_store": {"bootstrap_default_account": False, "params": {"read_only": True}}
        },
    }
    config = OpenVikingConfig.from_dict(data)
    serialized = config.to_dict()
    assert not {"task_store", "watch_store", "compile_store"} & serialized["storage"].keys()
    storage = OpenVikingConfig.from_dict(serialized).storage
    assert storage.build_watch_store(service_name="test", viking_fs=None).provider == "http"
    assert storage.build_compile_store("test") is not None
    path = tmp_path / "ov.conf"
    path.write_text(json.dumps(data))
    account = load_server_config(str(path)).account_store
    assert account.provider == "http"
    assert account.params["credential_encryption_key"].get_secret_value() == key
    assert account.params["read_only"] and not account.bootstrap_default_account

    data["server"]["account_store"]["provider"] = "file"
    path.write_text(json.dumps(data))
    with pytest.raises(ValueError, match="only account policy"):
        load_server_config(str(path))
    data["storage"]["task_store"] = {"provider": "file"}
    with pytest.raises(ValueError, match="cannot be combined"):
        OpenVikingConfig.from_dict(data)


def _sqlite_meta_params():
    return {"encryption_key": "a" * 43 + "="}


def test_sqlite_meta_store_paths_policy_and_secret_serialization(tmp_path):
    from openviking.server.config import load_server_config

    params = {**_sqlite_meta_params(), "busy_timeout_ms": 7200}
    data = {
        "storage": {
            "workspace": str(tmp_path),
            "meta_store": {"provider": " SQLite ", "params": params},
        },
        "server": {
            "account_store": {"bootstrap_default_account": False, "params": {"read_only": False}}
        },
    }
    config = OpenVikingConfig.from_dict(data)
    assert config.storage.agfs.coordination.provider == "memory"
    serialized = config.to_dict()
    assert not {"task_store", "watch_store", "compile_store"} & serialized["storage"].keys()
    assert OpenVikingConfig.from_dict(serialized).storage.meta_store.params == (
        config.storage.meta_store.params
    )
    assert "a" * 43 not in config.model_dump_json()
    assert "a" * 43 not in repr(config)
    path = tmp_path / "ov.conf"
    path.write_text(json.dumps(data))
    account = load_server_config(str(path)).account_store
    assert account.provider == "sqlite" and not account.bootstrap_default_account
    assert account.params == {
        "path": str(tmp_path / "_system/accounts.db"),
        "busy_timeout_ms": 7200,
    }
    data["server"]["account_store"]["params"]["read_only"] = True
    path.write_text(json.dumps(data))
    with pytest.raises(ValueError, match="does not support account read_only"):
        load_server_config(str(path))


@pytest.mark.parametrize(
    "params",
    [
        {},
        {"encryption_key": "invalid-private-key"},
        {**_sqlite_meta_params(), "busy_timeout_ms": 0},
        {**_sqlite_meta_params(), "busy_timeout_ms": True},
        {**_sqlite_meta_params(), "directory": "/tmp/metadata"},
        {**_sqlite_meta_params(), "account": {"credential_storage": "encrypted"}},
        {**_sqlite_meta_params(), "token": "http-only"},
    ],
)
def test_sqlite_meta_store_rejects_invalid_parameters(params, tmp_path):
    from openviking.server.config import load_server_config

    data = {
        "storage": {
            "meta_store": {"provider": "sqlite", "params": params}
        }
    }
    path = tmp_path / "ov.conf"
    path.write_text(json.dumps(data))
    for parse in (lambda: OpenVikingConfig.from_dict(data), lambda: load_server_config(str(path))):
        with pytest.raises(ValueError) as error:
            parse()
        if "encryption_key" in params:
            assert params["encryption_key"] not in str(error.value)


def test_sqlite_meta_store_rejects_separate_backends(tmp_path):
    with pytest.raises(ValueError, match="cannot be combined"):
        StorageConfig(
            workspace=str(tmp_path),
            meta_store={"provider": "sqlite", "params": _sqlite_meta_params()},
            task_store={"provider": "sqlite"},
        )


@pytest.mark.parametrize("initial_unified", [False, True])
async def test_sqlite_meta_store_reuses_independent_data_after_reopen(tmp_path, initial_unified):
    from openviking.server.config import load_server_config
    from openviking.server.store_assembly import build_api_key_manager
    from openviking.service.compile.targets import CompileLifecycle, new_record
    from tests.resource.test_watch_store import create

    @asynccontextmanager
    async def build(unified):
        storage_data = {"workspace": str(tmp_path)}
        if unified:
            storage_data["meta_store"] = {"provider": "sqlite", "params": _sqlite_meta_params()}
            account_data = {"bootstrap_default_account": False}
        else:
            storage_data.update(
                {
                    "task_store": {"provider": "sqlite"},
                    "watch_store": {
                        "provider": "sqlite",
                        "params": {
                            "credential_encryption_key": _sqlite_meta_params()["encryption_key"]
                        },
                    },
                    "compile_store": {"provider": "sqlite"},
                }
            )
            account_data = {"provider": "sqlite", "bootstrap_default_account": False}
        path = tmp_path / "ov.conf"
        path.write_text(
            json.dumps(
                {
                    "storage": storage_data,
                    "server": {"account_store": account_data},
                }
            )
        )
        storage = OpenVikingConfig.from_dict({"storage": storage_data}).storage
        account = load_server_config(str(path)).account_store
        manager = build_api_key_manager(
            "root",
            None,
            service_name="meta-test",
            workspace=tmp_path,
            account_store_provider=account.provider,
            account_store_params=account.params,
            bootstrap_default_account=account.bootstrap_default_account,
        )
        tracker = storage.build_task_tracker(None, service_name="meta-test")
        watch = storage.build_watch_store(service_name="meta-test", viking_fs=None)
        compile_store = storage.build_compile_store("meta-test")
        stores = [manager, tracker, watch, compile_store]
        async with AsyncExitStack() as stack:
            for store in stores:
                stack.push_async_callback(store.close)
            await manager.load()
            await tracker.load()
            await watch.initialize()
            await compile_store.load()
            yield stores

    async with build(initial_unified) as (manager, tracker, watch, compile_store):
        assert await manager.list_accounts() == []
        key = await manager.create_account("acme", "alice")
        task = await tracker.create("compile", account_id="acme", user_id="alice")
        watched = await create(watch, auth_state={"token": "watch-secret"})
        record = new_record(
            {
                "from": ["viking://resources/source"],
                "to": "viking://resources/output",
                "skill": "viking://system/compile/example-skills/llm-wiki",
            }
        )
        await compile_store.create_config("acme", "alice", "wiki", record)
    async with build(not initial_unified) as (manager, tracker, watch, compile_store):
        assert (await manager.resolve_identity(key)).user_id == "alice"
        assert (await tracker.get(task.task_id, "acme", "alice")).task_id == task.task_id
        assert (await watch.get_task(watched.task_id)).auth_state == {"token": "watch-secret"}
        persisted = await CompileLifecycle(compile_store, None).get_config("acme", "alice", "wiki")
        assert persisted["from"] == record["from"]
        assert {path.relative_to(tmp_path).as_posix() for path in tmp_path.rglob("*.db")} == {
            "_system/accounts.db",
            "task_store/tasks.db",
            "_system/watch/watch.db",
            "compile_store/compile.db",
        }


def test_mysql_watch_store_requires_credential_encryption_key():
    data = _mysql_watch_store_config({})
    data["storage"]["agfs"] = {"coordination": {"provider": "memory"}}
    with pytest.raises(ValueError, match="credential_encryption_key"):
        OpenVikingConfig.from_dict(data)
    data["storage"]["watch_store"]["params"]["credential_encryption_key"] = "a" * 43 + "="
    config = OpenVikingConfig.from_dict(data)
    assert config.storage.watch_store.provider == "mysql"
    assert config.storage.task_store.provider == "file"
    assert config.storage.agfs.pathlock.provider == "filesystem"


def test_coordination_defaults_to_memory_and_sqlite_requires_local_path(tmp_path):
    assert AGFSConfig().coordination.provider == "memory"
    path = str(tmp_path / "host-disk" / "coordination.db")
    AGFSConfig(path="/efs/workspace", coordination={"provider": "sqlite", "sqlite_path": path})
    for coordination in [
        {"provider": "sqlite"},
        {"provider": "sqlite", "sqlite_path": "relative.db"},
        {"provider": "memory", "sqlite_path": path},
        {"provider": "unknown"},
    ]:
        with pytest.raises(ValueError):
            AGFSConfig(coordination=coordination)


def test_coordination_cache_activates_shared_runtime_without_cachefs():
    agfs = AGFSConfig(coordination={"provider": "cache"})
    with pytest.raises(ValueError, match="top-level cache"):
        RagfsBindingConfig(agfs=agfs).to_binding_dict()
    binding = RagfsBindingConfig(
        agfs=agfs,
        cache=CacheConfig(instances={"default": {"provider": "redis", "params": {}}}),
    ).to_binding_dict()
    assert binding["cache"]["runtime_enabled"]
    assert not binding["cache"]["enabled"]


@pytest.mark.parametrize("store_provider", ["mysql", "postgres"])
@pytest.mark.parametrize("leader_provider", ["cache", "auto", None])
def test_legacy_watch_cache_selects_coordination_and_activates_shared_runtime(
    leader_provider, store_provider
):
    data = (
        _mysql_watch_store_config({"credential_encryption_key": "a" * 43 + "="})
        if leader_provider != "cache"
        else {}
    )
    if leader_provider != "cache":
        data["storage"]["watch_store"]["provider"] = store_provider
    if leader_provider is not None:
        data["watch_leader_provider"] = leader_provider
    if leader_provider != "cache":
        with pytest.raises(ValueError, match="watch_leader_provider|coordination.provider"):
            OpenVikingConfig.from_dict(data)
        data.pop("watch_leader_provider", None)
        data["storage"]["agfs"] = {"coordination": {"provider": "cache"}}
    with pytest.raises(ValueError, match="top-level cache"):
        OpenVikingConfig.from_dict(data)
    data["cache"] = _redis_cache()
    config = OpenVikingConfig.from_dict(data)
    assert config.storage.agfs.coordination.provider == "cache"
    assert OpenVikingConfig.model_json_schema()["properties"]["watch_leader_provider"]["deprecated"]
    binding = RagfsBindingConfig(agfs=config.storage.agfs, cache=config.cache).to_binding_dict()
    assert binding["coordination"]["provider"] == "cache"
    assert binding["cache"]["runtime_enabled"]
    assert not binding["cache"]["enabled"]


@pytest.mark.parametrize("provider", ["memory", "sqlite", "cache"])
@pytest.mark.parametrize("leader_provider", ["cache", "auto"])
def test_explicit_coordination_provider_overrides_legacy_watch_cache(
    provider, leader_provider, tmp_path
):
    coordination = {"provider": provider}
    if provider == "sqlite":
        coordination["sqlite_path"] = str(tmp_path / "coordination.db")
    data = _mysql_watch_store_config({"credential_encryption_key": "a" * 43 + "="})
    data["watch_leader_provider"] = leader_provider
    data["storage"]["agfs"] = {"coordination": coordination}
    if provider == "cache":
        data["cache"] = _redis_cache()
    if leader_provider == "auto":
        with pytest.raises(ValueError, match="watch_leader_provider"):
            OpenVikingConfig.from_dict(data)
        return
    config = OpenVikingConfig.from_dict(data)
    assert config.storage.agfs.coordination.provider == provider


@pytest.mark.parametrize("provider,store", [("auto", "file"), ("local", "file"), ("local", "mysql")])
def test_legacy_watch_local_selection_keeps_default_coordination(provider, store):
    data = (
        _mysql_watch_store_config({"credential_encryption_key": "a" * 43 + "="})
        if store == "mysql"
        else {}
    )
    data["watch_leader_provider"] = provider
    if provider == "auto":
        with pytest.raises(ValueError, match="watch_leader_provider"):
            OpenVikingConfig.from_dict(data)
        return
    config = OpenVikingConfig.from_dict(data)
    assert config.storage.agfs.coordination.provider == "memory"


@pytest.mark.parametrize(
    "coordination",
    [
        {"provider": "cache", "operation_timeout_ms": 0},
        {"provider": "memory", "operation_timeout_ms": 100},
    ],
)
def test_coordination_deadline_must_be_positive_and_cache_only(coordination):
    with pytest.raises(ValueError):
        AGFSConfig(coordination=coordination)


def test_shared_redis_ttl_requires_shared_redis_backend(tmp_path):
    agfs = AGFSConfig(
        path=str(tmp_path),
        cachefs={"backend": "cache", "shared_redis_ttl_seconds": 7200},
    )
    cache = CacheConfig(instances={"default": {"provider": "redis", "params": {}}})

    shared = RagfsBindingConfig(
        agfs=agfs,
        cache=cache,
        shared_redis_backend=True,
    ).to_binding_dict()
    isolated = RagfsBindingConfig(
        agfs=agfs,
        cache=cache,
        shared_redis_backend=False,
    ).to_binding_dict()

    assert shared["cache"]["cachefs"]["shared_redis_ttl_seconds"] == 7200
    assert isolated["cache"]["cachefs"]["shared_redis_ttl_seconds"] == 0


def _redis_cache(endpoints=None):
    """Build the top-level cache section used by the shared-backend checks."""
    return {
        "instances": {
            "default": {
                "provider": "redis",
                "params": {"endpoints": endpoints or ["redis://127.0.0.1:6379"]},
            },
        },
    }


def test_cache_shared_redis_backend_detection():
    cache = _redis_cache()
    cache["instances"]["expiry"] = {
        "provider": "redis",
        "params": {"endpoints": ["redis://127.0.0.1:6380"]},
    }

    assert _cache_shares_redis_backend(
        cache,
        {"cachefs": {"backend": "cache"}, "queuefs": {"backend": "cache"}},
        None,
    )
    assert _cache_shares_redis_backend(
        cache,
        {"cachefs": {"backend": "cache"}, "pathlock": {"provider": "cache"}},
        None,
    )
    assert _cache_shares_redis_backend(
        cache,
        {"cachefs": {"backend": "cache"}},
        {"cache": {"instance": "default"}},
    )
    assert not _cache_shares_redis_backend(
        cache,
        {"cachefs": {"backend": "cache"}},
        {"redis": {"endpoints": ["redis://127.0.0.1:6380"]}},
    )


def test_cache_shared_redis_backend_uses_default_cache_endpoint():
    cache = {"instances": {"default": {"provider": "redis", "params": {}}}}

    assert _cache_shares_redis_backend(
        cache,
        {"cachefs": {"backend": "cache"}, "queuefs": {"backend": "cache"}},
        None,
    )


def test_cache_shares_redis_backend_with_named_expiry_instance():
    """Expiry compares CacheFS with the selected named cache instance."""
    cache = _redis_cache()
    cache["instances"]["expiry"] = {
        "provider": "redis",
        "params": {"endpoints": ["redis://127.0.0.1:6379"]},
    }

    assert _cache_shares_redis_backend(
        cache,
        {"cachefs": {"backend": "cache"}},
        {"cache": {"instance": "expiry"}},
    )
    assert not _cache_shares_redis_backend(cache, {"cachefs": {"backend": "cache"}}, None)


def test_cache_shares_redis_backend_compares_service_identity():
    """One host and port identifies one Redis service, whatever the transport scheme."""
    cache = _redis_cache(["redis://Redis.Local:6379"])
    cache["instances"]["expiry"] = {
        "provider": "redis",
        "params": {"endpoints": ["rediss://redis.local:6379"]},
    }
    assert _cache_shares_redis_backend(
        cache,
        {"cachefs": {"backend": "cache"}},
        {"cache": {"instance": "expiry"}},
    )


def test_cache_shares_redis_backend_with_tls_default_port():
    """Treat implicit and explicit TLS Redis ports as one service."""
    cache = {
        "instances": {
            "default": {
                "provider": "redis",
                "params": {"endpoints": ["rediss://cache-test.invalid"]},
            },
            "queue": {
                "provider": "redis",
                "params": {"endpoints": ["rediss://cache-test.invalid:6380"]},
            },
        },
    }

    assert _cache_shares_redis_backend(
        cache,
        {
            "cachefs": {"backend": "cache"},
            "queuefs": {"backend": "cache", "instance": "queue"},
        },
        None,
    )


def test_redis_service_keys_normalizes_endpoints():
    assert _redis_service_keys(["127.0.0.1:6379"]) == {"127.0.0.1:6379"}
    assert _redis_service_keys(["127.0.0.1:6379"], tls=True) == {"127.0.0.1:6379"}
    assert _redis_service_keys(["redis://127.0.0.1:6379"]) == {"127.0.0.1:6379"}
    assert _redis_service_keys(["redis://127.0.0.1"]) == {"127.0.0.1:6379"}
    assert _redis_service_keys(["rediss://127.0.0.1"]) == {"127.0.0.1:6380"}
    assert _redis_service_keys("127.0.0.1:6379") == {"127.0.0.1:6379"}
    assert _redis_service_keys([" 127.0.0.1:6379 "]) == {"127.0.0.1:6379"}
    assert _redis_service_keys(["REDIS://127.0.0.1:6379"]) == {"127.0.0.1:6379"}
    assert _redis_service_keys([]) == set()
    assert _redis_service_keys(None) == set()
    assert _redis_service_keys([""]) == set()
    assert _redis_service_keys(["redis://"]) == set()
    assert _redis_service_keys(["redis://host:not-a-port"]) == set()
    assert _redis_service_keys(["redis://[::1"]) == set()


def test_shared_redis_ttl_follows_the_expiry_cache_instance(tmp_path):
    """The selected expiry cache instance marks one CacheFS Redis as shared."""
    config = OpenVikingConfig.from_dict(
        {
            "storage": {
                "workspace": str(tmp_path),
                "agfs": {
                    "cachefs": {"backend": "cache", "shared_redis_ttl_seconds": 600},
                },
            },
            "cache": {
                "instances": {
                    "default": {
                        "provider": "redis",
                        "params": {
                            "endpoints": ["redis://127.0.0.1:6379"],
                            "default_ttl_seconds": 0,
                        },
                    }
                }
            },
            "expiry": {"cache": {"instance": "default"}},
        }
    )

    binding, _ = build_runtime_ragfs_binding_config(config)

    assert binding.shared_redis_backend is True
    assert binding.to_binding_dict()["cache"]["cachefs"]["shared_redis_ttl_seconds"] == 600


def test_shared_redis_ttl_is_disabled_for_an_isolated_expiry_cache(tmp_path):
    config = OpenVikingConfig.from_dict(
        {
            "storage": {
                "workspace": str(tmp_path),
                "agfs": {
                    "cachefs": {"backend": "cache", "shared_redis_ttl_seconds": 600},
                },
            },
            "cache": {
                "instances": {
                    "default": {
                        "provider": "redis",
                        "params": {"endpoints": ["redis://127.0.0.1:6379"]},
                    },
                    "expiry": {
                        "provider": "redis",
                        "params": {
                            "endpoints": ["redis://127.0.0.1:6380"],
                            "default_ttl_seconds": 0,
                        },
                    },
                }
            },
            "expiry": {"cache": {"instance": "expiry"}},
        }
    )

    binding, _ = build_runtime_ragfs_binding_config(config)

    assert binding.shared_redis_backend is False
    assert binding.to_binding_dict()["cache"]["cachefs"]["shared_redis_ttl_seconds"] == 0


def test_expiry_uses_named_redis_runtime_without_cachefs(tmp_path):
    config = OpenVikingConfig.from_dict(
        {
            "storage": {"workspace": str(tmp_path), "agfs": {}},
            "cache": {
                "instances": {
                    "default": {"provider": "redis", "params": {}},
                    "expiry": {
                        "provider": "redis",
                        "params": {"default_ttl_seconds": 0},
                    },
                }
            },
            "memory": {"session_auto_commit": {"enabled": True, "idle_backend": "redis"}},
            "expiry": {"service_name": "test", "cache": {"instance": "expiry"}},
        }
    )

    binding, _ = build_runtime_ragfs_binding_config(config)

    assert binding.to_binding_dict()["cache"]["runtime_enabled"] is True


def test_expiry_rejects_legacy_redis_configuration():
    with pytest.raises(ValueError, match="redis"):
        OpenVikingConfig.from_dict({"expiry": {"redis": {"endpoints": ["redis://localhost:6379"]}}})


def test_expiry_cache_instance_name_matches_named_cache_contract():
    with pytest.raises(ValueError, match="cache.instance"):
        ExpiryConfig(cache={"instance": "invalid instance"})


def test_expiry_sqlite_configuration_and_backend_selection(tmp_path):
    config = OpenVikingConfig.from_dict(
        {
            "service_name": "test",
            "storage": {"workspace": str(tmp_path)},
            "memory": {
                "session_auto_commit": {
                    "enabled": True,
                    "idle_backend": "sqlite",
                }
            },
        }
    )

    assert config.expiry.storage_backend() == "sqlite"
    assert config.expiry.service_name == "test"
    assert config.expiry.sqlite.path == str(
        tmp_path / "_system" / "expiry" / "expiry.db"
    )
    assert config.expiry.sqlite.busy_timeout_ms == 5000
    assert config.uses_expiry()
    assert not config.uses_redis_expiry()


def test_compile_only_and_explicit_sqlite_expiry_defaults_are_resolved(tmp_path):
    compile_config = OpenVikingConfig.from_dict(
        {
            "service_name": "compile",
            "storage": {"workspace": str(tmp_path / "compile")},
            "compile_api": {
                "scheduler_enabled": True,
                "scheduler_backend": "sqlite",
            },
        }
    )
    assert compile_config.expiry.service_name == "compile"
    assert compile_config.expiry.sqlite.path == str(
        tmp_path / "compile" / "_system" / "expiry" / "expiry.db"
    )

    expiry_config = OpenVikingConfig.from_dict(
        {
            "service_name": "expiry",
            "storage": {"workspace": str(tmp_path / "expiry")},
            "expiry": {"sqlite": {}},
        }
    )
    assert expiry_config.expiry.service_name == "expiry"
    assert expiry_config.expiry.sqlite.path == str(
        tmp_path / "expiry" / "_system" / "expiry" / "expiry.db"
    )


def test_snapshot_gc_can_use_sqlite_expiry_defaults(tmp_path):
    config = OpenVikingConfig.from_dict(
        {
            "service_name": "snapshot",
            "storage": {"workspace": str(tmp_path)},
            "git": {
                "snapshot": {
                    "gc": {
                        "scheduler": "expiry",
                    }
                }
            },
            "expiry": {"sqlite": {}},
        }
    )

    assert config.uses_snapshot_gc_expiry()
    assert config.uses_expiry()
    assert not config.uses_redis_expiry()
    assert config.expiry.sqlite.path == str(
        tmp_path / "_system" / "expiry" / "expiry.db"
    )


def test_snapshot_gc_expiry_requires_storage_backend(tmp_path):
    with pytest.raises(
        ValueError,
        match="expiry.cache or expiry.sqlite is required when expiry scheduling is enabled",
    ):
        OpenVikingConfig.from_dict(
            {
                "storage": {"workspace": str(tmp_path)},
                "git": {
                    "snapshot": {
                        "gc": {
                            "scheduler": "expiry",
                        }
                    }
                },
                "expiry": {"service_name": "snapshot"},
            }
        )


def test_expiry_sqlite_optional_overrides(tmp_path):
    config = OpenVikingConfig.from_dict(
        {
            "storage": {"workspace": str(tmp_path)},
            "memory": {
                "session_auto_commit": {
                    "enabled": True,
                    "idle_backend": "sqlite",
                }
            },
            "expiry": {
                "sqlite": {
                    "busy_timeout_ms": 10000,
                }
            },
        }
    )

    assert config.expiry.sqlite.path == str(
        tmp_path / "_system" / "expiry" / "expiry.db"
    )
    assert config.expiry.sqlite.busy_timeout_ms == 10000


@pytest.mark.parametrize("explicit_path", [False, True])
def test_workspace_override_updates_only_derived_expiry_sqlite_path(
    tmp_path, monkeypatch, explicit_path
):
    initial = tmp_path / "initial"
    final = tmp_path / "final"
    configured = tmp_path / "configured" / "expiry.db"
    sqlite = {"path": str(configured)} if explicit_path else {}
    config = OpenVikingConfig.from_dict(
        {
            "storage": {"workspace": str(initial)},
            "memory": {
                "session_auto_commit": {
                    "enabled": True,
                    "idle_backend": "sqlite",
                }
            },
            "expiry": {"sqlite": sqlite},
        }
    )
    monkeypatch.setattr(
        "openviking_cli.utils.config.open_viking_config.get_openviking_config",
        lambda: config,
    )

    initialized = initialize_openviking_config(path=str(final))

    expected = configured if explicit_path else final / "_system" / "expiry" / "expiry.db"
    assert initialized.expiry.sqlite.path == str(expected)


def test_expiry_rejects_mixed_or_mismatched_backends(tmp_path):
    path = str((tmp_path / "expiry.db").resolve())
    with pytest.raises(ValueError, match="mutually exclusive"):
        ExpiryConfig(
            cache={"instance": "expiry"},
            sqlite={"path": path},
        )
    # A Redis override must still identify its named cache. Do not guess one.
    with pytest.raises(ValueError, match="requires expiry.cache"):
        OpenVikingConfig.model_validate(
            {
                "memory": {
                    "session_auto_commit": {
                        "enabled": True,
                        "idle_backend": "redis",
                    }
                },
                "expiry": {
                    "service_name": "test",
                    "sqlite": {"path": path},
                },
            }
        )
    with pytest.raises(ValueError, match="same scheduler backend"):
        OpenVikingConfig.model_validate(
            {
                "memory": {
                    "session_auto_commit": {
                        "enabled": True,
                        "idle_backend": "sqlite",
                    }
                },
                "compile_api": {
                    "scheduler_enabled": True,
                    "scheduler_backend": "redis",
                },
                "expiry": {
                    "service_name": "test",
                    "sqlite": {"path": path},
                },
            }
        )


@pytest.mark.parametrize(
    ("store", "session", "compile_api", "result"),
    [
        (
            {"sqlite": {}},
            {"enabled": True},
            {"scheduler_enabled": True},
            ("sqlite", "sqlite", "sqlite", True),
        ),
        (
            {"sqlite": {}},
            {"enabled": True, "idle_backend": "local"},
            {},
            ("local", "sqlite", "sqlite", False),
        ),
        (
            {"cache": {"instance": "default"}},
            {"enabled": True},
            {},
            ("redis", "redis", "redis", True),
        ),
        (
            {"cache": {"instance": "default"}},
            {"enabled": True, "idle_backend": "sqlite"},
            {},
            ("sqlite", "redis", "sqlite", True),
        ),
        (
            {"cache": {"instance": "default"}},
            {},
            {"scheduler_enabled": True, "scheduler_backend": "sqlite"},
            ("redis", "sqlite", "sqlite", True),
        ),
        (
            {"shard_count": 4},
            {"enabled": True},
            {"scheduler_enabled": True, "scheduler_backend": "sqlite"},
            ("local", "sqlite", "sqlite", True),
        ),
        ({"sqlite": {}}, {}, {}, ("sqlite", "sqlite", "sqlite", False)),
        ({}, {"enabled": True}, {}, ("local", "redis", None, False)),
    ],
)
def test_expiry_store_is_an_inheritable_default(tmp_path, store, session, compile_api, result):
    config = OpenVikingConfig.from_dict(
        {
            "storage": {"workspace": str(tmp_path)},
            "cache": {
                "instances": {
                    "default": {"provider": "redis", "params": {"default_ttl_seconds": 0}}
                }
            },
            "expiry": store,
            "memory": {"session_auto_commit": session},
            "compile_api": compile_api,
        }
    )
    exported = config.to_dict()
    assert exported["expiry"] == store
    assert ("idle_backend" in exported["memory"]["session_auto_commit"]) == (
        "idle_backend" in session
    )
    assert ("scheduler_backend" in exported["compile_api"]) == ("scheduler_backend" in compile_api)
    for c in (config, OpenVikingConfig.from_dict(exported)):
        assert (
            c.memory.session_auto_commit.idle_backend,
            c.compile_api.scheduler_backend,
            c.expiry.storage_backend(),
            c.uses_expiry(),
        ) == result
        assert not c.uses_snapshot_gc_expiry()
    assert not (tmp_path / "_system" / "expiry" / "expiry.db").exists()


@pytest.mark.parametrize(
    "other",
    [
        {"compile_api": {"scheduler_enabled": True}},
        {"git": {"snapshot": {"gc": {"scheduler": "expiry"}}}},
    ],
)
def test_active_consumers_must_agree_on_shared_store(tmp_path, other):
    with pytest.raises(ValueError, match="same scheduler backend"):
        OpenVikingConfig.from_dict(
            {
                "storage": {"workspace": str(tmp_path)},
                "expiry": {"cache": {"instance": "default"}},
                "memory": {"session_auto_commit": {"enabled": True, "idle_backend": "sqlite"}},
                **other,
            }
        )
