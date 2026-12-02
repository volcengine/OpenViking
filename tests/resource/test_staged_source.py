# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

import asyncio

import pytest

from openviking.parse.accessors.base import LocalResource, SourceType
from openviking.resource.staged_source import stage_source
from openviking.storage.viking_fs import VikingFS
from tests.utils.mock_agfs import MockLocalAGFS


async def test_failed_directory_staging_leaves_no_temp_tree(tmp_path, request_context, monkeypatch):
    source = tmp_path / "source"
    source.mkdir()
    (source / "failed.txt").write_text("failed")
    (source / "slow.txt").write_text("slow")
    resource = LocalResource(source, SourceType.LOCAL, str(source), is_temporary=False)

    fs = VikingFS(agfs=MockLocalAGFS(root_path=tmp_path / "agfs"))
    temp_uri = fs.create_temp_uri(ctx=request_context)
    monkeypatch.setattr(fs, "create_temp_uri", lambda *, ctx: temp_uri)
    write_file_bytes = fs.write_file_bytes
    slow_started = asyncio.Event()
    failure_raised = asyncio.Event()
    release_slow = asyncio.Event()
    slow_done = asyncio.Event()

    async def write_with_one_failure(uri, content, *, ctx):
        if uri.endswith("/failed.txt"):
            await slow_started.wait()
            failure_raised.set()
            raise OSError("staging write failed")
        slow_started.set()
        try:
            await release_slow.wait()
            await write_file_bytes(uri, content, ctx=ctx)
        finally:
            slow_done.set()

    monkeypatch.setattr(fs, "write_file_bytes", write_with_one_failure)
    staging = asyncio.create_task(stage_source(resource, viking_fs=fs, ctx=request_context))
    try:
        await asyncio.wait_for(failure_raised.wait(), timeout=5)
        # Give an early failure a chance to reach cleanup while the other write is held.
        await asyncio.wait({staging}, timeout=0.1)
    finally:
        release_slow.set()

    with pytest.raises(OSError, match="staging write failed"):
        await asyncio.wait_for(staging, timeout=5)
    await asyncio.wait_for(slow_done.wait(), timeout=5)
    assert not await fs.exists(temp_uri, ctx=request_context)
