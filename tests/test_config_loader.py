# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Tests for config_loader utilities."""

import json
import logging
import re
from logging.handlers import QueueHandler
from pathlib import Path

import pytest

from openviking_cli.utils.config import (
    OPENVIKING_CONFIG_ENV,
)
from openviking_cli.utils.config.config_loader import (
    UnsetEnvironmentReferenceError,
    load_json_config,
    require_config,
    resolve_config_path,
)
from openviking_cli.utils.config.open_viking_config import (
    CompileApiConfig,
    OpenVikingConfig,
    ParserApiConfig,
)
from openviking_cli.utils.config.parser_config import CodeHostingConfig, DirectoryConfig
from openviking_cli.utils.config.queue_worker_config import QueueWorkersConfig


class TestResolveConfigPath:
    """Tests for resolve_config_path."""

    def test_explicit_path_exists(self, tmp_path):
        conf = tmp_path / "test.conf"
        conf.write_text("{}")
        result = resolve_config_path(str(conf), "UNUSED_ENV", "unused.conf")
        assert result == conf

    def test_explicit_path_not_exists(self, tmp_path):
        result = resolve_config_path(
            str(tmp_path / "nonexistent.conf"), "UNUSED_ENV", "unused.conf"
        )
        assert result is None

    def test_env_var_path(self, tmp_path, monkeypatch):
        conf = tmp_path / "env.conf"
        conf.write_text("{}")
        monkeypatch.setenv("TEST_CONFIG_ENV", str(conf))
        result = resolve_config_path(None, "TEST_CONFIG_ENV", "unused.conf")
        assert result == conf

    def test_env_var_path_not_exists(self, monkeypatch):
        monkeypatch.setenv("TEST_CONFIG_ENV", "/nonexistent/path.conf")
        result = resolve_config_path(None, "TEST_CONFIG_ENV", "unused.conf")
        assert result is None

    def test_default_path(self, tmp_path, monkeypatch):
        import openviking_cli.utils.config.config_loader as loader

        conf = tmp_path / "ov.conf"
        conf.write_text("{}")
        monkeypatch.setattr(loader, "DEFAULT_CONFIG_DIR", tmp_path)
        monkeypatch.delenv("TEST_CONFIG_ENV", raising=False)
        result = resolve_config_path(None, "TEST_CONFIG_ENV", "ov.conf")
        assert result == conf

    def test_nothing_found(self, monkeypatch):
        monkeypatch.delenv("TEST_CONFIG_ENV", raising=False)
        result = resolve_config_path(None, "TEST_CONFIG_ENV", "nonexistent.conf")
        # May or may not be None depending on whether ~/.openviking/nonexistent.conf exists
        # but for a random filename it should be None
        assert result is None

    def test_explicit_takes_priority_over_env(self, tmp_path, monkeypatch):
        explicit = tmp_path / "explicit.conf"
        explicit.write_text('{"source": "explicit"}')
        env_conf = tmp_path / "env.conf"
        env_conf.write_text('{"source": "env"}')
        monkeypatch.setenv("TEST_CONFIG_ENV", str(env_conf))
        result = resolve_config_path(str(explicit), "TEST_CONFIG_ENV", "unused.conf")
        assert result == explicit


class TestLoadJsonConfig:
    """Tests for load_json_config."""

    def test_valid_json(self, tmp_path):
        conf = tmp_path / "test.conf"
        conf.write_text('{"key": "value", "num": 42}')
        data = load_json_config(conf)
        assert data == {"key": "value", "num": 42}

    def test_file_not_found(self, tmp_path):
        with pytest.raises(FileNotFoundError):
            load_json_config(tmp_path / "nonexistent.conf")

    def test_invalid_json(self, tmp_path):
        conf = tmp_path / "bad.conf"
        conf.write_text("not valid json {{{")
        with pytest.raises(ValueError, match="Invalid JSON"):
            load_json_config(conf)

    def test_expands_environment_variables(self, tmp_path, monkeypatch):
        conf = tmp_path / "env.conf"
        conf.write_text('{"api_key": "${TEST_API_KEY}"}')
        monkeypatch.setenv("TEST_API_KEY", "sk-test-123")

        data = load_json_config(conf)

        assert data == {"api_key": "sk-test-123"}

    def test_unset_environment_reference_fails_with_name_and_key(self, tmp_path, monkeypatch):
        monkeypatch.delenv("OV_TEST_MISSING_KEY", raising=False)
        conf = tmp_path / "ov.conf"
        conf.write_text(
            '{"server": {"root_api_key": "${OV_TEST_MISSING_KEY}"},'
            ' "items": [{"api_key": "${OV_TEST_MISSING_KEY}"}]}'
        )
        with pytest.raises(UnsetEnvironmentReferenceError) as excinfo:
            load_json_config(conf)
        message = str(excinfo.value)
        assert "OV_TEST_MISSING_KEY (at server.root_api_key)" in message

    def test_unset_reference_in_unquoted_value_names_key(self, tmp_path, monkeypatch):
        monkeypatch.delenv("OV_TEST_MISSING_NUM", raising=False)
        conf = tmp_path / "ov.conf"
        conf.write_text('{"server": {"workers": ${OV_TEST_MISSING_NUM}}}')
        with pytest.raises(ValueError, match=r"OV_TEST_MISSING_NUM \(at server\.workers\)"):
            load_json_config(conf)

    def test_unset_bare_and_defaulted_references_are_not_errors(self, tmp_path, monkeypatch):
        monkeypatch.delenv("OV_TEST_UNSET_A", raising=False)
        monkeypatch.delenv("OV_TEST_UNSET_B", raising=False)
        conf = tmp_path / "ov.conf"
        conf.write_text('{"a": "$OV_TEST_UNSET_A", "b": "${OV_TEST_UNSET_B:-fallback}"}')
        data = load_json_config(conf)
        assert data["a"] == "$OV_TEST_UNSET_A"
        assert data["b"] == "${OV_TEST_UNSET_B:-fallback}"

    def test_unset_reference_in_inline_reporting_stays_literal(self, tmp_path, monkeypatch):
        monkeypatch.delenv("OV_TEST_MISSING_REPORT", raising=False)
        reporting = {"kafka": {"password": "${OV_TEST_MISSING_REPORT}"}}
        conf = tmp_path / "ov.conf"
        conf.write_text(json.dumps({"server": {"observability": {"reporting": reporting}}}))
        data = load_json_config(conf)
        assert data["server"]["observability"]["reporting"] == reporting

    def test_only_inline_reporting_uses_literal_values(self, tmp_path, monkeypatch):
        monkeypatch.setenv("TEST_API_KEY", "expanded-key")
        reporting = {"kafka": {"password": "${TEST_API_KEY}", "$TEST_API_KEY": "$TEST_API_KEY"}}
        conf = tmp_path / "ov.conf"
        conf.write_text(
            json.dumps(
                {
                    "server": {
                        "observability": {
                            "reporting": reporting,
                            "traces": {"headers": {"api-key": "${TEST_API_KEY}"}},
                        }
                    },
                    "reporting": reporting,
                    "items": [{"server": {"observability": {"reporting": reporting}}}],
                }
            )
        )
        data = load_json_config(conf)
        assert data["server"]["observability"]["reporting"] == reporting
        assert data["server"]["observability"]["traces"]["headers"]["api-key"] == "expanded-key"
        assert data["reporting"]["kafka"]["password"] == "expanded-key"
        assert (
            data["items"][0]["server"]["observability"]["reporting"]["kafka"]["password"]
            == "expanded-key"
        )

    def test_business_json_escapes_keep_original_expansion_semantics(self, tmp_path, monkeypatch):
        monkeypatch.setenv("TEST_API_KEY", "expanded-key")
        conf = tmp_path / "ov.conf"
        conf.write_text(
            '{"server":{"observability":{"reporting":{"kafka":{"password":"$TEST_API_KEY"}}}},'
            '"literal":"\\u0024TEST_API_KEY","expanded":"${TEST_API_KEY}"}'
        )
        data = load_json_config(conf)
        assert data["literal"] == "$TEST_API_KEY"
        assert data["expanded"] == "expanded-key"
        assert data["server"]["observability"]["reporting"]["kafka"]["password"] == "$TEST_API_KEY"

    def test_reporting_literals_survive_windows_expansion(self, tmp_path, monkeypatch):
        import ntpath
        import os

        monkeypatch.setenv("TEST_API_KEY", "expanded-key")
        reporting = {"kafka": {"password": "$TEST_API_KEY-${TEST_API_KEY}-%TEST_API_KEY%"}}
        conf = tmp_path / "ov.conf"
        conf.write_text(
            json.dumps(
                {
                    "server": {"observability": {"reporting": reporting}},
                    "api_key": "%TEST_API_KEY%",
                }
            )
        )
        monkeypatch.setattr(os.path, "expandvars", ntpath.expandvars)
        data = load_json_config(conf)
        assert data["server"]["observability"]["reporting"] == reporting
        assert data["api_key"] == "expanded-key"


class TestRequireConfig:
    """Tests for require_config."""

    def test_loads_existing_config(self, tmp_path):
        conf = tmp_path / "test.conf"
        conf.write_text('{"url": "http://localhost:1933"}')
        data = require_config(str(conf), "UNUSED_ENV", "unused.conf", "test")
        assert data["url"] == "http://localhost:1933"

    def test_raises_on_missing(self, monkeypatch):
        monkeypatch.delenv("TEST_MISSING_ENV", raising=False)
        with pytest.raises(FileNotFoundError, match="configuration file not found"):
            require_config(None, "TEST_MISSING_ENV", "nonexistent_file.conf", "test")


def test_runtime_concurrency_uses_scope_specific_defaults():
    config = OpenVikingConfig.from_dict({})

    assert config.queue_workers.idle_poll_interval_seconds == 0.2
    assert config.queue_workers.max_idle_poll_interval_seconds is None
    assert config.queue_workers.external_parse.max_concurrent == 4
    assert config.queue_workers.add_resource.max_concurrent == 4
    assert config.queue_workers.reindex.max_concurrent == 4
    assert config.queue_workers.session_commit.max_concurrent == 8
    assert config.queue_workers.external_task.max_concurrent == 10
    assert set(config.queue_workers.add_resource.__class__.model_fields) == {"max_concurrent"}
    assert "reindex" not in config.__class__.model_fields


def test_glob_uses_safe_defaults():
    config = OpenVikingConfig.from_dict({})

    assert config.glob.engine == "fs"
    assert config.glob.switch_to_remote_threshold == 100


def test_runtime_concurrency_accepts_separate_values():
    config = OpenVikingConfig.from_dict(
        {
            "queue_workers": {
                "idle_poll_interval_seconds": 5,
                "external_parse": {"max_concurrent": 9},
                "add_resource": {"max_concurrent": 7},
                "reindex": {"max_concurrent": 6},
                "session_commit": {"max_concurrent": 50},
                "external_task": {"max_concurrent": 11},
            },
        }
    )

    assert config.queue_workers.idle_poll_interval_seconds == 5
    assert config.queue_workers.max_idle_poll_interval_seconds is None
    assert config.queue_workers.external_parse.max_concurrent == 9
    assert config.queue_workers.add_resource.max_concurrent == 7
    assert config.queue_workers.reindex.max_concurrent == 6
    assert config.queue_workers.session_commit.max_concurrent == 50
    assert config.queue_workers.external_task.max_concurrent == 11
    assert set(config.queue_workers.add_resource.__class__.model_fields) == {"max_concurrent"}
    assert "reindex" not in config.__class__.model_fields


@pytest.mark.parametrize("value", [0, -1])
def test_queue_worker_concurrency_rejects_non_positive_value(value):
    with pytest.raises(ValueError) as exc_info:
        QueueWorkersConfig(reindex={"max_concurrent": value})

    assert exc_info.value.errors()[0]["type"] == "greater_than"


@pytest.mark.parametrize("value", [0, -1, float("inf"), float("nan")])
def test_queue_worker_idle_interval_requires_a_positive_finite_number(value):
    with pytest.raises(ValueError, match="idle_poll_interval_seconds"):
        QueueWorkersConfig(idle_poll_interval_seconds=value)


def test_queue_worker_max_idle_interval_accepts_valid_cap():
    config = OpenVikingConfig.from_dict(
        {
            "queue_workers": {
                "idle_poll_interval_seconds": 0.5,
                "max_idle_poll_interval_seconds": 2.0,
            }
        }
    )

    assert config.queue_workers.idle_poll_interval_seconds == 0.5
    assert config.queue_workers.max_idle_poll_interval_seconds == 2.0

    equal_cap = QueueWorkersConfig(
        idle_poll_interval_seconds=0.5,
        max_idle_poll_interval_seconds=0.5,
    )
    assert equal_cap.max_idle_poll_interval_seconds == 0.5


@pytest.mark.parametrize("value", [0, -1, float("inf"), float("nan")])
def test_queue_worker_max_idle_interval_requires_a_positive_finite_number(value):
    with pytest.raises(ValueError, match="max_idle_poll_interval_seconds"):
        QueueWorkersConfig(max_idle_poll_interval_seconds=value)


def test_queue_worker_max_idle_interval_rejects_cap_below_base_interval():
    with pytest.raises(ValueError, match="max_idle_poll_interval_seconds"):
        QueueWorkersConfig(
            idle_poll_interval_seconds=2.0,
            max_idle_poll_interval_seconds=0.5,
        )
    with pytest.raises(ValueError, match="max_idle_poll_interval_seconds"):
        QueueWorkersConfig(max_idle_poll_interval_seconds=0.1)


def test_parser_and_compile_api_validation():
    assert ParserApiConfig(max_concurrent=9) == ParserApiConfig()
    assert ParserApiConfig(enable=True, host="https://parser.example.test").api_key == ""
    with pytest.raises(ValueError, match="parser_api.host is required"):
        ParserApiConfig(enable=True)
    with pytest.raises(ValueError, match="compile_api.base_url must include scheme"):
        CompileApiConfig(base_url="compile.example.com")

    config = CompileApiConfig(
        base_url="https://compile.example.com/",
    )
    assert config.base_url == "https://compile.example.com"
    assert config.gateway_token == ""


def test_parser_api_upload_defaults():
    config = ParserApiConfig()

    assert config.enable_resumable_upload is False
    assert config.upload_simple_max_bytes == 512 * 1024 * 1024
    assert config.upload_part_size_bytes == 8 * 1024 * 1024


def test_directory_safety_limit_defaults():
    config = DirectoryConfig()

    assert config.max_files is None
    assert config.max_depth == 10
    assert config.max_concurrent == 4


def test_directory_safety_limits_load_from_parser_config():
    config = OpenVikingConfig.from_dict(
        {
            "parsers": {
                "directory": {
                    "max_files": None,
                    "max_depth": 5,
                    "max_concurrent": 2,
                }
            }
        }
    )

    assert config.directory.max_files is None
    assert config.directory.max_depth == 5
    assert config.directory.max_concurrent == 2


@pytest.mark.parametrize(
    "field",
    [
        "max_files",
        "max_depth",
        "max_concurrent",
    ],
)
def test_directory_safety_limits_reject_non_positive_values(field):
    with pytest.raises(ValueError, match=field):
        DirectoryConfig.from_dict({field: 0})


def test_generic_code_hosting_domains_include_supported_platforms():
    config = CodeHostingConfig()

    assert config.code_hosting_domains == [
        "github.com",
        "gitlab.com",
        "gitcode.com",
        "gitee.com",
        "bitbucket.org",
        "codeberg.org",
        "gitea.com",
        "atomgit.com",
        "git.sr.ht",
    ]


def test_example_config_loads_as_runtime_config():
    example_path = Path(__file__).resolve().parents[1] / "examples" / "ov.conf.example"

    config = OpenVikingConfig.from_dict(load_json_config(example_path))

    assert config.storage.agfs.backend == "local"


def test_example_code_hosting_domains_match_runtime_defaults():
    example_path = Path(__file__).resolve().parents[1] / "examples" / "ov.conf.example"
    example_text = example_path.read_text(encoding="utf-8")
    domains_match = re.search(
        r'"code_hosting_domains"\s*:\s*(\[[^\]]*\])',
        example_text,
    )

    assert domains_match is not None
    assert json.loads(domains_match.group(1)) == CodeHostingConfig().code_hosting_domains


def test_generic_code_hosting_domains_load_from_config():
    config = CodeHostingConfig.from_dict(
        {
            "code_hosting_domains": ["git.generic.example.com"],
        }
    )

    assert config.code_hosting_domains == ["git.generic.example.com"]


def test_openviking_config_handles_nested_parser_compatibility(monkeypatch):
    monkeypatch.setenv(OPENVIKING_CONFIG_ENV, "/tmp/codex-no-config.json")

    from openviking_cli.utils.config import open_viking_config as config_module
    from openviking_cli.utils.config.open_viking_config import (
        OpenVikingConfig,
        OpenVikingConfigSingleton,
    )

    errors: list[str] = []
    monkeypatch.setattr(
        config_module._get_config_logger(),
        "error",
        lambda message, *args, **kwargs: errors.append(message % args if args else message),
    )
    config = OpenVikingConfig.from_dict(
        {
            "embedding": {
                "dense": {
                    "provider": "openai",
                    "api_key": "test-key",
                    "model": "text-embedding-3-small",
                }
            },
            "parsers": {"excel": {"enable_process_pool": True}},
        }
    )

    assert config.anydoc.enabled is True
    assert any("Config field 'parsers.excel' was removed and is ignored" in item for item in errors)

    OpenVikingConfigSingleton.reset_instance()


def test_openviking_config_ignores_unknown_fields(monkeypatch, caplog):
    monkeypatch.setenv(OPENVIKING_CONFIG_ENV, "/tmp/codex-no-config.json")
    logger = logging.getLogger("openviking_cli.utils.config.open_viking_config")
    monkeypatch.setattr(logger, "handlers", [*logger.handlers, caplog.handler])
    caplog.set_level(logging.INFO, logger=logger.name)
    config = OpenVikingConfig.from_dict(
        {
            "retired_section": {"api_key": "test-secret"},
            "default_user": "alice",
            "glob": {"retired_field": True, "engine": "fs"},
            "memory": {"unknown_memory_field": "value", "session_skill_extraction_enabled": True},
            "storage": {"agfs": {"cache": {"enabled": True}}},
            "vlm": {
                "model": "test-model",
                "credentials": [
                    {"provider": "openai", "api_key": "test-secret", "retired_field": True}
                ],
            },
            "ingest": {
                "harnesses": {
                    "claude_code": {"enabled": True, "commit": {"keep_recent_count": 2}},
                    "codex": {
                        "retired_field": "test-secret",
                        "commit": {"retired_field": "test-secret"},
                    },
                },
                "memory_policy": {"custom_policy": {"value": "test-secret"}},
            },
            "parsers": {
                "markdwon": {},
                "memory": {"session_skill_extraction_enabled": False},
                "markdown": {"unknown_field": True, "max_heading_depth": 4},
                "code": {"unknown_field": True, "max_line_length": 120},
                "anydoc": {"unknown_field": True, "max_table_rows": 20},
            },
        }
    )

    assert config.default_user == "alice"
    assert config.glob.engine == "fs"
    assert config.memory.session_skill_extraction_enabled is True
    assert config.markdown.max_heading_depth == 4
    assert config.code.max_line_length == 120
    assert config.anydoc.max_table_rows == 20
    assert config.ingest.harnesses["claude_code"].enabled is True
    assert config.ingest.harnesses["claude_code"].commit.keep_recent_count == 2
    assert config.ingest.memory_policy == {"custom_policy": {"value": "test-secret"}}
    dumped = config.to_dict()
    assert "retired_section" not in dumped
    assert "retired_field" not in dumped["glob"]
    assert "unknown_memory_field" not in dumped["memory"]
    assert "cache" not in dumped["storage"]["agfs"]
    assert "unknown_field" not in dumped["markdown"]
    assert "retired_field" not in dumped["vlm"]["credentials"][0]
    assert "retired_field" not in dumped["ingest"]["harnesses"]["codex"]
    assert "retired_field" not in dumped["ingest"]["harnesses"]["codex"]["commit"]
    assert "unknown configuration fields ignored" in caplog.text
    assert "test-secret" not in caplog.text


def test_memory_extraction_output_format_defaults_to_python_and_accepts_json(monkeypatch):
    monkeypatch.setenv(OPENVIKING_CONFIG_ENV, "/tmp/codex-no-config.json")

    default_config = OpenVikingConfig.from_dict({})
    json_config = OpenVikingConfig.from_dict({"memory": {"extraction_output_format": "json"}})

    assert default_config.memory.extraction_output_format == "python"
    assert json_config.memory.extraction_output_format == "json"
    with pytest.raises(ValueError):
        OpenVikingConfig.from_dict({"memory": {"extraction_output_format": "yaml"}})


def test_memory_maintenance_review_tokens_defaults_and_validates(monkeypatch):
    monkeypatch.setenv(OPENVIKING_CONFIG_ENV, "/tmp/codex-no-config.json")

    default_config = OpenVikingConfig.from_dict({})
    custom_config = OpenVikingConfig.from_dict({"memory": {"maintenance_review_tokens": 4096}})

    assert default_config.memory.maintenance_review_tokens == 1000
    assert custom_config.memory.maintenance_review_tokens == 4096
    with pytest.raises(ValueError):
        OpenVikingConfig.from_dict({"memory": {"maintenance_review_tokens": 0}})


def test_openviking_config_ignores_deprecated_memory_version(monkeypatch):
    monkeypatch.setenv(OPENVIKING_CONFIG_ENV, "/tmp/codex-no-config.json")

    from openviking_cli.utils.config.open_viking_config import (
        OpenVikingConfig,
        OpenVikingConfigSingleton,
    )

    config = OpenVikingConfig.from_dict({})
    assert config.memory.version == "v3"

    for configured_version in ("v1", "v2", "v3", "unsupported"):
        config = OpenVikingConfig.from_dict({"memory": {"version": configured_version}})
        assert config.memory.version == "v3"

    OpenVikingConfigSingleton.reset_instance()


def test_openviking_config_ignores_deprecated_agent_memory_enabled(monkeypatch):
    monkeypatch.setenv(OPENVIKING_CONFIG_ENV, "/tmp/codex-no-config.json")

    from openviking_cli.utils.config.open_viking_config import (
        OpenVikingConfig,
        OpenVikingConfigSingleton,
    )

    legacy_config = OpenVikingConfig.from_dict({"memory": {"agent_memory_enabled": False}})
    working_memory_config = OpenVikingConfig.from_dict(
        {"memory": {"working_memory_enabled": False}}
    )
    experimental_config = OpenVikingConfig.from_dict(
        {"memory": {"experimental_memory_switch": True}}
    )

    assert not hasattr(legacy_config.memory, "agent_memory_enabled")
    assert not hasattr(working_memory_config.memory, "working_memory_enabled")
    assert experimental_config.memory.experimental_memory_switch is True

    OpenVikingConfigSingleton.reset_instance()


def test_openviking_config_ignores_deprecated_code_summary_mode(monkeypatch):
    monkeypatch.setenv(OPENVIKING_CONFIG_ENV, "/tmp/codex-no-config.json")

    config = OpenVikingConfig.from_dict(
        {"parsers": {"code": {"code_summary_mode": "llm", "max_line_length": 120}}}
    )

    assert config.code.max_line_length == 120
    assert "code_summary_mode" not in config.to_dict()["code"]


def test_openviking_config_transaction_redo_recovery_enabled_defaults_true(monkeypatch):
    monkeypatch.setenv(OPENVIKING_CONFIG_ENV, "/tmp/codex-no-config.json")

    from openviking_cli.utils.config.open_viking_config import (
        OpenVikingConfig,
        OpenVikingConfigSingleton,
    )

    config = OpenVikingConfig.from_dict({})

    assert config.storage.transaction.redo_recovery_enabled is True

    OpenVikingConfigSingleton.reset_instance()


def test_openviking_config_transaction_redo_recovery_enabled_can_be_disabled(monkeypatch):
    monkeypatch.setenv(OPENVIKING_CONFIG_ENV, "/tmp/codex-no-config.json")

    from openviking_cli.utils.config.open_viking_config import (
        OpenVikingConfig,
        OpenVikingConfigSingleton,
    )

    config = OpenVikingConfig.from_dict(
        {"storage": {"transaction": {"redo_recovery_enabled": False}}}
    )

    assert config.storage.transaction.redo_recovery_enabled is False

    OpenVikingConfigSingleton.reset_instance()


def test_openviking_config_singleton_preserves_value_error_for_bad_config(tmp_path, monkeypatch):
    monkeypatch.setenv(OPENVIKING_CONFIG_ENV, "/tmp/codex-no-config.json")

    from openviking_cli.utils.config.open_viking_config import OpenVikingConfigSingleton

    config_path = tmp_path / "ov.conf"
    config_path.write_text('{"retrieval": {"recall_intent_timeout_s": 0}}')

    OpenVikingConfigSingleton.reset_instance()
    with pytest.raises(ValueError, match="retrieval.recall_intent_timeout_s"):
        OpenVikingConfigSingleton.initialize(config_path=str(config_path))
    OpenVikingConfigSingleton.reset_instance()


def test_openviking_config_singleton_loads_utf8_bom_config(tmp_path, monkeypatch):
    monkeypatch.setenv(OPENVIKING_CONFIG_ENV, "/tmp/codex-no-config.json")

    from openviking_cli.utils.config import open_viking_config as config_module

    class _ConfigStub:
        default_account = "default"

    loaded = {}

    def _from_dict(data):
        loaded.update(data)
        return _ConfigStub()

    monkeypatch.setattr(config_module.OpenVikingConfig, "from_dict", _from_dict)

    config_path = tmp_path / "ov.conf"
    config_path.write_text("\ufeff{}", encoding="utf-8")

    config_module.OpenVikingConfigSingleton.reset_instance()
    config = config_module.OpenVikingConfigSingleton.initialize(config_path=str(config_path))

    assert config.default_account == "default"
    assert loaded == {}

    config_module.OpenVikingConfigSingleton.reset_instance()


def test_require_config_missing_message_uses_openviking_ai_docs(tmp_path, monkeypatch):
    import openviking_cli.utils.config.config_loader as loader

    monkeypatch.delenv("TEST_MISSING_ENV", raising=False)
    monkeypatch.setattr(loader, "DEFAULT_CONFIG_DIR", tmp_path / "user")
    monkeypatch.setattr(loader, "SYSTEM_CONFIG_DIR", tmp_path / "system")

    with pytest.raises(FileNotFoundError, match=r"https://openviking\.ai/docs"):
        loader.require_config(None, "TEST_MISSING_ENV", "missing.conf", "test")


def test_load_server_config_missing_message_uses_openviking_ai_docs(tmp_path, monkeypatch):
    import openviking.server.config as server_config
    import openviking_cli.utils.config.config_loader as loader

    monkeypatch.delenv(OPENVIKING_CONFIG_ENV, raising=False)
    monkeypatch.setattr(loader, "DEFAULT_CONFIG_DIR", tmp_path / "user")
    monkeypatch.setattr(loader, "SYSTEM_CONFIG_DIR", tmp_path / "system")
    monkeypatch.setattr(server_config, "DEFAULT_CONFIG_DIR", tmp_path / "user")
    monkeypatch.setattr(server_config, "SYSTEM_CONFIG_DIR", tmp_path / "system")

    with pytest.raises(FileNotFoundError, match=r"https://openviking\.ai/docs"):
        server_config.load_server_config()


def test_openviking_config_singleton_missing_message_uses_openviking_ai_docs(tmp_path, monkeypatch):
    import openviking_cli.utils.config.config_loader as loader
    import openviking_cli.utils.config.open_viking_config as config_module
    from openviking_cli.utils.config.open_viking_config import OpenVikingConfigSingleton

    monkeypatch.delenv(OPENVIKING_CONFIG_ENV, raising=False)
    monkeypatch.setattr(loader, "DEFAULT_CONFIG_DIR", tmp_path / "user")
    monkeypatch.setattr(loader, "SYSTEM_CONFIG_DIR", tmp_path / "system")
    monkeypatch.setattr(config_module, "DEFAULT_CONFIG_DIR", tmp_path / "user")
    monkeypatch.setattr(config_module, "SYSTEM_CONFIG_DIR", tmp_path / "system")

    OpenVikingConfigSingleton.reset_instance()
    try:
        with pytest.raises(FileNotFoundError, match=r"https://openviking\.ai/docs"):
            OpenVikingConfigSingleton.get_instance()
    finally:
        OpenVikingConfigSingleton.reset_instance()


def test_openviking_config_singleton_initialize_missing_message_uses_openviking_ai_docs(
    tmp_path, monkeypatch
):
    import openviking_cli.utils.config.config_loader as loader
    import openviking_cli.utils.config.open_viking_config as config_module
    from openviking_cli.utils.config.open_viking_config import OpenVikingConfigSingleton

    monkeypatch.delenv(OPENVIKING_CONFIG_ENV, raising=False)
    monkeypatch.setattr(loader, "DEFAULT_CONFIG_DIR", tmp_path / "user")
    monkeypatch.setattr(loader, "SYSTEM_CONFIG_DIR", tmp_path / "system")
    monkeypatch.setattr(config_module, "DEFAULT_CONFIG_DIR", tmp_path / "user")
    monkeypatch.setattr(config_module, "SYSTEM_CONFIG_DIR", tmp_path / "system")

    OpenVikingConfigSingleton.reset_instance()
    try:
        with pytest.raises(FileNotFoundError, match=r"https://openviking\.ai/docs"):
            OpenVikingConfigSingleton.initialize()
    finally:
        OpenVikingConfigSingleton.reset_instance()


def test_early_logger_initialization_is_reconfigured_to_file_output(tmp_path, monkeypatch):
    from openviking_cli.utils import logger as logger_module
    from openviking_cli.utils.config.open_viking_config import OpenVikingConfigSingleton

    logger_name = "openviking.test.early_init"
    for name in ("openviking", "uvicorn", "uvicorn.error", "uvicorn.access", logger_name):
        logger = logging.getLogger(name)
        for handler in logger.handlers:
            handler.close()
        logger.handlers.clear()
        logger.propagate = True
    logger_module._shared_log_handler = None
    logger_module._shared_log_handler_key = None
    logger_module._stop_std_stream_listeners()

    OpenVikingConfigSingleton.reset_instance()
    monkeypatch.setenv("OPENVIKING_CONFIG_FILE", "/tmp/codex-no-config.json")

    early_logger = logger_module.get_logger(logger_name)
    openviking_root = logging.getLogger("openviking")
    assert early_logger.handlers == []
    assert any(isinstance(h, QueueHandler) for h in openviking_root.handlers)

    config_path = tmp_path / "ov.conf"
    config_path.write_text(
        (
            "{"
            '"storage": {"workspace": "%s"}, '
            '"log": {"output": "file", "level": "INFO", '
            '"rotation": false, "rotation_days": 7, '
            '"rotation_interval": "midnight"}'
            "}"
        )
        % str(tmp_path).replace("\\", "\\\\"),
        encoding="utf-8",
    )

    try:
        OpenVikingConfigSingleton.initialize(config_path=str(config_path))
        refreshed_logger = logger_module.get_logger(logger_name)
        logger_module.configure_uvicorn_logging()
        openviking_root = logging.getLogger("openviking")
        uvicorn_root = logging.getLogger("uvicorn")
        uvicorn_access = logging.getLogger("uvicorn.access")
        assert refreshed_logger.handlers == []
        assert uvicorn_access.handlers == []
        assert any(isinstance(h, logging.FileHandler) for h in openviking_root.handlers)
        assert not any(type(h) is logging.StreamHandler for h in openviking_root.handlers)
        assert openviking_root.handlers == uvicorn_root.handlers

        refreshed_logger.info("child-line")
        logging.getLogger("uvicorn.error").info("uvicorn-line")
        for handler in openviking_root.handlers:
            handler.flush()

        content = (tmp_path / "log" / "openviking.log").read_text(encoding="utf-8")
        assert content.count("child-line") == 1
        assert content.count("uvicorn-line") == 1
    finally:
        for name in ("openviking", "uvicorn", "uvicorn.error", "uvicorn.access", logger_name):
            logger = logging.getLogger(name)
            for handler in logger.handlers:
                handler.close()
            logger.handlers.clear()
            logger.propagate = True
        logger_module._shared_log_handler = None
        logger_module._shared_log_handler_key = None
        logger_module._stop_std_stream_listeners()
        OpenVikingConfigSingleton.reset_instance()
