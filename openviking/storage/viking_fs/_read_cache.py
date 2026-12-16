# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Instance-local cache for complete text bodies read through VikingFS.

The cache is opt-in. Callers must resolve the URI and pass ACL/namespace
authorization before consulting it. Keys are canonical AGFS paths so equivalent
URIs share one entry and every mutation path can invalidate the same key.
"""

from __future__ import annotations

import threading
import time
from collections import OrderedDict
from typing import Any, Dict, Optional, Tuple

CacheKey = str
CacheVersion = Tuple[int, int]  # (per-path version, cache epoch)


def normalize_path(path: str) -> str:
    """Return one canonical absolute AGFS path for cache keys and invalidation."""
    value = str(path)
    if not value.startswith("/"):
        value = "/" + value
    normalized = "/" + "/".join(part for part in value.split("/") if part)
    return normalized or "/"


class ReadContentCache:
    """TTL-bounded LRU text cache owned by one VikingFS instance."""

    def __init__(
        self,
        *,
        enabled: bool = False,
        ttl_seconds: float = 600.0,
        max_entries: int = 4096,
        max_entry_bytes: int = 256 * 1024,
        max_version_entries: int = 65536,
    ) -> None:
        self._enabled = enabled
        self._ttl_seconds = float(ttl_seconds)
        self._max_entries = max_entries
        self._max_entry_bytes = max_entry_bytes
        self._max_version_entries = max_version_entries
        self._data: "OrderedDict[CacheKey, Tuple[str, float]]" = OrderedDict()
        self._ver: Dict[CacheKey, int] = {}
        # The epoch is used only to reject an in-flight read that overlaps a
        # mutation or clear. It must never invalidate otherwise-unrelated hits.
        self._epoch = 0
        self._lock = threading.RLock()
        self.hits = 0
        self.misses = 0
        self.invalidations = 0
        self.stores = 0
        self.version_misses = 0
        self.bumps = 0

    @property
    def enabled(self) -> bool:
        return self._enabled

    def __len__(self) -> int:
        with self._lock:
            return len(self._data)

    # ---------- versions ----------

    def version(self, path: str) -> CacheVersion:
        """Capture the version before a backend read; mutations bump it."""
        key = normalize_path(path)
        with self._lock:
            return (self._ver.get(key, 0), self._epoch)

    def bump(self, path: str) -> None:
        """Invalidate cached and in-flight entries for one path."""
        key = normalize_path(path)
        with self._lock:
            self._ver[key] = self._ver.get(key, 0) + 1
            self.bumps += 1
            if len(self._ver) > self._max_version_entries:
                # The epoch change rejects reads already in flight. Cached
                # entries are governed only by exact/prefix deletion and TTL.
                self._ver.clear()
                self._epoch += 1

    # ---------- read / write ----------

    def get(self, key: CacheKey) -> Optional[str]:
        if not self._enabled:
            return None
        cache_key = normalize_path(key)
        with self._lock:
            item = self._data.get(cache_key)
            if item is None:
                self.misses += 1
                return None
            text, expire_at = item
            if expire_at <= time.monotonic():
                self._data.pop(cache_key, None)
                self.misses += 1
                return None
            self._data.move_to_end(cache_key)
            self.hits += 1
            return text

    def put(
        self,
        key: CacheKey,
        text: str,
        version: Optional[CacheVersion] = None,
        *,
        size_bytes: Optional[int] = None,
    ) -> None:
        cache_key = normalize_path(key)
        if size_bytes is None:
            size_bytes = len(text.encode("utf-8"))
        if not self._enabled or not text or size_bytes > self._max_entry_bytes:
            return
        with self._lock:
            # A writer may have invalidated the path while the backend read was
            # in flight. Refuse to publish content captured before that write.
            if version is not None and version != self.version(cache_key):
                self.version_misses += 1
                return
            self._data[cache_key] = (text, time.monotonic() + self._ttl_seconds)
            self._data.move_to_end(cache_key)
            self.stores += 1
            while len(self._data) > self._max_entries:
                self._data.popitem(last=False)

    # ---------- invalidation ----------

    def invalidate(self, path: str) -> int:
        """Invalidate one canonical path."""
        key = normalize_path(path)
        with self._lock:
            self.bump(key)
            existed = self._data.pop(key, None) is not None
            if existed:
                self.invalidations += 1
            return int(existed)

    def invalidate_prefix(self, prefix: str) -> int:
        """Invalidate a path and its subtree without matching sibling prefixes."""
        root = normalize_path(prefix).rstrip("/")
        if not root:
            return 0
        with self._lock:
            # Reject in-flight reads that overlap the mutation. Existing entries
            # outside this subtree remain valid and continue to hit.
            self._epoch += 1
            keys = [
                key for key in self._data if key.rstrip("/") == root or key.startswith(root + "/")
            ]
            for key in keys:
                self._data.pop(key, None)
                self.bump(key)
            self.invalidations += len(keys)
            return len(keys)

    def clear(self) -> None:
        with self._lock:
            self._data.clear()
            self._ver.clear()
            # Prevent any in-flight read from repopulating a cleared cache.
            self._epoch += 1

    def observe_mutation(self, operation: str, paths: Tuple[str, ...]) -> None:
        """Invalidate cached bodies after a mutation through AsyncAGFSClient."""
        for path in paths:
            if operation == "write":
                self.invalidate(path)
            else:
                self.invalidate_prefix(path)

    def reset_stats(self) -> None:
        with self._lock:
            self.hits = self.misses = self.invalidations = self.stores = 0
            self.version_misses = self.bumps = 0

    def stats(self) -> Dict[str, Any]:
        with self._lock:
            total = self.hits + self.misses
            return {
                "enabled": self._enabled,
                "entries": len(self._data),
                "hits": self.hits,
                "misses": self.misses,
                "stores": self.stores,
                "invalidations": self.invalidations,
                "version_misses": self.version_misses,
                "bumps": self.bumps,
                "hit_rate": (self.hits / total) if total else 0.0,
                "ttl_s": self._ttl_seconds,
                "max_entries": self._max_entries,
            }
