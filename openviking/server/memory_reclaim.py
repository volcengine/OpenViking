# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Bounded, opt-in low-load reclamation of free glibc heap pages."""

from __future__ import annotations

import asyncio
import ctypes
import os
import sys
import threading
import time
from pathlib import Path
from typing import TYPE_CHECKING

from starlette.types import ASGIApp, Receive, Scope, Send

from openviking_cli.utils import get_logger

if TYPE_CHECKING:
    from openviking.server.config import MemoryReclaimConfig

logger = get_logger(__name__)

_PROBE_PATHS = frozenset({"/health", "/ready", "/metrics"})


class RequestActivityTracker:
    """Track in-flight requests and the end time of the last non-probe request."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._in_flight = 0
        self._last_activity: float | None = None

    def request_started(self) -> None:
        with self._lock:
            self._in_flight += 1

    def request_finished(self) -> None:
        now = time.monotonic()
        with self._lock:
            if self._in_flight > 0:
                self._in_flight -= 1
            self._last_activity = now

    def is_idle(self, idle_seconds: float, *, now: float | None = None) -> bool:
        current = time.monotonic() if now is None else now
        with self._lock:
            if self._in_flight > 0:
                return False
            if idle_seconds <= 0 or self._last_activity is None:
                return True
            return current - self._last_activity >= idle_seconds


class RequestActivityMiddleware:
    """Lightweight ASGI middleware feeding request activity to MemoryReclaimer."""

    def __init__(self, app: ASGIApp, tracker: RequestActivityTracker) -> None:
        self.app = app
        self._tracker = tracker

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        scope_type = scope["type"]
        if scope_type not in ("http", "websocket"):
            await self.app(scope, receive, send)
            return
        if scope_type == "http" and scope.get("path") in _PROBE_PATHS:
            await self.app(scope, receive, send)
            return

        self._tracker.request_started()
        try:
            await self.app(scope, receive, send)
        finally:
            self._tracker.request_finished()


class _Mallinfo2(ctypes.Structure):
    # malloc.h defines every mallinfo2 field as size_t. The legacy mallinfo ABI
    # uses 32-bit int and overflows on heaps >= 2 GiB, so it is not a fallback.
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
    _PROBE_BYTES = 128 * 1024

    def __init__(self, libc) -> None:
        self._libc = libc
        libc.mallinfo2.argtypes = []
        libc.mallinfo2.restype = _Mallinfo2
        libc.malloc_trim.argtypes = [ctypes.c_size_t]
        libc.malloc_trim.restype = ctypes.c_int

    @classmethod
    def _dladdr_info(cls, libc, name: str) -> _DlInfo | None:
        info = _DlInfo()
        symbol = ctypes.cast(getattr(libc, name), ctypes.c_void_p)
        if not libc.dladdr(symbol, ctypes.byref(info)) or not info.dli_fbase:
            return None
        return info

    @classmethod
    def _probe_malloc_uses_glibc(cls, libc) -> bool:
        """Confirm malloc/free actually report through glibc's mallinfo2."""
        libc.mallinfo2.argtypes = []
        libc.mallinfo2.restype = _Mallinfo2
        libc.malloc.argtypes = [ctypes.c_size_t]
        libc.malloc.restype = ctypes.c_void_p
        libc.free.argtypes = [ctypes.c_void_p]
        libc.free.restype = None

        for _ in range(3):
            before = libc.mallinfo2()
            ptr = libc.malloc(cls._PROBE_BYTES)
            if not ptr:
                return False
            try:
                during = libc.mallinfo2()
            finally:
                libc.free(ptr)
            before_total = before.uordblks + before.hblkhd
            during_total = during.uordblks + during.hblkhd
            if during_total >= before_total + cls._PROBE_BYTES:
                return True
        return False

    @classmethod
    def load(cls):
        if sys.platform != "linux":
            return None
        try:
            # Resolve symbols in the process namespace rather than loading libc separately.
            libc = ctypes.CDLL(None)
            if not hasattr(libc, "gnu_get_libc_version"):
                return None
            libc.dladdr.argtypes = [ctypes.c_void_p, ctypes.POINTER(_DlInfo)]
            libc.dladdr.restype = ctypes.c_int

            libc_bases = set()
            for name in ("gnu_get_libc_version", "mallinfo2", "malloc_trim"):
                info = cls._dladdr_info(libc, name)
                if info is None:
                    return None
                libc_bases.add(info.dli_fbase)
            if len(libc_bases) != 1:
                return None
            libc_base = next(iter(libc_bases))

            try:
                exe_realpath = os.path.realpath("/proc/self/exe")
            except OSError:
                exe_realpath = None

            needs_probe = False
            for name in ("malloc", "calloc", "realloc", "free"):
                info = cls._dladdr_info(libc, name)
                if info is None:
                    return None
                if info.dli_fbase == libc_base:
                    continue
                # On non-PIE Linux Python binaries, dlsym(RTLD_DEFAULT, "malloc")
                # can resolve to the main executable's canonical PLT stub rather
                # than libc.so.6 directly. Allow that only when the symbol maps
                # to /proc/self/exe and verify with a live mallinfo2 probe.
                fname = (
                    info.dli_fname.decode("utf-8", errors="surrogateescape")
                    if info.dli_fname
                    else ""
                )
                if exe_realpath and fname and os.path.realpath(fname) == exe_realpath:
                    needs_probe = True
                    continue
                return None

            if needs_probe and not cls._probe_malloc_uses_glibc(libc):
                return None
            return cls(libc)
        except (AttributeError, OSError):
            return None

    def heap_info(self) -> tuple[int, int]:
        info = self._libc.mallinfo2()
        return info.fordblks, info.arena

    def trim(self, pad: int = 0) -> bool:
        return bool(self._libc.malloc_trim(pad))


def _resident_bytes() -> int | None:
    """Sample current resident set size in bytes from /proc/self/statm."""
    try:
        return int(Path("/proc/self/statm").read_text().split()[1]) * os.sysconf("SC_PAGE_SIZE")
    except (OSError, ValueError, IndexError):
        return None


class MemoryReclaimer:
    """One serial background worker per server runtime; never forces Python GC."""

    def __init__(
        self,
        config: "MemoryReclaimConfig",
        activity: RequestActivityTracker | None = None,
    ) -> None:
        self._config = config
        self._activity = activity
        self._allocator = None
        self._thread: threading.Thread | None = None
        self._stop = threading.Event()
        self._last_attempt: float | None = None
        self._post_trim_rss: int | None = None
        self._post_trim_free_bytes: int | None = None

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
            # Drain any in-flight native trim off the event loop before shutdown continues.
            await asyncio.to_thread(self._thread.join)
            self._thread = None

    def _run(self) -> None:
        # Wait one interval before the first check so startup activity is not trimmed.
        while not self._stop.wait(self._config.check_interval_seconds):
            try:
                self._check()
            except Exception:
                logger.warning("Allocator memory reclamation failed", exc_info=True)

    def _check(self) -> None:
        now = time.monotonic()
        config = self._config
        if self._last_attempt is not None and now - self._last_attempt < config.cooldown_seconds:
            return
        if self._activity is not None and not self._activity.is_idle(config.idle_seconds, now=now):
            return

        free_bytes, arena_bytes = self._allocator.heap_info()
        rss_before = _resident_bytes()

        # Track downward drifts so subsequent growth is measured from the true floor.
        if self._post_trim_rss is not None and rss_before is not None:
            if rss_before < self._post_trim_rss:
                self._post_trim_rss = rss_before
        if self._post_trim_free_bytes is not None and free_bytes < self._post_trim_free_bytes:
            self._post_trim_free_bytes = free_bytes

        if (
            arena_bytes <= 0
            or free_bytes < config.min_free_bytes
            or free_bytes / arena_bytes < config.min_free_ratio
            or (rss_before is not None and rss_before < config.min_free_bytes)
            or self._stop.is_set()
        ):
            return

        # glibc malloc_trim() releases physical pages via madvise(MADV_DONTNEED)
        # without always shrinking mallinfo2().fordblks. Avoid repeating futile
        # trims while idle until RSS or allocator free bytes grow meaningfully.
        if (
            self._post_trim_rss is not None
            and rss_before is not None
            and self._post_trim_free_bytes is not None
        ):
            rss_growth = rss_before - self._post_trim_rss
            free_growth = free_bytes - self._post_trim_free_bytes
            if rss_growth < config.min_free_bytes and free_growth < config.min_free_bytes:
                return

        started = time.monotonic()
        try:
            released = self._allocator.trim(config.trim_pad_bytes)
        finally:
            self._last_attempt = time.monotonic()

        rss_after = _resident_bytes()
        try:
            free_after, _ = self._allocator.heap_info()
        except Exception:
            free_after = free_bytes
        self._post_trim_rss = rss_after
        self._post_trim_free_bytes = free_after

        reclaimed_bytes = (
            rss_before - rss_after if rss_before is not None and rss_after is not None else None
        )
        logger.info(
            "Allocator memory reclaim: free_bytes=%d arena_bytes=%d pad_bytes=%d "
            "trim_released=%s rss_before_bytes=%s rss_after_bytes=%s "
            "reclaimed_bytes=%s duration_seconds=%.3f",
            free_bytes,
            arena_bytes,
            config.trim_pad_bytes,
            released,
            rss_before,
            rss_after,
            reclaimed_bytes,
            time.monotonic() - started,
        )
