# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Tests for the in-process LRU cache."""

from openviking.utils.lru_cache import LRUCache


def test_lru_cache_evicts_least_recently_used():
    cache = LRUCache(maxsize=2)
    cache.put("a", None)
    cache.put("b", "2")
    assert cache.get("a", "missing") is None
    cache.put("c", "3")
    assert cache.get("b", "missing") == "missing"
    assert cache.get("a", "missing") is None
    assert cache.get("c") == "3"
    assert len(cache) == 2
