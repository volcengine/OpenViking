# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

import asyncio
import json
from types import SimpleNamespace

import pytest

from openviking.session.archive_store import update_archive_tags
from openviking.session.session import Session


@pytest.mark.asyncio
@pytest.mark.parametrize("threaded", [False, True])
async def test_archive_tags_serialize_with_summary_metadata(threaded):
    started, resume = asyncio.Event(), asyncio.Event()
    initial = {"overview_tokens": 12, "phase1": {"status": "ready"}, "search_tags": ["use_count=1"]}

    class FileSystem:
        metadata = initial

        async def read_file(self, uri, *, ctx):
            snapshot = json.dumps(self.metadata)
            if asyncio.current_task() is summary:
                started.set()
                await resume.wait()
            return snapshot

        async def write_file(self, *, uri, content, ctx, lease_ref=None):
            self.metadata = json.loads(content)

    fs = FileSystem()
    ctx = SimpleNamespace(account_id="archive-tag-test")
    handle = SimpleNamespace(_viking_fs=fs, ctx=ctx, _archive_meta_merge_lock=asyncio.Lock())
    archive = "viking://user/test/sessions/test/history/archive_001"
    summary = asyncio.create_task(
        Session._merge_archive_meta(handle, archive, {"overview_tokens": 14})
    )
    await started.wait()

    def operation():
        return update_archive_tags(fs, ctx, archive, ["use_count+=1"], "append")

    tags = asyncio.create_task(
        asyncio.to_thread(lambda: asyncio.run(operation())) if threaded else operation()
    )
    try:
        if threaded:
            # Queue workers use a different thread and event loop from HTTP requests.
            with pytest.raises(asyncio.TimeoutError):
                await asyncio.wait_for(asyncio.shield(tags), timeout=0.1)
        else:
            await asyncio.sleep(0)
    finally:
        resume.set()
        await asyncio.gather(summary, tags)
    assert fs.metadata == {**initial, "overview_tokens": 14, "search_tags": ["use_count=2"]}
