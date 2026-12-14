# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Retrieval quota configuration loaded from OV hidden config files.

Lookup order (first existing valid file wins):
1. User-level: ``viking://user/<user_id>/.retrieval_quotas.json``
2. System-level: ``viking://system/.retrieval_quotas.json``
3. Built-in defaults in code.

File schema (top-level keys are purpose names such as ``default``, ``coding``,
``chat``; each bucket explicitly declares ``uri`` as an array of Viking URIs):

.. code-block:: json

    {
      "default": {
        "events": {"uri": ["viking://~/memories/events"], "limit": 10},
        "team_experiences": {
          "uri": ["viking://resources/team-experiences/"],
          "limit": 3,
          "min_score": 0.2
        }
      }
    }
"""

from __future__ import annotations

import json
import logging
import time
from dataclasses import dataclass
from typing import Any, Dict, List, Mapping, Optional, Tuple

from openviking.core.namespace import canonical_user_root, resolve_current_user_uri
from openviking.core.namespace_constants import (
    RETRIEVAL_QUOTAS_FILENAME,
    SYSTEM_RETRIEVAL_QUOTAS_URI,
)
from openviking.core.path_variables import resolve_path_variables
from openviking.core.uri_validation import validate_request_viking_uri
from openviking.server.identity import RequestContext
from openviking_cli.exceptions import NotFoundError
from openviking_cli.utils.logger import get_logger

logger = get_logger(__name__)

MAX_BUCKETS_PER_PROFILE = 20
MAX_BUCKET_LIMIT = 50
QUOTA_CONFIG_CACHE_TTL_S = 30.0

# Cache keyed by (id(viking_fs), uri) -> (expires_at, parsed_config_or_None)
_cache: Dict[Tuple[int, str], Tuple[float, Optional["RetrievalQuotaConfig"]]] = {}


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
        return tuple(resolved)


def user_retrieval_quotas_uri(ctx: RequestContext) -> str:
    """Return the current user's hidden retrieval quota config URI."""
    return f"{canonical_user_root(ctx)}/{RETRIEVAL_QUOTAS_FILENAME}"


def clear_quota_config_cache() -> None:
    """Clear the in-memory quota config cache (used by tests)."""
    _cache.clear()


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
        raw = raw.decode("utf-8")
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
) -> Optional[RetrievalQuotaConfig]:
    cache_key = (id(viking_fs), uri)
    now = time.monotonic()
    cached = _cache.get(cache_key)
    if cached is not None and cached[0] > now:
        return cached[1]

    config: Optional[RetrievalQuotaConfig] = None
    try:
        raw = await viking_fs.read_file(uri, ctx=ctx)
        if raw:
            config = parse_retrieval_quota_config(raw)
    except (FileNotFoundError, NotFoundError):
        config = None
    except Exception as exc:
        logger.log(
            logging.WARNING,
            "failed to load retrieval quota config uri=%s error_type=%s",
            uri,
            type(exc).__name__,
        )
        return None

    _cache[cache_key] = (now + QUOTA_CONFIG_CACHE_TTL_S, config)
    return config


async def load_retrieval_quota_config(
    *,
    service: Any,
    ctx: RequestContext,
) -> Optional[RetrievalQuotaConfig]:
    """Load retrieval quota config: user hidden file first, then system hidden file."""
    viking_fs = getattr(service, "viking_fs", None)
    if viking_fs is None or not callable(getattr(viking_fs, "read_file", None)):
        return None

    user_config = await _load_one_file(
        viking_fs=viking_fs,
        uri=user_retrieval_quotas_uri(ctx),
        ctx=ctx,
    )
    if user_config is not None:
        return user_config

    return await _load_one_file(
        viking_fs=viking_fs,
        uri=SYSTEM_RETRIEVAL_QUOTAS_URI,
        ctx=ctx,
    )
