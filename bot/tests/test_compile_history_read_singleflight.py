import asyncio
from unittest.mock import AsyncMock

import pytest
from vikingbot.compile.hashing import content_hash

from bot.tests.test_compile_markdown import pipeline as pipeline


async def test_shared_history_read_survives_waiter_cancellation_and_rechecks_next_revision(
    pipeline,
):
    uri = f"{pipeline.target}/topic.md"
    started, released = asyncio.Event(), asyncio.Event()

    async def first_revision(uri):
        started.set()
        await released.wait()
        return b"old"

    pipeline.client.download_bytes = AsyncMock(side_effect=first_revision)
    first = asyncio.create_task(pipeline._history_hash(uri))
    await started.wait()
    second = asyncio.create_task(pipeline._history_hash(uri))
    await asyncio.sleep(0)
    first.cancel()
    with pytest.raises(asyncio.CancelledError):
        await first
    released.set()
    assert await second == content_hash(b"old")
    pipeline.client.download_bytes.assert_awaited_once_with(uri)

    pipeline.client.download_bytes = AsyncMock(return_value=b"new")
    assert await pipeline._history_hash(uri) == content_hash(b"new")
