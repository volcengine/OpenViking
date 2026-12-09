# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

import asyncio
import threading
from concurrent.futures import ThreadPoolExecutor
from contextvars import ContextVar

import pytest

from openviking.models.model_error import ModelError, ModelErrorKind


@pytest.fixture(autouse=True)
def skip_floor_backoff(monkeypatch):
    monkeypatch.setattr("openviking.utils.model_retry.rate_limit_retry_delay", lambda _: 0)


def queue_type():
    from openviking.utils import model_aimd

    cls = getattr(model_aimd, "OfflineVLMQueue", None)
    assert cls is not None, "offline VLM calls need a shared job queue"
    return cls


async def test_full_queue_retries_only_failed_calls_and_exhausts_at_window_one(monkeypatch):
    monkeypatch.setattr("openviking.utils.model_aimd.MODEL_RATE_LIMIT_COOLDOWN_SECONDS", 0)
    backoff_attempts = []

    def backoff(attempt):
        backoff_attempts.append(attempt)
        return 0

    monkeypatch.setattr("openviking.utils.model_retry.rate_limit_retry_delay", backoff)
    queue = queue_type()(2)
    attempts = [0, 0, 0, 0, 0]

    async def invoke(index):
        attempts[index] += 1
        await asyncio.sleep(0)
        if index == 0 and attempts[index] <= 2:
            raise ModelError(ModelErrorKind.RATE_LIMIT_ERROR, "429")
        return index

    assert await asyncio.wait_for(
        asyncio.gather(*(queue.call(invoke, index) for index in range(5))), 1
    ) == list(range(5))
    assert attempts == [3, 1, 1, 1, 1]

    backoff_attempts.clear()
    queue = queue_type()(4)
    windows = []

    async def always_limited():
        windows.append(queue.window.limit)
        raise ModelError(ModelErrorKind.RATE_LIMIT_ERROR, "429")

    from openviking.utils import model_aimd

    with pytest.raises(model_aimd.ModelRecoveryExhausted):
        await asyncio.wait_for(queue.call(always_limited), 1)
    assert windows == [4, 2, 1, 1, 1]
    assert backoff_attempts == [1, 2, 3]
    assert queue.active == 0


async def test_floor_backoff_counts_are_independent_for_each_job(monkeypatch):
    from openviking.utils.model_aimd import ModelRecoveryExhausted

    monkeypatch.setattr("openviking.utils.model_aimd.MODEL_RATE_LIMIT_COOLDOWN_SECONDS", 0)
    queue = queue_type()(1)
    current_job = None
    delays = [[], []]

    def backoff(attempt):
        delays[current_job].append(attempt)
        return 0

    monkeypatch.setattr("openviking.utils.model_retry.rate_limit_retry_delay", backoff)

    async def limited(index):
        nonlocal current_job
        current_job = index
        raise ModelError(ModelErrorKind.RATE_LIMIT_ERROR, "429")

    results = await asyncio.wait_for(
        asyncio.gather(*(queue.call(limited, i) for i in range(2)), return_exceptions=True), 1
    )
    assert all(isinstance(result, ModelRecoveryExhausted) for result in results)
    assert delays == [[1, 2, 3], [1, 2, 3]]
    assert queue.active == 0


def test_shared_queue_bounds_calls_across_event_loops_and_preserves_context():
    queue = queue_type()(2)
    tag = ContextVar("offline_test_tag")
    guard = threading.Lock()
    active = peak = 0
    start = threading.Barrier(3)

    async def invoke():
        nonlocal active, peak
        with guard:
            active += 1
            peak = max(peak, active)
        await asyncio.sleep(0.01)
        with guard:
            active -= 1
        return tag.get()

    def caller(value):
        async def run():
            tag.set(value)
            return await asyncio.gather(*(queue.call(invoke) for _ in range(5)))

        start.wait(timeout=2)
        return asyncio.run(run())

    with ThreadPoolExecutor(max_workers=2) as executor:
        first = executor.submit(caller, "semantic")
        second = executor.submit(caller, "session")
        start.wait(timeout=2)
        assert first.result(timeout=3) == ["semantic"] * 5
        assert second.result(timeout=3) == ["session"] * 5
    assert peak == 2
    assert queue.active == 0


async def test_cancel_waiting_and_inflight_jobs_releases_capacity_and_close_wakes_callers():
    queue = queue_type()(1)
    entered = asyncio.Event()
    release = asyncio.Event()

    async def invoke():
        entered.set()
        await release.wait()
        return "ok"

    jobs = [asyncio.create_task(queue.call(invoke)) for _ in range(4)]
    await entered.wait()
    jobs[-1].cancel()
    jobs[1].cancel()
    jobs[0].cancel()
    await asyncio.gather(*jobs[:2], jobs[-1], return_exceptions=True)
    release.set()
    assert await asyncio.wait_for(jobs[2], 1) == "ok"
    assert queue.active == 0

    release.clear()
    entered.clear()
    jobs = [asyncio.create_task(queue.call(invoke)) for _ in range(3)]
    await entered.wait()
    queue.close()
    assert all(
        isinstance(result, asyncio.CancelledError)
        for result in await asyncio.wait_for(asyncio.gather(*jobs, return_exceptions=True), 1)
    )
    await asyncio.sleep(0)
    assert queue.active == 0


async def test_cooldown_and_epoch_do_not_count_old_high_window_failures(monkeypatch):
    monkeypatch.setattr("openviking.utils.model_aimd.MODEL_RATE_LIMIT_COOLDOWN_SECONDS", 0.01)
    queue = queue_type()(4)
    entered = asyncio.Event()
    release = asyncio.Event()
    first_calls = 0
    calls = [0] * 4

    async def invoke(index):
        nonlocal first_calls
        calls[index] += 1
        if calls[index] == 1:
            first_calls += 1
            if first_calls == 4:
                entered.set()
            await release.wait()
            raise ModelError(ModelErrorKind.RATE_LIMIT_ERROR, "429")
        return index

    requests = [asyncio.create_task(queue.call(invoke, i)) for i in range(4)]
    await entered.wait()
    release.set()
    await asyncio.sleep(0)
    await asyncio.sleep(0)
    assert queue.window.limit == 2
    assert queue.window.cooling_down
    assert first_calls == 4
    assert await asyncio.wait_for(asyncio.gather(*requests), 1) == list(range(4))
    assert calls == [2] * 4


async def test_old_rate_limit_does_not_shrink_a_window_restored_to_the_same_size(monkeypatch):
    monkeypatch.setattr("openviking.utils.model_aimd.MODEL_RATE_LIMIT_COOLDOWN_SECONDS", 0)
    queue = queue_type()(4)
    late_started, release_late = asyncio.Event(), asyncio.Event()
    attempts = [0, 0]

    async def late():
        attempts[0] += 1
        if attempts[0] == 1:
            late_started.set()
            await release_late.wait()
            raise ModelError(ModelErrorKind.RATE_LIMIT_ERROR, "old 429")
        return "late recovered"

    async def early():
        attempts[1] += 1
        if attempts[1] == 1:
            await late_started.wait()
            raise ModelError(ModelErrorKind.RATE_LIMIT_ERROR, "first 429")
        return "early recovered"

    async def success():
        return "ok"

    requests = [asyncio.create_task(queue.call(late)), asyncio.create_task(queue.call(early))]
    try:
        assert await asyncio.wait_for(requests[1], 1) == "early recovered"
        assert queue.window.limit == 2
        for _ in range(4):
            await queue.call(success)
        assert queue.window.limit == 4
        assert queue.window._epoch == 1
        release_late.set()
        assert await asyncio.wait_for(requests[0], 1) == "late recovered"
        assert queue.window.limit == 4
        assert queue.window._epoch == 1
        assert attempts == [2, 2]
    finally:
        release_late.set()
        await asyncio.gather(*requests, return_exceptions=True)


async def test_normal_window_growth_does_not_invalidate_current_epoch_rate_limits(monkeypatch):
    monkeypatch.setattr("openviking.utils.model_aimd.MODEL_RATE_LIMIT_COOLDOWN_SECONDS", 0)
    queue = queue_type()(8)
    seed_attempts = 0

    async def seed():
        nonlocal seed_attempts
        seed_attempts += 1
        if seed_attempts == 1:
            raise ModelError(ModelErrorKind.RATE_LIMIT_ERROR, "first 429")
        return "ok"

    await queue.call(seed)
    assert queue.window.limit == 4
    entered, release = asyncio.Event(), asyncio.Event()
    attempts = 0

    async def pending_request():
        nonlocal attempts
        attempts += 1
        if attempts == 1:
            entered.set()
            await release.wait()
            raise ModelError(ModelErrorKind.RATE_LIMIT_ERROR, "current epoch 429")
        return "recovered"

    async def success():
        return "ok"

    pending = asyncio.create_task(queue.call(pending_request))
    try:
        await entered.wait()
        for _ in range(3):
            await queue.call(success)
        assert queue.window.limit == 5
        release.set()
        assert await asyncio.wait_for(pending, 1) == "recovered"
        assert queue.window.limit == 2
        assert queue.window._epoch == 2
        assert attempts == 2
    finally:
        release.set()
        await asyncio.gather(pending, return_exceptions=True)


async def test_independent_models_and_hard_errors_do_not_reduce_other_windows(monkeypatch):
    monkeypatch.setattr("openviking.utils.model_aimd.MODEL_RATE_LIMIT_COOLDOWN_SECONDS", 0)
    limited = queue_type()(1)
    healthy = queue_type()(4)

    async def invalid():
        raise ModelError(ModelErrorKind.QUOTA_EXHAUSTED, "quota")

    with pytest.raises(ModelError) as error:
        await healthy.call(invalid)
    assert error.value.kind is ModelErrorKind.QUOTA_EXHAUSTED
    assert healthy.window.limit == 4
    assert limited.window.limit == 1


async def test_cancel_before_model_coroutine_starts_does_not_leak_active(monkeypatch):
    queue = queue_type()(1)
    loop = asyncio.get_running_loop()
    create_task = loop.create_task

    def cancel_model_task(coro, *args, **kwargs):
        task = create_task(coro, *args, **kwargs)
        if coro.cr_code.co_name == "_run":
            task.cancel()
        return task

    monkeypatch.setattr(loop, "create_task", cancel_model_task)

    async def invoke():
        pytest.fail("cancelled call must not reach the model")

    with pytest.raises(asyncio.CancelledError):
        await asyncio.wait_for(queue.call(invoke), 0.1)
    assert queue.active == 0


async def test_codex_cancel_waits_for_physical_request_before_releasing_capacity():
    from types import SimpleNamespace

    from openviking.models.vlm.backends.codex_responses_adapter import CodexAsyncCompletionsAdapter

    queue = queue_type()(1)
    entered, release = threading.Event(), threading.Event()

    def physical_call():
        entered.set()
        release.wait(timeout=2)
        return "ok"

    adapter = CodexAsyncCompletionsAdapter(SimpleNamespace(_create_response=physical_call))
    pending = asyncio.create_task(queue.call(adapter.create))
    try:
        while not entered.is_set():
            await asyncio.sleep(0.001)
        pending.cancel()
        await asyncio.sleep(0.01)
        assert queue.active == 1
        assert not pending.done()
    finally:
        release.set()
        await asyncio.gather(pending, return_exceptions=True)
    assert queue.active == 0


async def test_lowered_ceiling_counts_actual_window_one_attempts(monkeypatch):
    from openviking.utils.model_aimd import ModelRecoveryExhausted

    monkeypatch.setattr("openviking.utils.model_aimd.MODEL_RATE_LIMIT_COOLDOWN_SECONDS", 0)
    queue = queue_type()(2)
    windows = []

    async def invoke():
        windows.append(queue.window.limit)
        raise ModelError(ModelErrorKind.RATE_LIMIT_ERROR, "429")

    pending = asyncio.create_task(queue.call(invoke))
    await asyncio.sleep(0)
    asyncio.get_running_loop().call_soon(queue.configure, 1)
    with pytest.raises(ModelRecoveryExhausted):
        await pending
    assert windows == [1, 1, 1]


async def test_close_between_task_creation_and_model_start_never_calls_model():
    queue = queue_type()(1)
    calls = []

    async def invoke():
        calls.append("sent")

    pending = asyncio.create_task(queue.call(invoke))
    await asyncio.sleep(0)
    asyncio.get_running_loop().call_soon(queue.close)
    await asyncio.gather(pending, return_exceptions=True)
    assert not calls
    assert queue.active == 0


def test_foreign_loop_delayed_coroutine_rechecks_cooldown(monkeypatch):
    monkeypatch.setattr("openviking.utils.model_aimd.MODEL_RATE_LIMIT_COOLDOWN_SECONDS", 0.02)
    queue = queue_type()(2)
    reserved, resume = threading.Event(), threading.Event()

    def delayed():
        async def run():
            async def invoke():
                assert not queue.window.cooling_down
                return "delayed"

            task = asyncio.create_task(queue.call(invoke))
            await asyncio.sleep(0)
            await asyncio.sleep(0)
            reserved.set()
            assert resume.wait(timeout=2)
            return await task

        return asyncio.run(run())

    def congested():
        assert reserved.wait(timeout=2)

        async def run():
            attempts = 0

            async def invoke():
                nonlocal attempts
                attempts += 1
                if attempts == 1:
                    raise ModelError(ModelErrorKind.RATE_LIMIT_ERROR, "429")
                return "recovered"

            task = asyncio.create_task(queue.call(invoke))
            while queue.window._epoch == 0:
                await asyncio.sleep(0)
            resume.set()
            return await task

        return asyncio.run(run())

    with ThreadPoolExecutor(max_workers=2) as executor:
        first, second = executor.submit(delayed), executor.submit(congested)
        try:
            assert second.result(timeout=3) == "recovered"
            assert first.result(timeout=3) == "delayed"
        finally:
            resume.set()
