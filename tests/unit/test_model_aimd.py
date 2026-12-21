import asyncio

import pytest

from openviking.utils import model_aimd


@pytest.fixture
def queue(monkeypatch):
    monkeypatch.setattr(model_aimd, "MODEL_RATE_LIMIT_COOLDOWN_SECONDS", 0)
    monkeypatch.setattr(model_aimd, "MODEL_RATE_LIMIT_PROBE_SECONDS", 0)
    monkeypatch.setattr(model_aimd.ModelAimd, "_update_window_metric", lambda *args, **kwargs: None)
    queue = model_aimd.OfflineModelQueue(8)
    queue.window._limited(0, 0)
    yield queue
    queue.close()


async def _success():
    return "ok"


async def _full_batch(queue):
    count = queue.window.limit
    all_started = asyncio.Event()
    release = asyncio.Event()
    started = 0

    async def invoke():
        nonlocal started
        started += 1
        if started == count:
            all_started.set()
        await release.wait()
        return "ok"

    tasks = [asyncio.create_task(queue.call(invoke)) for _ in range(count)]
    try:
        await asyncio.wait_for(all_started.wait(), timeout=2)
    finally:
        release.set()
        await asyncio.gather(*tasks)


@pytest.mark.asyncio
async def test_serial_successes_do_not_grow_window(queue):
    for _ in range(30):
        assert await queue.call(_success) == "ok"

    assert queue.window.limit == 4


@pytest.mark.asyncio
async def test_full_batch_grows_only_one_window_step(queue):
    await _full_batch(queue)
    assert queue.window.limit == 5

    for _ in range(20):
        await queue.call(_success)
    assert queue.window.limit == 5

    await _full_batch(queue)
    assert queue.window.limit == 6


@pytest.mark.asyncio
@pytest.mark.parametrize("reduction", ["rate_limit", "configuration"])
async def test_window_reduction_discards_previous_saturation(queue, reduction):
    all_started = asyncio.Event()
    release = asyncio.Event()
    started = 0

    async def invoke():
        nonlocal started
        started += 1
        if started == 4:
            all_started.set()
        await release.wait()
        raise ValueError("non-rate-limit failure")

    tasks = [asyncio.create_task(queue.call(invoke)) for _ in range(4)]
    try:
        await asyncio.wait_for(all_started.wait(), timeout=2)
    finally:
        release.set()
        await asyncio.gather(*tasks, return_exceptions=True)

    if reduction == "rate_limit":
        queue.window._limited(queue.window._epoch, 0)
    else:
        queue.configure(2)
        queue.configure(8)
    assert queue.window.limit == 2

    for _ in range(10):
        await queue.call(_success)
    assert queue.window.limit == 2

    await _full_batch(queue)
    assert queue.window.limit == 3


@pytest.mark.asyncio
async def test_window_one_probe_can_recover(queue):
    queue.window._limited(queue.window._epoch, 0)
    queue.window._limited(queue.window._epoch, 0)
    assert queue.window.limit == 1

    await queue.call(_success)
    assert queue.window.limit == 2

    for _ in range(10):
        await queue.call(_success)
    assert queue.window.limit == 2


@pytest.mark.asyncio
async def test_cancelled_invocations_release_utilization(queue):
    async def invoke(entered):
        entered.set()
        await asyncio.Future()

    for _ in range(4):
        entered = asyncio.Event()
        task = asyncio.create_task(queue.call(invoke, entered))
        await asyncio.wait_for(entered.wait(), timeout=2)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task

    for _ in range(10):
        await queue.call(_success)
    assert queue.window.limit == 4

    await _full_batch(queue)
    assert queue.window.limit == 5


@pytest.mark.asyncio
async def test_cancelled_reservations_do_not_count_as_saturation(queue, monkeypatch):
    queue.configure(2)
    queue.configure(8)
    pending_starts = []
    post = queue._post

    def delay_start(job, callback, *args):
        if callback == queue._start:
            pending_starts.append((callback, args))
            return True
        return post(job, callback, *args)

    monkeypatch.setattr(queue, "_post", delay_start)
    entered = asyncio.Event()
    release = asyncio.Event()

    async def invoke():
        entered.set()
        await release.wait()
        return "ok"

    first = asyncio.create_task(queue.call(invoke))
    cancelled = asyncio.create_task(queue.call(_success))
    await asyncio.sleep(0)
    assert len(pending_starts) == 2
    cancelled.cancel()
    await asyncio.gather(cancelled, return_exceptions=True)

    try:
        callback, args = pending_starts[0]
        callback(*args)
        await asyncio.wait_for(entered.wait(), timeout=2)
    finally:
        callback, args = pending_starts[1]
        callback(*args)
        monkeypatch.setattr(queue, "_post", post)
        release.set()
        await first

    for _ in range(10):
        await queue.call(_success)
    assert queue.window.limit == 2

    await _full_batch(queue)
    assert queue.window.limit == 3
