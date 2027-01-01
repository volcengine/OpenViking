# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

import asyncio
import threading

import pytest

from openviking.pyagfs import AsyncAGFSClient
from openviking.storage.viking_vector_index_backend import _AsyncVectorAdapter


@pytest.mark.asyncio
@pytest.mark.parametrize("backend", ["agfs", "agfs_cp", "vector"])
async def test_async_agfs_client_hides_threadpool(backend, monkeypatch):
    """Cancellation settles physical writes before cleanup may remove their data."""
    started, release = threading.Event(), threading.Event()
    writes = []

    class Writer:
        def write(self, path, data, **kwargs):
            started.set()
            if not release.wait(timeout=5):
                raise TimeoutError("Test did not release the write")
            writes.append((path, data))

        async def write_async(self, path, data, max_retries=3, *, ctx=None):
            del max_retries, ctx
            return await asyncio.to_thread(self.write, path, data)

        async def stat_async(self, path, *, ctx=None):
            del path, ctx
            return {"isDir": False}

        async def ensure_parent_dirs_async(self, path, mode="755", *, ctx=None):
            del path, mode, ctx
            return {"message": "parent directories ensured"}

        async def cat_async(self, path, offset=0, size=-1, stream=False, *, ctx=None):
            del path, offset, size, stream, ctx
            return b"data"

    writer = Writer()
    operation = asyncio.create_task(
        AsyncAGFSClient(writer).cp("/local/account/source", "/local/account/file")
        if backend == "agfs_cp"
        else AsyncAGFSClient(writer).write("/local/account/file", b"data")
        if backend == "agfs"
        else _AsyncVectorAdapter(writer).call("write", "record", b"data")
    )
    try:
        assert await asyncio.to_thread(started.wait, 5)
        for _ in range(2):
            operation.cancel()
            await asyncio.sleep(0)
            assert not operation.done()
    finally:
        release.set()
        with pytest.raises(asyncio.CancelledError):
            await operation
    assert len(writes) == 1
