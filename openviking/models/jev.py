# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Shared primitives for Jev-compatible System One endpoints."""

from typing import Dict, Optional, Tuple
from urllib.parse import urlsplit

from openviking_cli.utils.jev import resolve_jev_api_url, validate_jev_api_url

MODE_NOUL = "noul"
MODE_CHOICE = "choice"
DEFAULT_SYSTEM_ONE_API_BASE = "https://api.typesafe.ai"
DEFAULT_SYSTEM_ONE_URL = f"{DEFAULT_SYSTEM_ONE_API_BASE}/v1/systemone"

PROTOCOL_SYSTEMONE = "systemone"
PROTOCOL_GOOGLE = "google"
GOOGLE_DECISIONS_HOST = "generativelanguage.googleapis.com"
DEFAULT_GOOGLE_DECISIONS_URL = f"https://{GOOGLE_DECISIONS_HOST}/v1beta/decisions"
DEFAULT_GOOGLE_DECISIONS_MODEL = "gemini-decision-1"


def resolve_google_decisions_url(
    api_base: str = DEFAULT_GOOGLE_DECISIONS_URL, api_url: Optional[str] = None
) -> str:
    """Resolve a complete Google Decisions endpoint from a base or explicit URL."""
    if api_url is not None:
        return validate_jev_api_url(api_url)
    base = api_base.rstrip("/")
    if not urlsplit(base).path.strip("/"):
        base = f"{base}/v1beta"
    return base if base.endswith("/decisions") else f"{base}/decisions"


def resolve_jev_target(config) -> Tuple[str, str, Dict[str, str]]:
    """Resolve a System One endpoint, model, and headers from supported configs."""
    if hasattr(config, "resolved_api_base"):
        return (
            config.resolved_api_base(),
            config.resolved_model(),
            config.resolved_extra_headers(),
        )

    api_url = resolve_jev_api_url(config.api_base or DEFAULT_SYSTEM_ONE_API_BASE, config.api_url)
    default_model = (
        "typesafe-ai/jev" if urlsplit(api_url).hostname == "ai-gateway.vercel.sh" else "jev-latest"
    )
    return api_url, config.model or default_model, dict(config.extra_headers or {})


def validate_jev_probability(value: object, *, label: str = "Jev probability") -> float:
    """Validate and normalize one probability returned by System One."""
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not 0 <= value <= 1:
        raise ValueError(f"Invalid {label}: {value!r}")
    return float(value)
