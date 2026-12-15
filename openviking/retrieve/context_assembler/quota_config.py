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

import json
import logging
from dataclasses import dataclass
from typing import Any, Dict, List, Mapping, Optional, Tuple

from openviking.core.namespace import resolve_current_user_uri
from openviking.core.namespace_constants import SYSTEM_CONTEXT_QUOTAS_URI
from openviking.core.namespace_policy import is_system_uri
from openviking.core.path_variables import resolve_path_variables
from openviking.core.uri_validation import validate_request_viking_uri
from openviking.server.identity import RequestContext
from openviking_cli.exceptions import NotFoundError
from openviking_cli.utils.logger import get_logger

logger = get_logger(__name__)

MAX_BUCKETS_PER_PROFILE = 20
MAX_BUCKET_LIMIT = 50
MAX_QUOTA_CONFIG_BYTES = 64 * 1024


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
) -> Optional[RetrievalQuotaConfig]:
    try:
        try:
            raw = await viking_fs.read_file(uri, ctx=ctx, max_bytes=MAX_QUOTA_CONFIG_BYTES)
        except TypeError:
            raw = await viking_fs.read_file(uri, ctx=ctx)
        return parse_retrieval_quota_config(raw) if raw else None
    except (FileNotFoundError, NotFoundError):
        return None
    except Exception as exc:
        logger.log(
            logging.WARNING,
            "failed to load retrieval quota config uri=%s error_type=%s",
            uri,
            type(exc).__name__,
        )
        return None


async def load_retrieval_quota_config(
    *,
    service: Any,
    ctx: RequestContext,
) -> Optional[RetrievalQuotaConfig]:
    """Load context search quota config from ``viking://system/strategy/search/context_quotas.json``."""
    viking_fs = getattr(service, "viking_fs", None)
    if viking_fs is None or not callable(getattr(viking_fs, "read_file", None)):
        return None

    return await _load_one_file(
        viking_fs=viking_fs,
        uri=SYSTEM_CONTEXT_QUOTAS_URI,
        ctx=ctx,
    )
