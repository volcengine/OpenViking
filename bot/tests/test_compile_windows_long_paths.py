# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Exercise Compile long-path hardening with live and synthetic host paths."""

import builtins
import errno
import io
import os
import sys
from pathlib import Path
from types import SimpleNamespace

import pytest
from vikingbot.compile.hashing import content_hash, digest
from vikingbot.compile.models import COMPILE_DRAFT_ROOT
from vikingbot.compile.pipeline_io import PipelineResume, TaskFiles
from vikingbot.config.schema import Config, SessionKey
from vikingbot.sandbox import winpath
from vikingbot.sandbox.backends.direct import DirectBackend

MAX_PATH = 260
EXTENDED_PREFIX = "\\\\?\\"
_IS_WINDOWS = sys.platform == "win32"


def _deep_workspace(tmp_path: Path) -> Path:
    """Leave room for the staging directories while making long filenames cross MAX_PATH."""
    workspace = tmp_path
    while len(str(workspace)) < 160:
        workspace = workspace / ("w" * 40)
    workspace.mkdir(parents=True)
    return workspace


def _simulate_windows_path_limit(monkeypatch) -> None:
    """Make host filesystem calls reject long unextended paths like Win32 does."""
    # Exercise only the path converter's Windows branch, not pathlib's platform choice.
    monkeypatch.setattr(winpath, "os", SimpleNamespace(name="nt", path=os.path, fspath=os.fspath))
    real_open = builtins.open
    real_io_open = io.open
    real_replace = os.replace
    real_exists = os.path.exists
    real_isfile = os.path.isfile
    real_isdir = os.path.isdir
    real_makedirs = os.makedirs
    real_scandir = os.scandir

    def host_path(value):
        if isinstance(value, int):
            return value
        raw = os.fspath(value)
        if raw.startswith(EXTENDED_PREFIX):
            return raw if _IS_WINDOWS else raw[4:]
        if len(raw) >= MAX_PATH:
            raise FileNotFoundError(errno.ENOENT, os.strerror(errno.ENOENT), raw)
        return raw

    def guarded_open(file, *args, **kwargs):
        return real_open(host_path(file), *args, **kwargs)

    def guarded_io_open(file, *args, **kwargs):
        return real_io_open(host_path(file), *args, **kwargs)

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
    monkeypatch.setattr(io, "open", guarded_io_open)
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
@pytest.mark.parametrize(
    ("folder", "key"),
    [
        pytest.param("sources", "a" * 24, id="live-source-24hex"),
        pytest.param("cache", "b" * 64, id="synthetic-worst-case-64hex"),
    ],
)
async def test_task_files_publishes_shard_beyond_max_path(tmp_path, monkeypatch, folder, key):
    workspace = _deep_workspace(tmp_path)
    files = TaskFiles(_backend(workspace))
    value = {"text": "source text", "context": "source context"}
    expected = f"__compile_staging__/pipeline/{folder}/{key}.json"
    assert len(str(workspace / expected)) + len("." + "0" * 32 + ".tmp") >= MAX_PATH

    with monkeypatch.context() as patch:
        _simulate_windows_path_limit(patch)
        reference = await files.put(f"{folder}/{key}", value)
        stored = await files.get(f"{folder}/{key}")
        entries = await files.sandbox.list_dir(f"__compile_staging__/pipeline/{folder}")

    assert reference == expected
    assert stored == value
    assert entries == [(f"{key}.json", False)]


@pytest.mark.asyncio
@pytest.mark.parametrize("case", ["valid", "missing_sibling", "changed_content", "legacy"])
async def test_pipeline_resume_restores_long_draft_name(tmp_path, monkeypatch, case):
    root = _deep_workspace(tmp_path)
    attempt_id = "c" * 32
    name = f"notes-{'d' * 100}.md"
    relative = f"{COMPILE_DRAFT_ROOT}/{attempt_id}/output/{name}"
    retained = root / "cmp_previous" / relative
    assert len(str(retained)) >= MAX_PATH
    os.makedirs(winpath.extended_path(retained.parent), exist_ok=True)
    body = "# Retained draft"
    with open(winpath.extended_path(retained), "w", encoding="utf-8") as stream:
        stream.write(body)

    fields = {"source_refs": ["source-1"], "inputs": []}
    instructions = "Summarize source"
    identity = {"task_id": "cmp_previous", "attempt_id": attempt_id, "stage": "draft"}
    outputs = [name, "missing.md"] if case == "missing_sibling" else [name]
    result = {**identity, "kind": "draft_result", "content": "Draft summary", "outputs": outputs}
    if case != "legacy":
        expected = "# Previous version" if case == "changed_content" else body
        result["output_hash"] = digest({path: content_hash(expected) for path in outputs})
    resume = PipelineResume(
        root,
        {},
        [
            {**identity, **fields, "kind": "assignment", "content": instructions},
            result,
        ],
    )
    active = root / "cmp_active"
    active.mkdir()
    backend = _backend(active)
    runtime = SimpleNamespace(files=TaskFiles(backend), recovery_evidence=set())

    with monkeypatch.context() as patch:
        _simulate_windows_path_limit(patch)
        documents = await resume.drafts(runtime, "draft", instructions, fields)
        if case in {"missing_sibling", "changed_content"}:
            assert documents is None
            assert not os.path.exists(winpath.extended_path(active / relative))
            return
        assert documents is not None
        copied = await backend.read_file(relative)

    assert [(document.path, document.workspace_path) for document in documents] == [
        (name, relative)
    ]
    assert copied == body


@pytest.mark.asyncio
async def test_export_file_allows_relative_destination_without_parent(tmp_path, monkeypatch):
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    (workspace / "source.md").write_bytes(b"workspace export")
    monkeypatch.chdir(tmp_path)

    exported = await _backend(workspace).export_file("source.md", Path("file.md"))

    assert exported == len(b"workspace export")
    assert (tmp_path / "file.md").read_bytes() == b"workspace export"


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
