"""Repeating a data-plane request that the server asked the caller to slow down."""

from __future__ import annotations

import asyncio
import random
from collections.abc import Awaitable, Callable

from openviking_cli.exceptions import OpenVikingError

RATE_LIMITED_CODES = frozenset(
    {"QuotaExceeded", "RESOURCE_EXHAUSTED", "TOO_MANY_REQUESTS", "TooManyRequests"}
)
RATE_LIMIT_ATTEMPTS = 12
RATE_LIMIT_DELAY_SECONDS = 0.5
RATE_LIMIT_MAX_DELAY_SECONDS = 32.0


def is_rate_limited(error: BaseException) -> bool:
    """Return whether the OpenViking server refused a request only because it came too fast."""
    if not isinstance(error, OpenVikingError):
        return False
    if error.code in RATE_LIMITED_CODES:
        return True
    msg = str(error).lower()
    return "exceeded the quota" in msg or "too many requests" in msg or "rate limit" in msg


async def retry_rate_limited(
    request: Callable[[], Awaitable],
    *,
    attempts: int = RATE_LIMIT_ATTEMPTS,
    delay: float = RATE_LIMIT_DELAY_SECONDS,
):
    """Await a request, repeating it with jittered growing pauses while the server rate-limits it.

    A compile reads many files at once. A server that limits the request rate refuses some
    of them for a moment, and the same request succeeds once that moment has passed.
    """
    for attempt in range(attempts):
        try:
            return await request()
        except OpenVikingError as exc:
            if not is_rate_limited(exc) or attempt + 1 == attempts:
                raise
            base_sleep = min(delay * 2**attempt, RATE_LIMIT_MAX_DELAY_SECONDS)
            await asyncio.sleep(base_sleep * random.uniform(0.5, 1.5))
