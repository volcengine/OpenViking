# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Endpoint helpers shared by Jev configuration and clients."""

from typing import Optional
from urllib.parse import urlsplit


def validate_jev_api_url(value: str) -> str:
    """Validate a complete request URL without changing its spelling."""
    try:
        url = urlsplit(value)
        if (
            url.scheme not in {"http", "https"}
            or not url.hostname
            or any(character.isspace() for character in value)
        ):
            raise ValueError
        # Accessing port rejects malformed and out-of-range values.
        _ = url.port
    except ValueError:
        raise ValueError(
            "Jev api_url must be a complete http:// or https:// URL "
            "with a host and valid port, without whitespace"
        ) from None
    return value


def resolve_jev_api_url(api_base: str, api_url: Optional[str] = None) -> str:
    """Prefer a complete URL, retaining legacy base-path suffix behavior."""
    if api_url is not None:
        return validate_jev_api_url(api_url)
    base = api_base.rstrip("/")
    return base if base.endswith("/v1/systemone") else f"{base}/v1/systemone"
