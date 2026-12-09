import asyncio
import logging

import pytest

from openviking.models.model_error import ModelError, ModelErrorKind
from openviking.utils.exceptions import AllCredentialsFailedError


@pytest.mark.parametrize("requeues", [0, 1, 8])
def test_rate_limit_cooldown_is_one_second_and_stale_feedback_does_not_extend_it(
    monkeypatch, requeues
):
    from openviking.utils import model_aimd

    now = 10.0
    monkeypatch.setattr(model_aimd.time, "monotonic", lambda: now)
    window = model_aimd.ModelAimd(4)
    window._limited(0, requeues)
    assert window.limit == 2
    assert window.cooldown_until == 11.0

    now = 10.5
    window._limited(0, requeues + 1)
    assert window.limit == 2
    assert window.cooldown_until == 11.0


@pytest.mark.parametrize("requeues", [0, 8])
def test_floor_backoff_uses_floor_failures_with_jitter_and_ignores_stale_feedback(
    monkeypatch, requeues
):
    from openviking.utils import model_aimd

    now = 10.0
    monkeypatch.setattr(model_aimd.time, "monotonic", lambda: now)
    monkeypatch.setattr("openviking.utils.model_retry.random.uniform", lambda *_: 1.2)
    window = model_aimd.ModelAimd(2)
    window._limited(0, requeues)
    assert window.limit == 1
    assert window.cooldown_until == 11.0

    window._limited(1, requeues + 1, floor_failures=1)
    assert window.cooldown_until == 16.0

    now = 10.5
    window._limited(1, requeues + 2, floor_failures=8)
    assert window.cooldown_until == 16.0
    window._limited(2, requeues + 2, floor_failures=2)
    assert window.cooldown_until == 22.5


async def test_model_attempt_starts_floor_backoff_after_the_window_one_call_fails(monkeypatch):
    from openviking.utils import model_aimd

    monkeypatch.setattr(model_aimd.time, "monotonic", lambda: 10.0)
    monkeypatch.setattr("openviking.utils.model_retry.random.uniform", lambda *_: 1.2)
    window = model_aimd.ModelAimd(2)

    async def limited():
        raise ModelError(ModelErrorKind.RATE_LIMIT_ERROR, "429")

    previous_count = 0
    for requeues, expected_count, expected_until in [(8, 0, 11.0), (9, 1, 16.0), (10, 2, 22.0)]:
        window.cooldown_until = 0
        attempt = window.attempt(requeues)
        attempt.floor_failures = previous_count
        with pytest.raises(model_aimd.ModelRateLimited):
            await attempt.call(limited)
        assert attempt.floor_failures == expected_count
        assert window.cooldown_until == expected_until
        previous_count = attempt.floor_failures


async def test_rate_limit_halves_once_per_epoch_and_successes_increase_window():
    from openviking.utils.model_aimd import ModelAimd, ModelRateLimited

    window = ModelAimd(4)
    first, second = window.attempt(0), window.attempt(0)
    both_sent = asyncio.Event()
    release = asyncio.Event()
    sent = 0

    async def limited():
        nonlocal sent
        sent += 1
        if sent == 2:
            both_sent.set()
        await release.wait()
        raise ModelError(ModelErrorKind.RATE_LIMIT_ERROR, "429")

    requests = [asyncio.create_task(attempt.call(limited)) for attempt in (first, second)]
    await both_sent.wait()
    release.set()
    for result in await asyncio.gather(*requests, return_exceptions=True):
        assert isinstance(result, ModelRateLimited)
    assert window.limit == 2
    assert window.cooling_down

    async def success():
        return "ok"

    with pytest.raises(ModelRateLimited):
        await first.call(success)
    window.cooldown_until = 0
    for _ in range(2):
        assert await window.attempt(0).call(success) == "ok"
    assert window.limit == 3


async def test_credential_rate_limit_skips_backoff_and_mixed_failures_keep_window(monkeypatch):
    from openviking.utils import model_retry
    from openviking.utils.model_aimd import ModelAimd

    window = ModelAimd(4)
    rate_limit = ModelError(ModelErrorKind.RATE_LIMIT_ERROR, "429")
    quota = ModelError(ModelErrorKind.QUOTA_EXHAUSTED, "quota")
    calls = 0

    async def limited():
        nonlocal calls
        calls += 1
        raise rate_limit

    def unexpected_backoff(_):
        pytest.fail("offline 429 slept inside the credential")

    monkeypatch.setattr(model_retry, "rate_limit_retry_delay", unexpected_backoff)

    async def failover():
        with pytest.raises(ModelError):
            await model_retry.retry_async(limited, max_retries=3)
        raise AllCredentialsFailedError(
            [("a", rate_limit.kind, rate_limit, 0), ("b", quota.kind, quota, 1)]
        )

    with pytest.raises(AllCredentialsFailedError):
        await window.attempt(0).call(failover)
    assert calls == 1
    assert window.limit == 4


async def test_fallback_success_counts_once_and_cancel_returns_permit(monkeypatch):
    from openviking.utils.model_aimd import ModelAimd, ModelRateLimited

    window = ModelAimd(2)
    rate_limit = ModelError(ModelErrorKind.RATE_LIMIT_ERROR, "429")

    async def limited():
        raise rate_limit

    monkeypatch.setattr("openviking.utils.model_aimd.MODEL_RATE_LIMIT_COOLDOWN_SECONDS", 0)
    with pytest.raises(ModelRateLimited):
        await window.attempt(0).call(limited)
    assert window.limit == 1

    started = asyncio.Event()

    async def inflight():
        started.set()
        await asyncio.Future()

    cancelled = asyncio.create_task(window.attempt(1).call(inflight))
    await started.wait()
    cancelled.cancel()
    with pytest.raises(asyncio.CancelledError):
        await cancelled

    async def fallback():
        from openviking.utils.model_retry import retry_async

        try:
            await retry_async(limited, max_retries=3)
        except ModelError:
            return "backup"

    assert await asyncio.wait_for(window.attempt(1).call(fallback), 1) == "backup"
    assert window.limit == 2


async def test_aimd_logs_decrease_and_additive_increase(caplog, monkeypatch):
    from openviking.utils import model_aimd
    from openviking.utils.model_aimd import ModelAimd, ModelRateLimited

    capture_logger = logging.getLogger("test.model_aimd")
    monkeypatch.setattr(model_aimd, "logger", capture_logger)
    caplog.set_level(logging.INFO, logger=capture_logger.name)
    monkeypatch.setattr("openviking.utils.model_aimd.MODEL_RATE_LIMIT_COOLDOWN_SECONDS", 0)
    window = ModelAimd(4, role="Semantic")
    rate_limit = ModelError(ModelErrorKind.RATE_LIMIT_ERROR, "429")

    async def limited():
        raise rate_limit

    with pytest.raises(ModelRateLimited):
        await window.attempt(0).call(limited)

    async def success():
        return "ok"

    for _ in range(2):
        assert await window.attempt(0).call(success) == "ok"

    messages = [record.getMessage() for record in caplog.records]
    assert any(
        "model_aimd event=decrease role=Semantic epoch=1 old_limit=4 new_limit=2 "
        "cooldown_seconds=0.000 requeue_count=0" in message
        for message in messages
    )
    assert any(
        "model_aimd event=increase role=Semantic epoch=1 old_limit=2 new_limit=3 "
        "success_credit=2" in message
        for message in messages
    )
