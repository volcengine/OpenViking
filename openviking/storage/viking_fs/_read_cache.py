# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Instance-local cache for complete text bodies read through VikingFS.

The cache is opt-in. Callers must resolve the URI and pass ACL/namespace
authorization before consulting it. Writes bump a per-URI version so an
in-flight read cannot repopulate stale content after a mutation. Each
``VikingFS`` owns its own cache, isolating workspaces that share a process.
"""

from __future__ import annotations

import threading
import time
from collections import OrderedDict
from typing import Any, Dict, Optional, Tuple

CacheKey = Tuple[str, str, str]
CacheVersion = Tuple[int, int]  # (per-uri version, prefix epoch)


def make_key(ctx: Any, uri: str) -> CacheKey:
    """Build a key from (account, user, uri) so users never share entries."""
    user = getattr(ctx, "user", None)
    account = str(getattr(user, "account_id", None) or getattr(ctx, "account_id", "") or "")
    uid = str(getattr(user, "user_id", None) or getattr(user, "uid", None) or user or "")
    return (account, uid, uri)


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
        self._data: "OrderedDict[CacheKey, Tuple[str, float, CacheVersion]]" = OrderedDict()
        self._by_uri: Dict[str, set[CacheKey]] = {}
        self._ver: Dict[str, int] = {}
        self._prefix_epoch = 0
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

    def version(self, uri: str) -> CacheVersion:
        """Read the version before the underlying read; writers bump afterwards."""
        with self._lock:
            return (self._ver.get(uri, 0), self._prefix_epoch)

    def bump(self, uri: str) -> None:
        """Invalidate cached and in-flight entries for one URI."""
        with self._lock:
            self._ver[uri] = self._ver.get(uri, 0) + 1
            self.bumps += 1
            if len(self._ver) > self._max_version_entries:
                # Bound version memory. Moving the prefix epoch forward makes
                # every entry captured before this point a version miss.
                self._ver.clear()
                self._prefix_epoch += 1

    # ---------- read / write ----------

    def get(self, key: CacheKey, version: Optional[CacheVersion] = None) -> Optional[str]:
        if not self._enabled:
            return None
        with self._lock:
            item = self._data.get(key)
            if item is None:
                self.misses += 1
                return None
            text, expire_at, ver = item
            if version is not None and ver != version:
                self._drop(key)
                self.misses += 1
                self.version_misses += 1
                return None
            if expire_at <= time.monotonic():
                self._drop(key)
                self.misses += 1
                return None
            self._data.move_to_end(key)
            self.hits += 1
            return text

    def put(
        self,
        key: CacheKey,
        text: str,
        version: Optional[CacheVersion] = None,
    ) -> None:
        if not self._enabled or not text or len(text.encode("utf-8")) > self._max_entry_bytes:
            return
        with self._lock:
            # A writer may have invalidated this URI while the backend read was
            # in flight. Refuse to publish content captured before that write.
            if version is not None and version != self.version(key[2]):
                self.version_misses += 1
                return
            self._data[key] = (
                text,
                time.monotonic() + self._ttl_seconds,
                version if version is not None else (0, 0),
            )
            self._by_uri.setdefault(key[2], set()).add(key)
            self._data.move_to_end(key)
            self.stores += 1
            while len(self._data) > self._max_entries:
                oldest, _ = self._data.popitem(last=False)
                self._discard_index(oldest)

    def _discard_index(self, key: CacheKey) -> None:
        keys = self._by_uri.get(key[2])
        if keys is not None:
            keys.discard(key)
            if not keys:
                self._by_uri.pop(key[2], None)

    def _drop(self, key: CacheKey) -> None:
        self._data.pop(key, None)
        self._discard_index(key)

    # ---------- invalidation ----------

    def invalidate(self, uri: str) -> int:
        """Invalidate one URI for every user: bump first, then drop entries."""
        with self._lock:
            self.bump(uri)
            keys = self._by_uri.pop(uri, set())
            for key in keys:
                self._data.pop(key, None)
            self.invalidations += len(keys)
            return len(keys)

    def invalidate_prefix(self, prefix: str) -> int:
        """Invalidate one URI and its subtree without matching sibling prefixes."""
        root = prefix.rstrip("/")
        with self._lock:
            self._prefix_epoch += 1
            keys = [
                key
                for key in self._data
                if key[2].rstrip("/") == root or key[2].startswith(root + "/")
            ]
            for key in keys:
                self._data.pop(key, None)
                self._discard_index(key)
            self.invalidations += len(keys)
            return len(keys)

    def clear(self) -> None:
        with self._lock:
            self._data.clear()
            self._by_uri.clear()
            # Prevent an in-flight read from repopulating a cleared cache.
            self._prefix_epoch += 1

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
