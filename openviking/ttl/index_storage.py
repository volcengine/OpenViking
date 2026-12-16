# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Storage contract for directory TTL index state."""

from __future__ import annotations

from collections.abc import Awaitable
from typing import Protocol


class TTLIndexStorage(Protocol):
    """Async key/value, hash, set and sorted-set operations used by directory TTL."""

    def register_script(self, script_id: str, redis_lua: str) -> None:
        """Register one named TTL script."""

    def execute_script(
        self, script_id: str, keys: list[str], args: list[bytes]
    ) -> Awaitable[object]:
        """Execute one registered TTL script atomically."""

    def get(self, key: str) -> Awaitable[bytes | None]:
        """Read one string key."""

    def set(self, key: str, value: bytes, **kwargs: object) -> Awaitable[bool]:
        """Store one string key."""

    def delete(self, keys: list[str]) -> Awaitable[int]:
        """Delete keys and return the number of keys removed."""

    def unlink(self, keys: list[str]) -> Awaitable[int]:
        """Unlink keys and return the number of keys removed."""

    def hget(self, key: str, field: str) -> Awaitable[bytes | None]:
        """Read one hash field."""

    def hgetall(self, key: str) -> Awaitable[dict[str, bytes]]:
        """Read all hash fields."""

    def hset(self, key: str, values: dict[str, bytes]) -> Awaitable[int]:
        """Store hash fields and return the number of new fields."""

    def hsetnx(self, key: str, values: dict[str, bytes]) -> Awaitable[int]:
        """Store missing hash fields and return the number written."""

    def sismember(self, key: str, member: bytes) -> Awaitable[bool]:
        """Return whether a set contains a member."""

    def smembers(self, key: str) -> Awaitable[list[bytes]]:
        """Return all members of a set."""

    def zadd(
        self,
        key: str,
        entries: list[tuple[float, str]],
        *,
        only_if_not_exists: bool = False,
        only_if_greater: bool = False,
    ) -> Awaitable[int]:
        """Store sorted-set entries using the requested condition."""

    def zmscore(self, key: str, members: list[str]) -> Awaitable[list[float | None]]:
        """Return sorted-set scores in the supplied member order."""

    def zrangebyscore(
        self,
        key: str,
        min_score: float,
        max_score: float,
        limit: int,
        *,
        offset: int = 0,
        min_exclusive: bool = False,
        max_exclusive: bool = False,
    ) -> Awaitable[list[tuple[str, float]]]:
        """Return scored members in the requested score range."""

    def zcard(self, key: str) -> Awaitable[int]:
        """Return sorted-set cardinality."""

    def zrem(self, key: str, members: list[str]) -> Awaitable[int]:
        """Remove sorted-set members and return the number removed."""

    def close(self) -> Awaitable[None]:
        """Release storage resources."""


__all__ = ["TTLIndexStorage"]
