import asyncio
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from vikingbot.compile.hashing import content_hash, digest

from bot.tests.test_compile_markdown import pipeline as pipeline


async def test_reduce_shares_only_overlapping_history_reads(pipeline):
    uri = f"{pipeline.target}/topic.md"
    started, released = asyncio.Event(), asyncio.Event()

    async def first_revision(uri):
        started.set()
        await released.wait()
        return b"old"

    def generate(worker):
        return pipeline.generate(
            worker, "Merge", {"historical_files": [uri]}, [worker], stage="reduce"
        )

    restore = AsyncMock(return_value=[])
    pipeline.resume = SimpleNamespace(drafts=restore)
    pipeline.client.download_bytes = AsyncMock(side_effect=first_revision)
    first = asyncio.create_task(generate("one"))
    await started.wait()
    second = asyncio.create_task(generate("two"))
    await asyncio.sleep(0)
    first.cancel()
    with pytest.raises(asyncio.CancelledError):
        await first
    released.set()
    await second
    pipeline.client.download_bytes.assert_awaited_once_with(uri)
    assert restore.await_args.args[-1]["dependencies"] == digest({uri: content_hash(b"old")})

    pipeline.client.download_bytes = AsyncMock(return_value=b"new")
    await generate("three")
    assert restore.await_args.args[-1]["dependencies"] == digest({uri: content_hash(b"new")})


async def test_last_waiter_drains_an_unfinished_download(pipeline):
    started, stopped = asyncio.Event(), asyncio.Event()

    async def blocked(uri):
        started.set()
        try:
            await asyncio.Event().wait()
        finally:
            stopped.set()

    pipeline.client.download_bytes = blocked
    waiter = asyncio.create_task(pipeline._history_hash(f"{pipeline.target}/topic.md"))
    await started.wait()
    waiter.cancel()
    with pytest.raises(asyncio.CancelledError):
        await waiter
    assert stopped.is_set()
