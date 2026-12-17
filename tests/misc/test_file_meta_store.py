# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Compatibility of the single File selector and legacy metadata configuration."""

import json
from unittest.mock import Mock

import pytest

from openviking.resource.watch_store_file import FileWatchStore
from openviking.server.config import load_server_config
from openviking.service.task_store import PersistentTaskStore
from openviking_cli.utils.config import meta_store_config
from openviking_cli.utils.config.open_viking_config import OpenVikingConfig
from openviking_cli.utils.config.storage_config import StorageConfig


def _account(tmp_path, data):
    path = tmp_path / "ov.conf"
    path.write_text(json.dumps(data))
    return load_server_config(str(path)).account_store


@pytest.fixture
def warning(monkeypatch):
    logger = Mock()
    monkeypatch.setattr(meta_store_config, "logger", logger)
    return logger.warning


@pytest.mark.parametrize(
    "params", [{}, {"read_only": True, "watch_enabled": True, "watch_interval_seconds": 10}]
)
def test_file_meta_store_selects_all_four_stores(tmp_path, warning, params):
    data = {
        "storage": {"workspace": str(tmp_path), "meta_store": {"provider": " File "}},
        "server": {"account_store": {"bootstrap_default_account": False, "params": params}},
    }
    config = OpenVikingConfig.from_dict(data)
    saved = config.to_dict()["storage"]
    assert not {"task_store", "watch_store", "compile_store"}.intersection(saved)
    storage = OpenVikingConfig.from_dict({"storage": saved}).storage
    assert storage.meta_store.provider == "file"
    # Passing no AGFS client also checks that explicit File bypasses auto-detection.
    assert isinstance(storage.build_task_tracker(None)._store, PersistentTaskStore)
    assert isinstance(
        storage.build_watch_store(service_name="test", viking_fs=Mock()), FileWatchStore
    )
    assert storage.build_compile_store("test") is None
    account = _account(tmp_path, data)
    assert account.provider == "file"
    assert account.params == params
    assert not account.bootstrap_default_account
    assert not list(tmp_path.rglob("*.db"))
    warning.assert_not_called()


@pytest.mark.parametrize("name", ["task_store", "watch_store", "compile_store"])
def test_file_meta_store_conflicts_with_per_store_config(tmp_path, name):
    with pytest.raises(ValueError, match="cannot be combined"):
        StorageConfig(workspace=str(tmp_path), meta_store={"provider": "file"}, **{name: {}})


@pytest.mark.parametrize("account", [{"provider": "file"}, {"params": {"path": "accounts.db"}}])
def test_file_meta_store_rejects_account_backend(tmp_path, account):
    with pytest.raises(ValueError, match="storage.meta_store"):
        _account(
            tmp_path,
            {"server": {"account_store": account}, "storage": {"meta_store": {"provider": "file"}}},
        )


@pytest.mark.parametrize(
    "meta",
    [
        {"provider": "file", "params": {"token": "secret"}},
        {"provider": "http"},
        {"provider": "sqlite"},
    ],
)
def test_only_file_accepts_omitted_params(meta):
    with pytest.raises(ValueError) as exc:
        meta_store_config.MetaStoreConfig.model_validate(meta)
    assert "secret" not in str(exc.value)


def test_deprecations_are_for_explicit_backends_only(tmp_path, warning):
    StorageConfig(workspace=str(tmp_path))
    _account(tmp_path, {"server": {"account_store": {"bootstrap_default_account": False}}})
    warning.assert_not_called()
    storage = StorageConfig(
        workspace=str(tmp_path),
        task_store={"provider": "file"},
        watch_store={"provider": "postgres", "params": {"password": "sensitive"}},
        compile_store={"provider": "sqlite"},
    )
    assert storage.watch_store.provider == "postgres"
    assert storage.compile_store.provider == "sqlite"
    assert isinstance(storage.build_task_tracker(None)._store, PersistentTaskStore)
    assert (
        _account(tmp_path, {"server": {"account_store": {"provider": "file"}}}).provider == "file"
    )
    assert warning.call_count == 2
    messages = " ".join(call.args[0] % call.args[1:] for call in warning.call_args_list)
    for field in (
        "server.account_store",
        "storage.task_store",
        "storage.watch_store",
        "storage.compile_store",
    ):
        assert field in messages
    assert "storage.meta_store" in messages and "next version" in messages
    assert "sensitive" not in messages


def test_default_config_round_trip_preserves_task_detection(tmp_path, warning, monkeypatch):
    from openviking.service.task_store_sqlite import SQLiteTaskWorkStore

    config = OpenVikingConfig.from_dict({"storage": {"workspace": str(tmp_path)}})
    restored = OpenVikingConfig.from_dict(config.to_dict()).storage
    probe = Mock(return_value=False)
    monkeypatch.setattr(PersistentTaskStore, "has_task_store", probe)
    assert isinstance(restored.build_task_tracker(None)._store, SQLiteTaskWorkStore)
    probe.assert_called_once_with(None)
    warning.assert_not_called()


def test_explicit_file_remains_explicit_on_legacy_round_trip(tmp_path):
    config = OpenVikingConfig.from_dict(
        {"storage": {"workspace": str(tmp_path), "task_store": {"provider": "file"}}}
    )
    storage = OpenVikingConfig.from_dict(config.to_dict()).storage
    assert isinstance(storage.build_task_tracker(None)._store, PersistentTaskStore)
