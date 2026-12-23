"""Repeating a data-plane request that the server asked the caller to slow down."""

from __future__ import annotations

import asyncio
from collections.abc import Awaitable, Callable

from openviking_cli.exceptions import OpenVikingError

RATE_LIMITED_CODES = frozenset({"QuotaExceeded", "RESOURCE_EXHAUSTED", "TOO_MANY_REQUESTS"})
RATE_LIMIT_ATTEMPTS = 6
RATE_LIMIT_DELAY_SECONDS = 0.5


def is_rate_limited(error: BaseException) -> bool:
    """Return whether the OpenViking server refused a request only because it came too fast."""
    return isinstance(error, OpenVikingError) and error.code in RATE_LIMITED_CODES


async def retry_rate_limited(
    request: Callable[[], Awaitable],
    *,
    attempts: int = RATE_LIMIT_ATTEMPTS,
    delay: float = RATE_LIMIT_DELAY_SECONDS,
):
    """Await a request, repeating it with growing pauses while the server rate-limits it.

    A compile reads many files at once. A server that limits the request rate refuses some
    of them for a moment, and the same request succeeds once that moment has passed.
    """
    for attempt in range(attempts):
        try:
            return await request()
        except OpenVikingError as exc:
            if not is_rate_limited(exc) or attempt + 1 == attempts:
                raise
            await asyncio.sleep(delay * 2**attempt)
