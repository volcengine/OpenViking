import asyncio

import pytest

from openviking.utils import model_aimd


@pytest.fixture
def queue(monkeypatch):
    monkeypatch.setattr(model_aimd, "MODEL_RATE_LIMIT_COOLDOWN_SECONDS", 0)
    monkeypatch.setattr(model_aimd, "MODEL_RATE_LIMIT_PROBE_SECONDS", 0)
    queue = model_aimd.OfflineModelQueue(8)
    queue.window._limited(0, 0)
    yield queue
    queue.close()


async def _success():
    return "ok"


async def _full_batch(queue):
    count = queue.window.limit
    full = asyncio.Event()
    started = 0

    async def invoke():
        nonlocal started
        started += 1
        if started == count:
            full.set()
        await full.wait()
        return "ok"

    await asyncio.wait_for(asyncio.gather(*(queue.call(invoke) for _ in range(count))), timeout=2)


async def test_growth_requires_saturation_in_each_cycle(queue):
    for expected in (4, 5):
        for _ in range(20):
            await queue.call(_success)
        assert queue.window.limit == expected
        await _full_batch(queue)
        assert queue.window.limit == expected + 1


@pytest.mark.parametrize("reduction", ["rate_limit", "configuration"])
async def test_window_reduction_resets_growth_cycle(queue, reduction):
    queue.window._successes = 1
    queue.window._reached_limit = True
    if reduction == "rate_limit":
        queue.window._limited(queue.window._epoch, 0)
    else:
        queue.configure(2)
        queue.configure(8)
    assert queue.window._successes == 0
    assert not queue.window._reached_limit
    for _ in range(10):
        await queue.call(_success)
    assert queue.window.limit == 2


async def test_window_one_probe_recovers_without_serial_growth(queue):
    queue.window._limited(queue.window._epoch, 0)
    queue.window._limited(queue.window._epoch, 0)
    assert queue.window.limit == 1
    for _ in range(10):
        await queue.call(_success)
    assert queue.window.limit == 2


async def test_reserved_slot_does_not_count_as_invocation(queue):
    queue.configure(2)
    queue.configure(8)
    queue.window._active += 1
    try:
        for _ in range(10):
            await queue.call(_success)
        assert queue.window.limit == 2
    finally:
        queue.window._active -= 1
    await _full_batch(queue)
    assert queue.window.limit == 3


async def test_cancelled_invocation_releases_utilization(queue):
    entered = asyncio.Event()

    async def invoke():
        entered.set()
        await asyncio.Future()

    task = asyncio.create_task(queue.call(invoke))
    try:
        await asyncio.wait_for(entered.wait(), timeout=2)
    finally:
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
    assert queue.active == queue._inflight == 0
    assert not queue._jobs
