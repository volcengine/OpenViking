# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Public Item Search request options."""

from __future__ import annotations


def validate_item_search_request(
    enabled: bool,
    *,
    mode: str = "list",
    read_content: bool = False,
    include_provenance: bool = False,
    events_time_decay_protection: str | None = None,
) -> None:
    """Validate Item mode restrictions shared by retrieval endpoints."""
    if not enabled:
        return
    if mode != "list":
        raise ValueError("search_as_item requires mode='list'")
    if read_content:
        raise ValueError("read_content is not supported with search_as_item")
    if include_provenance:
        raise ValueError("include_provenance is not supported with search_as_item")
    if events_time_decay_protection is not None:
        raise ValueError("Item Search does not support event time decay")
