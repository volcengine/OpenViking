# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Regression tests for Windows MAX_PATH handling when publishing Compile shards."""

import builtins
import errno
import os
import sys
from pathlib import Path

import pytest
from vikingbot.compile.pipeline_io import TaskFiles
from vikingbot.config.schema import Config, SessionKey
from vikingbot.sandbox.backends.direct import DirectBackend

MAX_PATH = 260
EXTENDED_PREFIX = "\\\\?\\"
_IS_WINDOWS = sys.platform == "win32"


def _deep_workspace(tmp_path: Path) -> Path:
    """Build a workspace where cache shard paths cross MAX_PATH but their parent does not."""
    workspace = tmp_path
    while len(str(workspace)) < 160:
        workspace = workspace / ("w" * 40)
    workspace.mkdir(parents=True)
    return workspace


def _simulate_windows_path_limit(monkeypatch) -> None:
    """Make host filesystem calls reject long unextended paths like Win32 does."""
    monkeypatch.setattr(os, "name", "nt")
    real_open = builtins.open
    real_write_text = Path.write_text
    real_replace = os.replace
    real_exists = os.path.exists
    real_isfile = os.path.isfile
    real_isdir = os.path.isdir
    real_makedirs = os.makedirs
    real_scandir = os.scandir

    def host_path(value):
        raw = os.fspath(value)
        if raw.startswith(EXTENDED_PREFIX):
            return raw if _IS_WINDOWS else raw[4:]
        if len(raw) >= MAX_PATH:
            raise FileNotFoundError(errno.ENOENT, os.strerror(errno.ENOENT), raw)
        return raw

    def guarded_open(file, *args, **kwargs):
        return real_open(host_path(file), *args, **kwargs)

    def guarded_write_text(self, data, encoding=None, errors=None, newline=None):
        return real_write_text(
            Path(host_path(self)), data, encoding=encoding, errors=errors, newline=newline
        )

    def guarded_replace(source, destination):
        return real_replace(host_path(source), host_path(destination))

    def guarded_exists(path):
        try:
            return real_exists(host_path(path))
        except FileNotFoundError:
            return False

    def guarded_isfile(path):
        try:
            return real_isfile(host_path(path))
        except FileNotFoundError:
            return False

    def guarded_isdir(path):
        try:
            return real_isdir(host_path(path))
        except FileNotFoundError:
            return False

    def guarded_makedirs(name, mode=0o777, exist_ok=False):
        return real_makedirs(host_path(name), mode=mode, exist_ok=exist_ok)

    def guarded_scandir(path="."):
        return real_scandir(host_path(path))

    monkeypatch.setattr(builtins, "open", guarded_open)
    monkeypatch.setattr(Path, "write_text", guarded_write_text)
    monkeypatch.setattr(os, "replace", guarded_replace)
    monkeypatch.setattr(os.path, "exists", guarded_exists)
    monkeypatch.setattr(os.path, "isfile", guarded_isfile)
    monkeypatch.setattr(os.path, "isdir", guarded_isdir)
    monkeypatch.setattr(os, "makedirs", guarded_makedirs)
    monkeypatch.setattr(os, "scandir", guarded_scandir)


def _backend(tmp_path: Path) -> DirectBackend:
    key = SessionKey(type="cli", channel_id="test", chat_id="long-paths")
    backend = DirectBackend(Config().sandbox, key, tmp_path)
    backend._running = True
    return backend


@pytest.mark.asyncio
async def test_task_files_publishes_cache_shard_beyond_max_path(tmp_path, monkeypatch):
    workspace = _deep_workspace(tmp_path)
    _simulate_windows_path_limit(monkeypatch)
    files = TaskFiles(_backend(workspace))
    key = "a" * 64
    value = {"result": "published"}

    reference = await files.put(f"cache/{key}", value)

    assert reference == f"__compile_staging__/pipeline/cache/{key}.json"
    assert await files.get(f"cache/{key}") == value
    cache = workspace / "__compile_staging__/pipeline/cache"
    assert [entry.name for entry in cache.iterdir()] == [f"{key}.json"]


@pytest.mark.asyncio
async def test_direct_backend_round_trips_long_relative_paths(tmp_path, monkeypatch):
    workspace = _deep_workspace(tmp_path)
    _simulate_windows_path_limit(monkeypatch)
    backend = _backend(workspace)
    relative = f"cache/{'b' * 64}.json"

    await backend.write_file(relative, "long path")

    assert await backend.read_file(relative) == "long path"
    assert ("cache", True) in await backend.list_dir(".")
    assert (f"{'b' * 64}.json", False) in await backend.list_dir("cache")
