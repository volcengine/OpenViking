# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

import json

import pytest

from openviking.server.config import (
    ServerConfig,
    get_server_url_from_server_data,
    load_bot_gateway_token,
    load_server_config,
)
from openviking_cli.utils.config.open_viking_config import OpenVikingConfig


@pytest.fixture(params=["server", "openviking"])
def metadata_config_loader(request, tmp_path):
    def load(data):
        if request.param == "openviking":
            return OpenVikingConfig.from_dict(data)
        path = tmp_path / "ov.conf"
        path.write_text(json.dumps(data))
        return load_server_config(str(path))

    return load


@pytest.mark.parametrize("field", ["task_store", "watch_store", "compile_store"])
@pytest.mark.parametrize(
    "value", [None, {}, {"provider": "mysql", "params": {"password": "legacy-private-password"}}]
)
@pytest.mark.parametrize("unified", [False, True])
def test_metadata_loaders_reject_explicit_legacy_stores(
    metadata_config_loader, field, value, unified
):
    storage = {field: value}
    if unified:
        storage["meta_store"] = {"provider": "file"}
    with pytest.raises(ValueError) as error:
        metadata_config_loader({"storage": storage})
    message = str(error.value)
    assert f"storage.{field}" in message
    assert "no longer supported" in message
    assert "configure storage.meta_store instead" in message
    assert "legacy-private-password" not in message


@pytest.mark.parametrize(
    "provider",
    [
        None,
        "",
        "file",
        "sqlite",
        "mysql",
        "postgres",
        "http",
        "redis_mysql",
        "redis_postgres",
        "unknown",
    ],
)
def test_metadata_loaders_reject_legacy_account_provider(metadata_config_loader, provider):
    with pytest.raises(ValueError, match=r"server\.account_store\.provider.*storage\.meta_store"):
        metadata_config_loader({"server": {"account_store": {"provider": provider}}})


@pytest.mark.parametrize(
    "field", ["path", "host", "password", "credential_encryption_key", "mysql", "postgres", "cache"]
)
def test_metadata_loaders_reject_legacy_account_backend_params(metadata_config_loader, field):
    with pytest.raises(ValueError) as error:
        metadata_config_loader(
            {"server": {"account_store": {"params": {field: "legacy-private-value"}}}}
        )
    assert f"server.account_store.params.{field}" in str(error.value)
    assert "configure storage.meta_store instead" in str(error.value)
    assert "legacy-private-value" not in str(error.value)


@pytest.mark.parametrize("unified", [False, True])
def test_metadata_loaders_preserve_account_file_policy(metadata_config_loader, tmp_path, unified):
    data = {
        "storage": {"workspace": str(tmp_path)},
        "server": {
            "account_store": {
                "bootstrap_default_account": False,
                "params": {
                    "read_only": True,
                    "watch_enabled": False,
                    "watch_interval_seconds": 12,
                },
            }
        },
    }
    if unified:
        data["storage"]["meta_store"] = {"provider": "file"}
    config = metadata_config_loader(data)
    if isinstance(config, ServerConfig):
        assert config.account_store.provider == "file"
        assert not config.account_store.bootstrap_default_account
        assert config.account_store.params == data["server"]["account_store"]["params"]
    else:
        serialized = config.to_dict()
        assert not {"task_store", "watch_store", "compile_store"} & serialized["storage"].keys()
        assert (
            OpenVikingConfig.from_dict(serialized).storage.meta_store == config.storage.meta_store
        )


def test_load_server_config_ignores_unknown_fields(tmp_path):
    config_path = tmp_path / "ov.conf"
    config_path.write_text(
        json.dumps(
            {
                "server": {
                    "host": "0.0.0.0",
                    "prt": 9999,
                    "queuefs_scope": "process",
                    "observability": {
                        "metrics": {"exporters": {"prometheus": {"enabld": True, "enabled": False}}}
                    },
                }
            }
        )
    )

    config = load_server_config(str(config_path))

    assert config.host == "0.0.0.0"
    assert config.port == 1933
    assert config.observability.metrics.exporters.prometheus.enabled is False
    assert "prt" not in config.model_dump()
    assert "queuefs_scope" not in config.model_dump()


def test_load_server_config_reports_invalid_value_path(tmp_path):
    config_path = tmp_path / "ov.conf"
    config_path.write_text(json.dumps({"server": {"port": "abc"}}))

    with pytest.raises(ValueError, match=r"Invalid value for 'server\.port'"):
        load_server_config(str(config_path))


def test_load_server_config_preserves_supported_fields(tmp_path):
    config_path = tmp_path / "ov.conf"
    config_path.write_text(
        json.dumps(
            {
                "server": {
                    "host": "0.0.0.0",
                    "port": 1944,
                    "workers": 2,
                    "enable_task_history_cleanup": False,
                    "executor_threads": 48,
                    "timeout_keep_alive": 120,
                    "auth_mode": "trusted",
                    "with_bot": True,
                    "bot_api_url": "http://localhost:19999",
                    "observability": {"metrics": {"exporters": {"prometheus": {"enabled": True}}}},
                },
                "storage": {"agfs": {"queuefs": {"mode": "worker"}}},
                "encryption": {"enabled": True},
            }
        )
    )

    config = load_server_config(str(config_path))

    assert config.host == "0.0.0.0"
    assert config.port == 1944
    assert config.workers == 2
    assert config.enable_task_history_cleanup is False
    assert config.executor_threads == 48
    assert config.timeout_keep_alive == 120
    assert config.auth_mode == "trusted"
    assert config.with_bot is True
    assert config.bot_api_url == "http://localhost:19999"
    assert config.observability.metrics.exporters.prometheus.enabled is True
    assert config.encryption_enabled is True


def test_load_server_config_defaults(tmp_path):
    config_path = tmp_path / "ov.conf"
    config_path.write_text(json.dumps({"server": {"host": "0.0.0.0"}}))

    config = load_server_config(str(config_path))

    assert config.enable_task_history_cleanup is True
    assert config.timeout_keep_alive == 5
    assert config.executor_threads == 64


def test_load_server_config_rejects_negative_default_executor_size(tmp_path):
    config_path = tmp_path / "ov.conf"
    config_path.write_text(json.dumps({"server": {"executor_threads": -1}}))

    with pytest.raises(
        ValueError,
        match=r"server\.executor_threads",
    ):
        load_server_config(str(config_path))


def test_load_bot_gateway_token_reads_token_from_bot_gateway_section(tmp_path):
    config_path = tmp_path / "ov.conf"
    config_path.write_text(json.dumps({"bot": {"gateway": {"token": "gateway-token"}}}))

    assert load_bot_gateway_token(str(config_path)) == "gateway-token"


def test_server_config_get_effective_auth_mode():
    assert ServerConfig(auth_mode="trusted").get_effective_auth_mode() == "trusted"
    assert ServerConfig(root_api_key="root-key").get_effective_auth_mode() == "api_key"
    assert ServerConfig().get_effective_auth_mode() == "dev"


@pytest.mark.parametrize(
    "host, expected",
    [
        # IPv4 wildcard bind addresses are not connectable -> loopback.
        ("0.0.0.0", "127.0.0.1"),
        ("", "127.0.0.1"),
        ("*", "127.0.0.1"),
        # IPv6 wildcard bind addresses -> IPv6 loopback (bracketed for URLs).
        ("::", "[::1]"),
        ("::0", "[::1]"),
        ("[::]", "[::1]"),
        # Real IPv6 literals are bracketed but otherwise preserved.
        ("::1", "[::1]"),
        ("[::1]", "[::1]"),
        # Concrete reachable hosts pass through untouched.
        ("127.0.0.1", "127.0.0.1"),
        ("192.168.1.10", "192.168.1.10"),
        ("openviking.local", "openviking.local"),
    ],
)
def test_server_url_resolves_raw_and_runtime_bind_hosts(host, expected):
    raw = {"host": host, "port": 1933}
    validated = ServerConfig(host=host, port=1944)

    assert get_server_url_from_server_data(raw) == f"http://{expected}:1933"
    assert get_server_url_from_server_data(validated) == f"http://{expected}:1944"


def test_load_server_config_preserves_metrics_account_dimension_fields(tmp_path):
    config_path = tmp_path / "ov.conf"
    config_path.write_text(
        json.dumps(
            {
                "server": {
                    "observability": {
                        "metrics": {
                            "enabled": True,
                            "account_dimension": {
                                "enabled": True,
                                "max_active_accounts": 5,
                                "metric_allowlist": [
                                    "openviking_http_requests_total",
                                    "openviking_task_pending",
                                ],
                            },
                        }
                    }
                }
            }
        )
    )

    config = load_server_config(str(config_path))

    assert config.observability.metrics.enabled is True
    assert config.observability.metrics.account_dimension.enabled is True
    assert config.observability.metrics.account_dimension.max_active_accounts == 5
    assert config.observability.metrics.account_dimension.metric_allowlist == [
        "openviking_http_requests_total",
        "openviking_task_pending",
    ]


def test_load_server_config_preserves_otlp_headers_fields(tmp_path):
    config_path = tmp_path / "ov.conf"
    config_path.write_text(
        json.dumps(
            {
                "server": {
                    "observability": {
                        "traces": {
                            "enabled": True,
                            "headers": {
                                "X-ByteAPM-AppKey": "trace-appkey",
                            },
                        },
                        "logs": {
                            "enabled": True,
                            "headers": {
                                "X-ByteAPM-AppKey": "log-appkey",
                            },
                        },
                        "metrics": {
                            "enabled": True,
                            "exporters": {
                                "otel": {
                                    "enabled": True,
                                    "headers": {
                                        "X-ByteAPM-AppKey": "metric-appkey",
                                    },
                                }
                            },
                        },
                    }
                }
            }
        )
    )

    config = load_server_config(str(config_path))

    assert config.observability.traces.headers == {
        "X-ByteAPM-AppKey": "trace-appkey",
    }
    assert config.observability.logs.headers == {
        "X-ByteAPM-AppKey": "log-appkey",
    }
    assert config.observability.metrics.exporters.otel.headers == {
        "X-ByteAPM-AppKey": "metric-appkey",
    }


def test_load_server_config_trace_local_defaults(tmp_path):
    config_path = tmp_path / "ov.conf"
    config_path.write_text(
        json.dumps(
            {
                "server": {
                    "observability": {
                        "traces": {
                            "enabled": True,
                            "protocol": "local",
                        }
                    }
                }
            }
        )
    )

    config = load_server_config(str(config_path))

    traces = config.observability.traces
    assert traces.enabled is True
    assert traces.protocol == "local"
    assert traces.service_name == "openviking-server"
    assert traces.local_path == "~/.openviking/logs/traces.jsonl"
    assert traces.local_rotation_mb == 40
    assert traces.local_backup_count == 2
