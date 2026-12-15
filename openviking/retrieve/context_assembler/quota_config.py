# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Context search quota configuration loaded from the system strategy config file.

Lookup order:
1. System-level: ``viking://system/strategy/search/context_quotas.json``
2. Built-in defaults in code.

File schema (top-level keys are purpose names such as ``default``, ``coding``,
``chat``; each bucket explicitly declares ``uri`` as an array of Viking URIs):

.. code-block:: json

    {
      "default": {
        "events": {"uri": ["viking://~/memories/events"], "limit": 5},
        "team_experiences": {
          "uri": ["viking://resources/team-experiences/"],
          "limit": 3,
          "min_score": 0.2
        }
      }
    }
"""

from __future__ import annotations

import asyncio
import json
import logging
import time
from collections import OrderedDict
from dataclasses import dataclass
from typing import Any, Awaitable, Callable, Dict, List, Mapping, Optional, Tuple
from weakref import WeakKeyDictionary

from openviking.core.namespace import resolve_current_user_uri
from openviking.core.namespace_constants import SYSTEM_CONTEXT_QUOTAS_URI
from openviking.core.namespace_policy import is_system_uri
from openviking.core.path_variables import resolve_path_variables
from openviking.core.uri_validation import validate_request_viking_uri
from openviking.server.identity import RequestContext
from openviking_cli.exceptions import (
    InvalidArgumentError,
    NotFoundError,
    ResourceExhaustedError,
)
from openviking_cli.utils.logger import get_logger

logger = get_logger(__name__)

MAX_BUCKETS_PER_PROFILE = 20
MAX_BUCKET_LIMIT = 50
MAX_QUOTA_CONFIG_BYTES = 64 * 1024
QUOTA_CONFIG_CACHE_TTL_S = 30.0
QUOTA_CONFIG_NEGATIVE_TTL_S = 30.0
QUOTA_CONFIG_CACHE_MAXSIZE = 1024


class _QuotaConfigCache:
    """Per-VikingFS bounded TTL cache keyed by account_id, with singleflight."""

    def __init__(
        self,
        *,
        ttl_s: float = QUOTA_CONFIG_CACHE_TTL_S,
        negative_ttl_s: float = QUOTA_CONFIG_NEGATIVE_TTL_S,
        maxsize: int = QUOTA_CONFIG_CACHE_MAXSIZE,
    ) -> None:
        self._ttl_s = ttl_s
        self._negative_ttl_s = negative_ttl_s
        self._maxsize = maxsize
        self._entries: OrderedDict[str, Tuple[float, Optional[RetrievalQuotaConfig]]] = (
            OrderedDict()
        )
        self._inflight: Dict[str, asyncio.Task[Optional[RetrievalQuotaConfig]]] = {}
        self._generation: Dict[str, int] = {}
        self._global_generation = 0

    def get(self, account_id: str) -> Tuple[bool, Optional[RetrievalQuotaConfig]]:
        entry = self._entries.get(account_id)
        if entry is None:
            return False, None
        expires_at, value = entry
        if expires_at <= time.monotonic():
            self._entries.pop(account_id, None)
            return False, None
        self._entries.move_to_end(account_id)
        return True, value

    def set(
        self,
        account_id: str,
        value: Optional[RetrievalQuotaConfig],
        *,
        is_negative: bool,
    ) -> None:
        ttl = self._negative_ttl_s if is_negative else self._ttl_s
        self._entries[account_id] = (time.monotonic() + ttl, value)
        self._entries.move_to_end(account_id)
        while len(self._entries) > self._maxsize:
            self._entries.popitem(last=False)

    def _current_generation(self, account_id: str) -> Tuple[int, int]:
        return (self._global_generation, self._generation.get(account_id, 0))

    def invalidate(self, account_id: Optional[str] = None) -> None:
        if account_id is None:
            self._global_generation += 1
            self._entries.clear()
            self._inflight.clear()
        else:
            self._generation[account_id] = self._generation.get(account_id, 0) + 1
            self._entries.pop(account_id, None)
            self._inflight.pop(account_id, None)

    async def get_or_load(
        self,
        account_id: str,
        loader: Callable[[], Awaitable[Tuple[Optional[RetrievalQuotaConfig], bool]]],
    ) -> Optional[RetrievalQuotaConfig]:
        hit, cached = self.get(account_id)
        if hit:
            return cached

        task = self._inflight.get(account_id)
        if task is None:
            start_gen = self._current_generation(account_id)

            async def _run() -> Optional[RetrievalQuotaConfig]:
                try:
                    config, cacheable = await loader()
                    if cacheable and self._current_generation(account_id) == start_gen:
                        self.set(account_id, config, is_negative=(config is None))
                    return config
                finally:
                    if self._inflight.get(account_id) is task:
                        self._inflight.pop(account_id, None)

            task = asyncio.create_task(_run())
            self._inflight[account_id] = task

        return await asyncio.shield(task)


_caches: WeakKeyDictionary[Any, _QuotaConfigCache] = WeakKeyDictionary()


def _cache_for(viking_fs: Any) -> Optional[_QuotaConfigCache]:
    try:
        cache = _caches.get(viking_fs)
        if cache is None:
            cache = _QuotaConfigCache()
            _caches[viking_fs] = cache
        return cache
    except TypeError:
        return None


def invalidate_retrieval_quota_config(viking_fs: Any, account_id: Optional[str] = None) -> None:
    """Invalidate cached retrieval quota config for ``viking_fs`` (one account or all)."""
    try:
        cache = _caches.get(viking_fs)
    except TypeError:
        return
    if cache is not None:
        cache.invalidate(account_id)


@dataclass(frozen=True)
class QuotaBucket:
    """One retrieval bucket declared under a purpose profile."""

    name: str
    uris: Tuple[str, ...]
    limit: int
    min_score: Optional[float] = None


@dataclass(frozen=True)
class RetrievalQuotaConfig:
    """Parsed purpose-keyed retrieval quota profiles."""

    profiles: Dict[str, Tuple[QuotaBucket, ...]]

    def select_profile(
        self, purpose: Optional[str], ctx: RequestContext
    ) -> Optional[Tuple[QuotaBucket, ...]]:
        """Select and resolve buckets for ``purpose`` (exact match -> ``default`` -> ``None``)."""
        raw_buckets: Optional[Tuple[QuotaBucket, ...]] = None
        if purpose and purpose in self.profiles:
            raw_buckets = self.profiles[purpose]
        elif "default" in self.profiles:
            raw_buckets = self.profiles["default"]
        if raw_buckets is None:
            return None

        resolved: List[QuotaBucket] = []
        for bucket in raw_buckets:
            resolved_uris: List[str] = []
            for raw_uri in bucket.uris:
                try:
                    expanded = resolve_path_variables(raw_uri)
                    user_resolved = resolve_current_user_uri(expanded, ctx)
                    validated = validate_request_viking_uri(user_resolved, ctx)
                except Exception as exc:
                    logger.info(
                        "skipping invalid retrieval quota uri bucket=%s uri=%s error_type=%s",
                        bucket.name,
                        raw_uri,
                        type(exc).__name__,
                    )
                    continue
                if is_system_uri(validated):
                    logger.warning(
                        "skipping system retrieval quota uri bucket=%s uri=%s",
                        bucket.name,
                        raw_uri,
                    )
                    continue
                if validated not in resolved_uris:
                    resolved_uris.append(validated)
            if not resolved_uris:
                continue
            resolved.append(
                QuotaBucket(
                    name=bucket.name,
                    uris=tuple(resolved_uris),
                    limit=bucket.limit,
                    min_score=bucket.min_score,
                )
            )
        return tuple(resolved) if resolved else None


def _parse_bucket(name: str, raw: Any) -> Optional[QuotaBucket]:
    if not isinstance(raw, Mapping):
        return None
    raw_uris = raw.get("uri")
    if not isinstance(raw_uris, list) or not raw_uris:
        return None
    uris: List[str] = []
    for item in raw_uris:
        if not isinstance(item, str) or not item.strip():
            return None
        uris.append(item.strip())

    raw_limit = raw.get("limit")
    if isinstance(raw_limit, bool) or not isinstance(raw_limit, int) or raw_limit < 0:
        return None
    limit = min(MAX_BUCKET_LIMIT, raw_limit)

    raw_min_score = raw.get("min_score")
    min_score: Optional[float] = None
    if raw_min_score is not None:
        if isinstance(raw_min_score, bool) or not isinstance(raw_min_score, (int, float)):
            return None
        score_val = float(raw_min_score)
        if not 0.0 <= score_val <= 1.0:
            return None
        min_score = score_val

    return QuotaBucket(
        name=name,
        uris=tuple(uris),
        limit=limit,
        min_score=min_score,
    )


def parse_retrieval_quota_config(raw: Any) -> Optional[RetrievalQuotaConfig]:
    """Parse JSON bytes/string or dict into ``RetrievalQuotaConfig``."""
    if raw is None:
        return None
    if isinstance(raw, bytes):
        if len(raw) > MAX_QUOTA_CONFIG_BYTES:
            logger.warning(
                "skipping oversized retrieval quota config bytes=%d max_bytes=%d",
                len(raw),
                MAX_QUOTA_CONFIG_BYTES,
            )
            return None
        raw = raw.decode("utf-8")
    elif isinstance(raw, str):
        raw_size = len(raw.encode("utf-8"))
        if raw_size > MAX_QUOTA_CONFIG_BYTES:
            logger.warning(
                "skipping oversized retrieval quota config bytes=%d max_bytes=%d",
                raw_size,
                MAX_QUOTA_CONFIG_BYTES,
            )
            return None
    data = json.loads(raw) if isinstance(raw, str) else raw
    if not isinstance(data, Mapping):
        return None

    profiles: Dict[str, Tuple[QuotaBucket, ...]] = {}
    for purpose_name, raw_profile in data.items():
        if not isinstance(purpose_name, str) or not purpose_name.strip():
            continue
        if not isinstance(raw_profile, Mapping):
            continue
        buckets: List[QuotaBucket] = []
        for bucket_name, raw_bucket in raw_profile.items():
            if len(buckets) >= MAX_BUCKETS_PER_PROFILE:
                break
            if not isinstance(bucket_name, str) or not bucket_name.strip():
                continue
            parsed = _parse_bucket(bucket_name.strip(), raw_bucket)
            if parsed is not None:
                buckets.append(parsed)
        if buckets:
            profiles[purpose_name.strip()] = tuple(buckets)

    if not profiles:
        return None
    return RetrievalQuotaConfig(profiles=profiles)


async def _load_one_file(
    *,
    viking_fs: Any,
    uri: str,
    ctx: RequestContext,
) -> Tuple[Optional[RetrievalQuotaConfig], bool]:
    """Read and parse config, returning ``(config, cacheable)``.

    Transient I/O errors return ``(None, False)`` so they are not cached,
    whereas explicit 404s and deterministic invalid configs (oversized, malformed
    JSON / UTF-8, or directory at path) return ``(None, True)`` for short
    negative caching.
    """
    try:
        try:
            raw = await viking_fs.read_file(uri, ctx=ctx, max_bytes=MAX_QUOTA_CONFIG_BYTES)
        except TypeError:
            raw = await viking_fs.read_file(uri, ctx=ctx)
        return (parse_retrieval_quota_config(raw) if raw else None), True
    except (FileNotFoundError, NotFoundError):
        return None, True
    except (
        ResourceExhaustedError,
        json.JSONDecodeError,
        UnicodeDecodeError,
        InvalidArgumentError,
    ) as exc:
        logger.log(
            logging.WARNING,
            "ignoring invalid retrieval quota config uri=%s error_type=%s",
            uri,
            type(exc).__name__,
        )
        return None, True
    except Exception as exc:
        logger.log(
            logging.WARNING,
            "failed to load retrieval quota config uri=%s error_type=%s",
            uri,
            type(exc).__name__,
        )
        return None, False


async def load_retrieval_quota_config(
    *,
    service: Any,
    ctx: RequestContext,
) -> Optional[RetrievalQuotaConfig]:
    """Load context search quota config from ``viking://system/strategy/search/context_quotas.json``."""
    viking_fs = getattr(service, "viking_fs", None)
    if viking_fs is None or not callable(getattr(viking_fs, "read_file", None)):
        return None

    async def _loader() -> Tuple[Optional[RetrievalQuotaConfig], bool]:
        return await _load_one_file(
            viking_fs=viking_fs,
            uri=SYSTEM_CONTEXT_QUOTAS_URI,
            ctx=ctx,
        )

    cache = _cache_for(viking_fs)
    if cache is None:
        config, _ = await _loader()
        return config
    return await cache.get_or_load(ctx.account_id, _loader)
