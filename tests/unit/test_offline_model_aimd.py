import asyncio

import pytest

from openviking.models.model_error import ModelError, ModelErrorKind
from openviking.utils.exceptions import AllCredentialsFailedError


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

    monkeypatch.setattr("openviking.utils.model_retry.rate_limit_retry_delay", lambda _: 0)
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
