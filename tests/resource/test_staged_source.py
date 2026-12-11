# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Tests for durable resource staging over VikingFS."""

import asyncio

import pytest

from openviking.parse.accessors.local_accessor import LocalAccessor
from openviking.resource import staged_source
from openviking.resource.staged_source import StagedSource, stage_source
from openviking.storage.viking_fs import VikingFS
from tests.utils.mock_agfs import MockLocalAGFS


@pytest.fixture
def viking_fs(tmp_path):
    return VikingFS(agfs=MockLocalAGFS(root_path=tmp_path / "agfs"))


@pytest.mark.asyncio
async def test_failed_directory_staging_removes_temp_tree(
    monkeypatch, tmp_path, viking_fs, request_context
):
    source = tmp_path / "source"
    source.mkdir()
    for name in ("one.md", "two.md", "three.md"):
        (source / name).write_bytes(name.encode())
    resource = await LocalAccessor().access(source)
    temp_uri = viking_fs.create_temp_uri(ctx=request_context)
    monkeypatch.setattr(viking_fs, "create_temp_uri", lambda **kwargs: temp_uri)
    monkeypatch.setattr(staged_source, "_COPY_CONCURRENCY", 2)

    error = OSError("staging write failed")
    sibling_started = asyncio.Event()
    failing = asyncio.Event()
    release_sibling = asyncio.Event()
    sibling_finished = asyncio.Event()
    writes = []
    write_file_bytes = viking_fs.write_file_bytes

    async def write_with_failure(uri, content, *, ctx):
        writes.append(uri)
        if len(writes) == 1:
            await sibling_started.wait()
            failing.set()
            raise error
        if len(writes) == 2:
            sibling_started.set()
            await release_sibling.wait()
            await write_file_bytes(uri, content, ctx=ctx)
            sibling_finished.set()
            return
        await write_file_bytes(uri, content, ctx=ctx)

    monkeypatch.setattr(viking_fs, "write_file_bytes", write_with_failure)
    staging = asyncio.create_task(stage_source(resource, viking_fs=viking_fs, ctx=request_context))
    try:
        await asyncio.wait_for(failing.wait(), timeout=5)
        # Give premature cleanup a chance to finish while the sibling is still paused.
        await asyncio.wait({staging}, timeout=1)
    finally:
        release_sibling.set()
        with pytest.raises(OSError, match="staging write failed") as raised:
            await asyncio.wait_for(staging, timeout=5)
        await asyncio.wait_for(sibling_finished.wait(), timeout=5)

    assert raised.value is error
    assert not await viking_fs.exists(temp_uri, ctx=request_context), (
        "failed staging left a temp tree"
    )
    assert len(writes) == 2


@pytest.mark.asyncio
async def test_cancelled_directory_staging_drains_active_write(
    monkeypatch, tmp_path, viking_fs, request_context
):
    source = tmp_path / "source"
    source.mkdir()
    (source / "content.md").write_bytes(b"content")
    resource = await LocalAccessor().access(source)
    temp_uri = viking_fs.create_temp_uri(ctx=request_context)
    monkeypatch.setattr(viking_fs, "create_temp_uri", lambda **kwargs: temp_uri)
    started = asyncio.Event()
    release = asyncio.Event()
    finished = asyncio.Event()
    write_file_bytes = viking_fs.write_file_bytes

    async def paused_write(uri, content, *, ctx):
        started.set()
        await release.wait()
        await write_file_bytes(uri, content, ctx=ctx)
        finished.set()

    monkeypatch.setattr(viking_fs, "write_file_bytes", paused_write)
    staging = asyncio.create_task(stage_source(resource, viking_fs=viking_fs, ctx=request_context))
    try:
        await asyncio.wait_for(started.wait(), timeout=5)
        staging.cancel()
        await asyncio.sleep(0)
        staging.cancel()
        await asyncio.sleep(0)
    finally:
        release.set()
        with pytest.raises(asyncio.CancelledError):
            await asyncio.wait_for(staging, timeout=5)

    assert finished.is_set()
    assert not await viking_fs.exists(temp_uri, ctx=request_context)


@pytest.mark.asyncio
@pytest.mark.parametrize("is_directory", [False, True], ids=["file", "directory"])
async def test_staging_preserves_source_contents(
    tmp_path, viking_fs, request_context, is_directory
):
    source = tmp_path / ("source" if is_directory else "source.md")
    if is_directory:
        (source / "empty").mkdir(parents=True)
        (source / ".hidden.md").write_bytes(b"hidden")
        (source / "content.md").write_bytes(b"content")
    else:
        source.write_bytes(b"content")

    resource = await LocalAccessor().access(source)
    staged = await stage_source(resource, viking_fs=viking_fs, ctx=request_context)
    try:
        assert StagedSource.from_dict(staged.to_dict()) == staged
        assert staged.source_uri.endswith(f"/source/{source.name}")
        assert staged.original_source == str(source)
        if is_directory:
            uri = staged.source_uri
            assert await viking_fs.read_file_bytes(f"{uri}/.hidden.md", ctx=request_context) == (
                b"hidden"
            )
            assert await viking_fs.read_file_bytes(f"{uri}/content.md", ctx=request_context) == (
                b"content"
            )
            assert await viking_fs.exists(f"{uri}/empty", ctx=request_context)
        else:
            assert await viking_fs.read_file_bytes(staged.source_uri, ctx=request_context) == (
                b"content"
            )
    finally:
        await viking_fs.delete_temp(staged.temp_uri, ctx=request_context)
    assert not await viking_fs.exists(staged.temp_uri, ctx=request_context)
