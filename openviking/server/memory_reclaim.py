# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Bounded, opt-in reclamation of free glibc heap pages in a server process."""

import asyncio
import ctypes
import os
import sys
import threading
import time
from pathlib import Path
from typing import TYPE_CHECKING

from openviking_cli.utils import get_logger

if TYPE_CHECKING:
    from openviking.server.config import MemoryReclaimConfig

logger = get_logger(__name__)


class _Mallinfo2(ctypes.Structure):
    # malloc.h uses size_t for every field. The older mallinfo ABI uses int and
    # overflows on large heaps, so it is deliberately not a fallback.
    _fields_ = [
        (name, ctypes.c_size_t)
        for name in (
            "arena",
            "ordblks",
            "smblks",
            "hblks",
            "hblkhd",
            "usmblks",
            "fsmblks",
            "uordblks",
            "fordblks",
            "keepcost",
        )
    ]


class _DlInfo(ctypes.Structure):
    _fields_ = [
        ("dli_fname", ctypes.c_char_p),
        ("dli_fbase", ctypes.c_void_p),
        ("dli_sname", ctypes.c_char_p),
        ("dli_saddr", ctypes.c_void_p),
    ]


class _GlibcAllocator:
    def __init__(self, libc) -> None:
        self._libc = libc
        libc.mallinfo2.argtypes = []
        libc.mallinfo2.restype = _Mallinfo2
        libc.malloc_trim.argtypes = [ctypes.c_size_t]
        libc.malloc_trim.restype = ctypes.c_int

    @classmethod
    def load(cls):
        if sys.platform != "linux":
            return None
        try:
            # Use the process symbol namespace, not a separately loaded libc.
            libc = ctypes.CDLL(None)
            if not hasattr(libc, "gnu_get_libc_version"):
                return None
            libc.dladdr.argtypes = [ctypes.c_void_p, ctypes.POINTER(_DlInfo)]
            libc.dladdr.restype = ctypes.c_int
            libraries = set()
            for name in ("malloc", "calloc", "realloc", "free", "mallinfo2", "malloc_trim"):
                info = _DlInfo()
                symbol = ctypes.cast(getattr(libc, name), ctypes.c_void_p)
                if not libc.dladdr(symbol, ctypes.byref(info)) or not info.dli_fbase:
                    return None
                libraries.add(info.dli_fbase)
            # An interposed allocator (e.g. LD_PRELOAD=libjemalloc.so) must not
            # be measured or controlled through glibc's unrelated heap hooks.
            if len(libraries) != 1:
                return None
            return cls(libc)
        except (AttributeError, OSError):
            return None

    def heap_info(self) -> tuple[int, int]:
        info = self._libc.mallinfo2()
        return info.fordblks, info.arena

    def trim(self) -> bool:
        return bool(self._libc.malloc_trim(0))


def _resident_bytes() -> int | None:
    """Sample current resident memory, never the process's historical peak."""
    try:
        return int(Path("/proc/self/statm").read_text().split()[1]) * os.sysconf("SC_PAGE_SIZE")
    except (OSError, ValueError, IndexError):
        return None


class MemoryReclaimer:
    """One serial worker per server runtime; never force Python garbage collection."""

    def __init__(self, config: "MemoryReclaimConfig") -> None:
        self._config = config
        self._allocator = None
        self._thread: threading.Thread | None = None
        self._stop = threading.Event()
        self._last_attempt: float | None = None

    def start(self) -> None:
        if not self._config.enabled or self._thread is not None:
            return
        self._allocator = _GlibcAllocator.load()
        if self._allocator is None:
            logger.info(
                "Allocator memory reclamation unavailable: requires Linux with "
                "glibc mallinfo2 and no interposed allocator"
            )
            return
        self._stop.clear()
        self._thread = threading.Thread(
            target=self._run, name="openviking-memory-reclaim", daemon=True
        )
        self._thread.start()

    async def close(self) -> None:
        self._stop.set()
        if self._thread is not None:
            # A native trim cannot be cancelled safely. Drain it off the event
            # loop before releasing the runtime's other resources.
            await asyncio.to_thread(self._thread.join)
            self._thread = None

    def _run(self) -> None:
        # Wait before the first check so startup is not a reclamation trigger.
        while not self._stop.wait(self._config.check_interval_seconds):
            try:
                self._check()
            except Exception:
                # Reclamation is optional; retry at the next interval without
                # taking down the server or spinning on repeated errors.
                logger.warning("Allocator memory reclamation failed", exc_info=True)

    def _check(self) -> None:
        now = time.monotonic()
        config = self._config
        if self._last_attempt is not None and now - self._last_attempt < config.cooldown_seconds:
            return
        free_bytes, arena_bytes = self._allocator.heap_info()
        if (
            arena_bytes <= 0
            or free_bytes < config.min_free_bytes
            or free_bytes / arena_bytes < config.min_free_ratio
            or self._stop.is_set()
        ):
            return
        rss_before = _resident_bytes()
        started = time.monotonic()
        try:
            released = self._allocator.trim()
        finally:
            # Failed/no-op attempts also cool down. mallinfo2 counts reusable
            # virtual heap space, including pages already returned to the OS.
            self._last_attempt = time.monotonic()
        rss_after = _resident_bytes()
        logger.info(
            "Allocator memory reclaim: free_bytes=%d arena_bytes=%d "
            "trim_released=%s rss_before_bytes=%s rss_after_bytes=%s duration_seconds=%.3f",
            free_bytes,
            arena_bytes,
            released,
            rss_before,
            rss_after,
            time.monotonic() - started,
        )
