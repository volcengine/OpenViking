# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Parse native memory plugin User-Agent identifiers."""

import re

_NATIVE_MEMORY_USER_AGENT = re.compile(
    r"openviking-memory-([a-z0-9][a-z0-9_-]{0,31})/[a-z0-9][a-z0-9._+-]{0,79}",
    re.ASCII | re.IGNORECASE,
)


def client_harness_from_user_agent(user_agent: str) -> str | None:
    """Return a bounded, normalized label for a native memory plugin."""
    match = _NATIVE_MEMORY_USER_AGENT.fullmatch(user_agent)
    return match[1].lower().replace("-", "_") if match else None
