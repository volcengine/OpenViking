# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Tests for opt-in low-load glibc allocator memory reclamation."""

from __future__ import annotations

import asyncio
import gc
import sys
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest
from fastapi import FastAPI
from pydantic import ValidationError

from openviking.server import memory_reclaim
from openviking.server.config import MemoryReclaimConfig, ServerConfig
from openviking.server.memory_reclaim import (
    MemoryReclaimer,
    RequestActivityMiddleware,
    RequestActivityTracker,
    _GlibcAllocator,
)


class _FakeAllocator:
    def __init__(
        self,
        *,
        free_bytes: int = 300 * 1024 * 1024,
        arena_bytes: int = 512 * 1024 * 1024,
        trim_result: bool = True,
        on_trim=None,
    ) -> None:
        self.free_bytes = free_bytes
        self.arena_bytes = arena_bytes
        self.trim_result = trim_result
        self.on_trim = on_trim
        self.trim_calls: list[int] = []

    def heap_info(self) -> tuple[int, int]:
        return self.free_bytes, self.arena_bytes

    def trim(self, pad: int = 0) -> bool:
        self.trim_calls.append(pad)
        if self.on_trim is not None:
            return self.on_trim(pad)
        return self.trim_result


class TestMemoryReclaimConfig:
    def test_defaults_and_server_config(self):
        cfg = ServerConfig()
        assert cfg.memory_reclaim.enabled is False
        assert cfg.memory_reclaim.check_interval_seconds == 60.0
        assert cfg.memory_reclaim.min_free_bytes == 256 * 1024 * 1024
        assert cfg.memory_reclaim.min_free_ratio == 0.2
        assert cfg.memory_reclaim.idle_seconds == 30.0
        assert cfg.memory_reclaim.cooldown_seconds == 300.0
        assert cfg.memory_reclaim.trim_pad_bytes == 0

    @pytest.mark.parametrize(
        "kwargs",
        [
            {"check_interval_seconds": 0},
            {"check_interval_seconds": float("nan")},
            {"min_free_bytes": 0},
            {"min_free_ratio": 0},
            {"min_free_ratio": 1.1},
            {"idle_seconds": -1},
            {"idle_seconds": float("inf")},
            {"cooldown_seconds": 0},
            {"trim_pad_bytes": -1},
        ],
    )
    def test_invalid_values_rejected(self, kwargs):
        with pytest.raises(ValidationError):
            MemoryReclaimConfig(**kwargs)


class TestRequestActivity:
    def test_tracker_idle_states(self):
        tracker = RequestActivityTracker()
        assert tracker.is_idle(30.0) is True

        tracker.request_started()
        assert tracker.is_idle(0.0) is False
        assert tracker.is_idle(30.0) is False

        tracker.request_finished()
        assert tracker.is_idle(0.0) is True
        assert tracker.is_idle(30.0) is False
        assert tracker.is_idle(30.0, now=time.monotonic() + 31.0) is True

    @pytest.mark.asyncio
    async def test_middleware_tracks_requests_and_ignores_probes(self):
        tracker = RequestActivityTracker()
        entered = asyncio.Event()
        release = asyncio.Event()

        async def app(scope, receive, send):
            if scope["path"] == "/api/v1/sessions":
                entered.set()
                await release.wait()
            elif scope["path"] == "/fail":
                raise RuntimeError("boom")

        mw = RequestActivityMiddleware(app, tracker)

        # Probe paths do not count as activity.
        for probe in ("/health", "/ready", "/metrics"):
            await mw({"type": "http", "path": probe}, None, None)
        assert tracker.is_idle(30.0) is True

        # Non-probe request marks busy while in flight and sets quiet timer on completion.
        task = asyncio.create_task(mw({"type": "http", "path": "/api/v1/sessions"}, None, None))
        await entered.wait()
        assert tracker.is_idle(0.0) is False
        release.set()
        await task
        assert tracker.is_idle(0.0) is True
        assert tracker.is_idle(30.0) is False

        # Exceptions still decrement in-flight count cleanly.
        with pytest.raises(RuntimeError, match="boom"):
            await mw({"type": "http", "path": "/fail"}, None, None)
        assert tracker.is_idle(0.0) is True


class TestAllocatorDetection:
    def test_non_linux_returns_none(self, monkeypatch):
        monkeypatch.setattr(memory_reclaim.sys, "platform", "darwin")
        assert _GlibcAllocator.load() is None

    def test_interposed_allocator_returns_none(self, monkeypatch):
        monkeypatch.setattr(memory_reclaim.sys, "platform", "linux")

        class _FakeLib:
            gnu_get_libc_version = object()
            malloc = object()
            calloc = object()
            realloc = object()
            free = object()
            mallinfo2 = object()
            malloc_trim = object()

            def dladdr(self, symbol_ptr, info_ptr):
                # Pretend malloc comes from jemalloc while malloc_trim comes from libc.
                info_ptr._obj.dli_fbase = 1 if symbol_ptr == 100 else 2
                return 1

        fake_lib = _FakeLib()
        monkeypatch.setattr(memory_reclaim.ctypes, "CDLL", lambda arg: fake_lib)
        monkeypatch.setattr(
            memory_reclaim.ctypes,
            "cast",
            lambda obj, _typ: 100 if obj is fake_lib.malloc else 200,
        )
        assert _GlibcAllocator.load() is None

    def test_non_pie_plt_stub_verified_by_probe(self, monkeypatch):
        monkeypatch.setattr(memory_reclaim.sys, "platform", "linux")
        monkeypatch.setattr(
            memory_reclaim.os.path,
            "realpath",
            lambda p: "/usr/bin/python3" if p in ("/proc/self/exe", "/usr/bin/python3") else p,
        )

        class _FakeFn:
            argtypes = None
            restype = None

            def __init__(self, fn=None) -> None:
                self._fn = fn

            def __call__(self, *args, **kwargs):
                return self._fn(*args, **kwargs) if self._fn is not None else None

        class _FakeLib:
            def __init__(self, probe_passes: bool) -> None:
                self._probe_passes = probe_passes
                self._allocated = 0
                self.gnu_get_libc_version = _FakeFn()
                self.calloc = _FakeFn()
                self.realloc = _FakeFn()
                self.malloc_trim = _FakeFn()
                self.dladdr = _FakeFn(self._dladdr)
                self.malloc = _FakeFn(self._malloc)
                self.free = _FakeFn(self._free)
                self.mallinfo2 = _FakeFn(self._mallinfo2)

            def _dladdr(self, symbol_ptr, info_ptr):
                if symbol_ptr == 100:
                    info_ptr._obj.dli_fbase = 0x400000
                    info_ptr._obj.dli_fname = b"/usr/bin/python3"
                else:
                    info_ptr._obj.dli_fbase = 0x7F000000
                    info_ptr._obj.dli_fname = b"/lib/x86_64-linux-gnu/libc.so.6"
                return 1

            def _malloc(self, n):
                if self._probe_passes:
                    self._allocated += n
                return 0x1234

            def _free(self, _ptr):
                self._allocated = 0

            def _mallinfo2(self):
                return SimpleNamespace(uordblks=self._allocated, hblkhd=0)

        for probe_passes, expected_loaded in ((True, True), (False, False)):
            fake_lib = _FakeLib(probe_passes)
            monkeypatch.setattr(memory_reclaim.ctypes, "CDLL", lambda arg, fl=fake_lib: fl)
            monkeypatch.setattr(
                memory_reclaim.ctypes,
                "cast",
                lambda obj, _typ, fl=fake_lib: 100 if obj in (fl.malloc, fl.free) else 200,
            )
            loaded = _GlibcAllocator.load()
            assert (loaded is not None) is expected_loaded


class TestMemoryReclaimerBehavior:
    def test_disabled_does_not_start(self, monkeypatch):
        load_mock = Mock()
        monkeypatch.setattr(_GlibcAllocator, "load", load_mock)
        reclaimer = MemoryReclaimer(MemoryReclaimConfig(enabled=False))
        reclaimer.start()
        load_mock.assert_not_called()
        assert reclaimer._thread is None

    def test_skips_when_busy_or_not_idle_long_enough(self, monkeypatch):
        now = [1000.0]
        monkeypatch.setattr(memory_reclaim.time, "monotonic", lambda: now[0])
        monkeypatch.setattr(memory_reclaim, "_resident_bytes", lambda: 600 * 1024 * 1024)

        tracker = RequestActivityTracker()
        alloc = _FakeAllocator()
        cfg = MemoryReclaimConfig(
            enabled=True,
            min_free_bytes=128 * 1024 * 1024,
            min_free_ratio=0.2,
            idle_seconds=30.0,
            cooldown_seconds=60.0,
            trim_pad_bytes=4096,
        )
        reclaimer = MemoryReclaimer(cfg, activity=tracker)
        reclaimer._allocator = alloc

        # Active request blocks trim.
        tracker.request_started()
        reclaimer._check()
        assert alloc.trim_calls == []

        # Just finished: still inside idle_seconds window.
        tracker.request_finished()
        now[0] += 10.0
        reclaimer._check()
        assert alloc.trim_calls == []

        # Quiet window satisfied -> trims with configured pad.
        now[0] += 25.0
        reclaimer._check()
        assert alloc.trim_calls == [4096]

    def test_thresholds_and_rss_lower_bound(self, monkeypatch):
        now = [100.0]
        rss = [500 * 1024 * 1024]
        monkeypatch.setattr(memory_reclaim.time, "monotonic", lambda: now[0])
        monkeypatch.setattr(memory_reclaim, "_resident_bytes", lambda: rss[0])

        alloc = _FakeAllocator(free_bytes=100 * 1024 * 1024, arena_bytes=400 * 1024 * 1024)
        cfg = MemoryReclaimConfig(
            enabled=True,
            min_free_bytes=128 * 1024 * 1024,
            min_free_ratio=0.25,
            idle_seconds=0.0,
            cooldown_seconds=60.0,
        )
        reclaimer = MemoryReclaimer(cfg)
        reclaimer._allocator = alloc

        # Below min_free_bytes.
        reclaimer._check()
        assert alloc.trim_calls == []

        # Above min_free_bytes, below min_free_ratio.
        alloc.free_bytes = 150 * 1024 * 1024
        alloc.arena_bytes = 1000 * 1024 * 1024
        reclaimer._check()
        assert alloc.trim_calls == []

        # Above both virtual thresholds, but current RSS is already below min_free_bytes.
        alloc.arena_bytes = 400 * 1024 * 1024
        rss[0] = 64 * 1024 * 1024
        reclaimer._check()
        assert alloc.trim_calls == []

    def test_post_trim_watermark_prevents_idle_retrim_and_allows_new_burst(self, monkeypatch):
        now = [1000.0]
        rss = [800 * 1024 * 1024]
        monkeypatch.setattr(memory_reclaim.time, "monotonic", lambda: now[0])
        monkeypatch.setattr(memory_reclaim, "_resident_bytes", lambda: rss[0])

        def on_trim(_pad):
            # Mirror real glibc behavior: RSS drops dramatically while fordblks stays high!
            rss[0] = 460 * 1024 * 1024
            return True

        alloc = _FakeAllocator(
            free_bytes=340 * 1024 * 1024,
            arena_bytes=500 * 1024 * 1024,
            on_trim=on_trim,
        )
        cfg = MemoryReclaimConfig(
            enabled=True,
            min_free_bytes=128 * 1024 * 1024,
            min_free_ratio=0.2,
            idle_seconds=0.0,
            cooldown_seconds=60.0,
        )
        reclaimer = MemoryReclaimer(cfg)
        reclaimer._allocator = alloc

        # First burst triggers trim: RSS 800 -> 460 MiB, fordblks remains 340 MiB.
        reclaimer._check()
        assert len(alloc.trim_calls) == 1

        # Even well past cooldown, idle server with unchanged RSS & fordblks must NOT re-trim.
        now[0] += 600.0
        reclaimer._check()
        assert len(alloc.trim_calls) == 1

        # Small RSS jitter below min_free_bytes also does not trigger.
        rss[0] = 520 * 1024 * 1024
        now[0] += 600.0
        reclaimer._check()
        assert len(alloc.trim_calls) == 1

        # A second traffic burst faults pages back in (RSS 460 -> 700 MiB) -> triggers again!
        rss[0] = 700 * 1024 * 1024
        now[0] += 600.0
        reclaimer._check()
        assert len(alloc.trim_calls) == 2

        # Previously-live objects freed without RSS rising
        # (fordblks increases by >= min_free_bytes).
        alloc.free_bytes = 500 * 1024 * 1024
        alloc.arena_bytes = 700 * 1024 * 1024
        now[0] += 600.0
        reclaimer._check()
        assert len(alloc.trim_calls) == 3

    def test_cooldown_applies_on_error_and_noop(self, monkeypatch):
        now = [500.0]
        monkeypatch.setattr(memory_reclaim.time, "monotonic", lambda: now[0])
        monkeypatch.setattr(memory_reclaim, "_resident_bytes", lambda: 600 * 1024 * 1024)

        def fail_trim(_pad):
            raise OSError("trim failed")

        alloc = _FakeAllocator(on_trim=fail_trim)
        cfg = MemoryReclaimConfig(
            enabled=True,
            min_free_bytes=128 * 1024 * 1024,
            min_free_ratio=0.2,
            idle_seconds=0.0,
            cooldown_seconds=120.0,
        )
        reclaimer = MemoryReclaimer(cfg)
        reclaimer._allocator = alloc

        with pytest.raises(OSError, match="trim failed"):
            reclaimer._check()
        assert len(alloc.trim_calls) == 1

        # Inside cooldown -> skipped.
        now[0] += 60.0
        reclaimer._check()
        assert len(alloc.trim_calls) == 1

        # Past cooldown -> retries.
        alloc.on_trim = lambda _pad: False
        now[0] += 65.0
        reclaimer._check()
        assert len(alloc.trim_calls) == 2

    @pytest.mark.asyncio
    async def test_close_drains_inflight_trim_off_event_loop(self, monkeypatch):
        in_trim = threading.Event()
        release_trim = threading.Event()

        def slow_trim(_pad):
            in_trim.set()
            release_trim.wait(timeout=5.0)
            return True

        alloc = _FakeAllocator(on_trim=slow_trim)
        monkeypatch.setattr(_GlibcAllocator, "load", classmethod(lambda cls: alloc))
        monkeypatch.setattr(memory_reclaim, "_resident_bytes", lambda: 600 * 1024 * 1024)

        cfg = MemoryReclaimConfig(
            enabled=True,
            check_interval_seconds=0.01,
            min_free_bytes=128 * 1024 * 1024,
            min_free_ratio=0.2,
            idle_seconds=0.0,
            cooldown_seconds=60.0,
        )
        reclaimer = MemoryReclaimer(cfg)
        reclaimer.start()
        assert in_trim.wait(timeout=3.0)

        close_task = asyncio.create_task(reclaimer.close())
        # Event loop stays responsive while close() waits on thread.join().
        await asyncio.sleep(0.05)
        assert not close_task.done()

        release_trim.set()
        await asyncio.wait_for(close_task, timeout=3.0)
        assert reclaimer._thread is None

    @pytest.mark.asyncio
    async def test_server_runtime_owns_reclaimer_lifecycle(self, monkeypatch):
        from openviking.server import runtime as runtime_module

        events: list[str] = []

        class _FakeReclaimer:
            def __init__(self, config, activity=None) -> None:
                self.config = config
                self.activity = activity

            def start(self) -> None:
                events.append("reclaimer.start")

            async def close(self) -> None:
                events.append("reclaimer.close")

        monkeypatch.setattr(runtime_module, "MemoryReclaimer", _FakeReclaimer)
        monkeypatch.setattr(runtime_module, "set_service", lambda _svc: None)
        monkeypatch.setattr(
            runtime_module, "init_otel_log_handler_from_server_config", lambda _cfg: None
        )
        from openviking.metrics import global_api
        from openviking.observability import reporting, usage_audit
        from openviking.telemetry import tracer_module

        monkeypatch.setattr(global_api, "init_metrics_from_server_config", lambda *a, **k: None)
        monkeypatch.setattr(global_api, "shutdown_metrics_async", AsyncMock())
        monkeypatch.setattr(usage_audit, "init_usage_audit_from_server_config", AsyncMock())
        monkeypatch.setattr(usage_audit, "shutdown_usage_audit", AsyncMock())
        monkeypatch.setattr(reporting, "start_reporting", AsyncMock(return_value=None))
        monkeypatch.setattr(reporting, "stop_reporting", AsyncMock())
        monkeypatch.setattr(tracer_module, "init_tracer_from_server_config", lambda _cfg: None)

        app = FastAPI()
        config = ServerConfig(
            roles=["queue_worker"],
            memory_reclaim=MemoryReclaimConfig(enabled=True),
        )
        app.state.config = config
        app.state.gateway_app = None
        app.state.api_key_manager = None
        app.state.memory_reclaim_activity = RequestActivityTracker()

        async def start_bg(**_kwargs):
            events.append("service.start_background")

        async def stop_bg():
            events.append("service.stop_background")

        service = SimpleNamespace(
            _config=SimpleNamespace(
                reconcile_system_assets_on_startup=False,
                enable_default_resources=False,
            ),
            pack_tasks=SimpleNamespace(upload_store=None),
            configure_runtime=Mock(),
            initialize=AsyncMock(),
            recover=AsyncMock(),
            start_background=AsyncMock(side_effect=start_bg),
            stop_background=AsyncMock(side_effect=stop_bg),
            detach_runtime=Mock(),
            release_runtime=AsyncMock(),
            release_storage=AsyncMock(),
        )

        rt = runtime_module.ServerRuntime(app, service, config, owns_service=False)
        monkeypatch.setattr(rt, "wire", AsyncMock())

        await rt.start("")
        await rt.close()

        assert events == [
            "service.start_background",
            "reclaimer.start",
            "reclaimer.close",
            "service.stop_background",
        ]

    def test_create_app_registers_activity_middleware_only_when_enabled(self, monkeypatch):
        from openviking.server import app as app_module

        monkeypatch.setattr(
            app_module,
            "get_openviking_config",
            lambda: SimpleNamespace(service_name="test", enable_default_resources=False),
        )
        monkeypatch.setattr(app_module, "create_embedded_gateway", lambda *_a, **_k: None)

        app_off = app_module.create_app(
            ServerConfig(roles=["queue_worker"], memory_reclaim=MemoryReclaimConfig(enabled=False)),
            service=SimpleNamespace(_initialized=False),
        )
        assert app_off.state.memory_reclaim_activity is None
        assert not any(
            m.cls is RequestActivityMiddleware for m in app_off.user_middleware
        )

        app_on = app_module.create_app(
            ServerConfig(roles=["queue_worker"], memory_reclaim=MemoryReclaimConfig(enabled=True)),
            service=SimpleNamespace(_initialized=False),
        )
        assert isinstance(app_on.state.memory_reclaim_activity, RequestActivityTracker)
        assert any(
            m.cls is RequestActivityMiddleware for m in app_on.user_middleware
        )


@pytest.mark.skipif(sys.platform != "linux", reason="Linux glibc native regression")
@pytest.mark.asyncio
async def test_linux_glibc_native_multithread_reclaim_and_no_idle_retrim():
    allocator = _GlibcAllocator.load()
    if allocator is None:
        pytest.skip("Linux glibc mallinfo2/malloc_trim not available")

    # Allocate across worker threads (mirroring OpenViking's asyncio executor),
    # pinning small guard buffers so glibc retains arena pages after release.
    guards: list[bytearray] = []
    guard_lock = threading.Lock()

    def burst_worker(idx: int) -> None:
        chunks = [bytearray(32 * 1024) for _ in range(220)]  # ~7 MiB per task
        for c in chunks:
            c[0] = idx % 251
            c[-1] = 0x5A
        guard = bytearray(4096)
        guard[0] = idx % 251
        guard[-1] = (idx * 7) % 251
        with guard_lock:
            guards.append(guard)
        time.sleep(0.02)
        chunks.clear()

    with ThreadPoolExecutor(max_workers=16) as pool:
        for fut in [pool.submit(burst_worker, i) for i in range(32)]:
            fut.result()

    gc.collect()
    rss_before = memory_reclaim._resident_bytes()
    assert rss_before is not None

    trim_count = 0
    orig_trim = allocator.trim

    def counting_trim(pad: int = 0) -> bool:
        nonlocal trim_count
        trim_count += 1
        return orig_trim(pad)

    cfg = MemoryReclaimConfig(
        enabled=True,
        check_interval_seconds=0.05,
        min_free_bytes=64 * 1024 * 1024,
        min_free_ratio=0.1,
        idle_seconds=0.0,
        cooldown_seconds=0.05,
    )
    reclaimer = MemoryReclaimer(cfg)
    reclaimer.start()
    try:
        assert reclaimer._allocator is not None
        reclaimer._allocator.trim = counting_trim

        deadline = time.monotonic() + 5.0
        while trim_count == 0 and time.monotonic() < deadline:
            await asyncio.sleep(0.05)

        assert trim_count == 1
        rss_after = memory_reclaim._resident_bytes()
        assert rss_after is not None
        assert rss_before - rss_after >= 64 * 1024 * 1024

        # Wait several check/cooldown cycles while idle: watermark guard must prevent re-trimming.
        await asyncio.sleep(0.35)
        assert trim_count == 1
    finally:
        await reclaimer.close()

    # Verify every pinned guard allocation retained its exact bytes.
    assert len(guards) == 32
    for guard in guards:
        assert len(guard) == 4096
        assert guard[-1] == (guard[0] * 7) % 251
