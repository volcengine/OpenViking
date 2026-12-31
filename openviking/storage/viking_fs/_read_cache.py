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


def _matches_prefix(path: str, root: str) -> bool:
    return root == "/" or path == root or path.startswith(root + "/")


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
        # Versions only need to live while a read for that path is in flight.
        # A mutation clears cached entries directly, so an idle mutation no
        # longer leaves per-path bookkeeping behind.
        self._ver: Dict[CacheKey, int] = {}
        self._active_reads: Dict[CacheKey, int] = {}
        # The epoch is reserved for a full clear or the extreme version-table
        # overflow fallback. Exact/prefix invalidation must not disturb
        # unrelated in-flight reads.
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

    def _version_locked(self, key: CacheKey) -> CacheVersion:
        return (self._ver.get(key, 0), self._epoch)

    def begin_read(self, path: str) -> Optional[CacheVersion]:
        """Register an in-flight read and return its pre-read version."""
        if not self._enabled:
            return None
        key = normalize_path(path)
        with self._lock:
            self._active_reads[key] = self._active_reads.get(key, 0) + 1
            return self._version_locked(key)

    def finish_read(self, path: str) -> None:
        """Unregister an in-flight read and discard its version when idle."""
        if not self._enabled:
            return
        key = normalize_path(path)
        with self._lock:
            count = self._active_reads.get(key, 0)
            if count <= 1:
                self._active_reads.pop(key, None)
                self._ver.pop(key, None)
            else:
                self._active_reads[key] = count - 1

    def _bump_locked(self, key: CacheKey) -> None:
        self._ver[key] = self._ver.get(key, 0) + 1
        self.bumps += 1
        if len(self._ver) > self._max_version_entries:
            # This fallback invalidates all reads already in flight. It is
            # intentionally exceptional; normal mutations only touch the
            # exact paths that actually have active readers.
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
        if not self._enabled or not text:
            return
        if size_bytes is None:
            size_bytes = len(text.encode("utf-8"))
        if size_bytes > self._max_entry_bytes:
            return
        cache_key = normalize_path(key)
        with self._lock:
            # A writer may have invalidated the path while the backend read was
            # in flight. Refuse to publish content captured before that write.
            if version is not None and version != self._version_locked(cache_key):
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
        if not self._enabled:
            return 0
        key = normalize_path(path)
        with self._lock:
            existed = key in self._data
            has_reader = key in self._active_reads
            if not existed and not has_reader:
                return 0
            if has_reader:
                self._bump_locked(key)
            self._data.pop(key, None)
            if existed:
                self.invalidations += 1
            return int(existed)

    def invalidate_prefix(self, prefix: str) -> int:
        """Invalidate a path and its subtree without matching sibling prefixes."""
        if not self._enabled:
            return 0
        root = normalize_path(prefix).rstrip("/") or "/"
        with self._lock:
            keys = [key for key in self._data if _matches_prefix(key, root)]
            active_keys = [key for key in self._active_reads if _matches_prefix(key, root)]
            if not keys and not active_keys:
                return 0
            for key in keys:
                self._data.pop(key, None)
            # Only paths with an actual in-flight read need a version bump.
            # In particular, a mutation must not age unrelated cache entries
            # or force them to miss through a global epoch.
            for key in active_keys:
                self._bump_locked(key)
            self.invalidations += len(keys)
            return len(keys)

    def clear(self) -> None:
        if not self._enabled:
            return
        with self._lock:
            self._data.clear()
            self._ver.clear()
            # Prevent any in-flight read from repopulating a cleared cache.
            self._epoch += 1

    def observe_mutation(self, operation: str, paths: Tuple[str, ...]) -> None:
        """Invalidate cached bodies after a mutation through AsyncAGFSClient."""
        if not self._enabled:
            return
        exact = operation in {"write", "append", "rm_file", "cp_file", "_copy_file"}
        for path in paths:
            if exact:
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
