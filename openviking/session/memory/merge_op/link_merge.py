# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""
Link merge and dedup logic for MEMORY_FIELDS links field.

Dedup key: from_uri + to_uri + match_text
Merge rules:
- Weight conflict: take max
- link_type and description: latest write wins
"""

from typing import Any, Dict, List


def _dedup_key(link: Dict[str, Any]) -> str:
    """Compute dedup key for a link."""
    return f"{link.get('from_uri', '')}|{link.get('to_uri', '')}|{link.get('match_text', '')}"


def merge_links(existing_links: List[Dict], new_links: List[Dict]) -> List[Dict]:
    """
    Merge link lists with dedup and conflict resolution.

    Dedup key: from_uri + to_uri + match_text
    Weight conflict: take max
    link_type and description: latest write wins
    """
    link_map: Dict[str, Dict[str, Any]] = {}

    # Existing links first, then new links; duplicates within either list
    # merge through the same path as existing/new conflicts.
    for link in [*existing_links, *new_links]:
        key = _dedup_key(link)
        if key not in link_map:
            link_map[key] = dict(link)
            continue
        existing = link_map[key]
        # Weight: take max of the weights actually present; a missing
        # weight on either side must not inject a default.
        weights = [
            weight for weight in (existing.get("weight"), link.get("weight")) if weight is not None
        ]
        if weights:
            existing["weight"] = max(weights)
        # link_type and description: latest write wins
        if "link_type" in link:
            existing["link_type"] = link["link_type"]
        if "description" in link:
            existing["description"] = link["description"]
        # created_at: keep the original

    return list(link_map.values())
