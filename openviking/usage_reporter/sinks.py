"""Usage event sinks."""

from __future__ import annotations

from typing import Protocol

from .models import UsageEvent


class UsageSink(Protocol):
    async def write(self, *, events: list[UsageEvent]) -> None: ...
