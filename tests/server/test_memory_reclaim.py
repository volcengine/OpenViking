# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Reclamation must be bounded, platform-safe, and owned by the server lifespan."""

import asyncio
import ctypes
import json
import subprocess
import sys
import threading
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest
from pydantic import ValidationError

from openviking.server import memory_reclaim as module
from openviking.server.config import MemoryReclaimConfig, ServerConfig, load_server_config


def test_config_round_trip_and_defaults(tmp_path):
    assert not ServerConfig().memory_reclaim.enabled
    path = tmp_path / "ov.conf"
    values = {
        "enabled": True,
        "check_interval_seconds": 10,
        "min_free_bytes": 1024,
        "min_free_ratio": 0.5,
        "cooldown_seconds": 30,
    }
    path.write_text(json.dumps({"server": {"memory_reclaim": values}}))
    assert load_server_config(str(path)).memory_reclaim.model_dump() == values


@pytest.mark.parametrize(
    "values",
    [
        {"check_interval_seconds": 0},
        {"check_interval_seconds": float("inf")},
        {"check_interval_seconds": float("nan")},
        {"min_free_bytes": -1},
        {"min_free_ratio": 0},
        {"min_free_ratio": 1.1},
        {"min_free_ratio": float("nan")},
        {"cooldown_seconds": 0},
        {"cooldown_seconds": float("inf")},
    ],
)
def test_config_rejects_unbounded_or_invalid_settings(values):
    with pytest.raises(ValidationError):
        MemoryReclaimConfig(**values)


def test_disabled_and_unsupported_do_not_start_threads(monkeypatch):
    loader = Mock(return_value=None)
    monkeypatch.setattr(module._GlibcAllocator, "load", loader)
    disabled = module.MemoryReclaimer(MemoryReclaimConfig())
    disabled.start()
    loader.assert_not_called()
    unsupported = module.MemoryReclaimer(MemoryReclaimConfig(enabled=True))
    unsupported.start()
    loader.assert_called_once()
    assert disabled._thread is unsupported._thread is None


@pytest.mark.parametrize(
    "platform,missing,interposed",
    [
        ("darwin", None, False),
        ("win32", None, False),
        ("linux", "gnu_get_libc_version", False),
        ("linux", "mallinfo2", False),
        ("linux", "malloc_trim", False),
        ("linux", None, True),
        ("linux", None, False),
    ],
)
def test_native_detection(monkeypatch, platform, missing, interposed):
    # Exercise symbol lookup, address ownership and ABI setup without invoking
    # native symbols on an unsupported host.
    symbols = (
        "gnu_get_libc_version",
        "malloc",
        "calloc",
        "realloc",
        "free",
        "mallinfo2",
        "malloc_trim",
    )
    libc = SimpleNamespace(**{name: Mock() for name in symbols if name != missing})
    addresses = {
        id(getattr(libc, name)): index for index, name in enumerate(symbols) if name != missing
    }
    real_cast = ctypes.cast
    loader = Mock(return_value=libc)

    def dladdr(address, pointer):
        # The pointer itself is real ctypes storage.
        info = real_cast(pointer, ctypes.POINTER(module._DlInfo))
        info.contents.dli_fbase = 2 if interposed and address == 1 else 1
        return 1

    monkeypatch.setattr(module.sys, "platform", platform)
    monkeypatch.setattr(module.ctypes, "CDLL", loader)
    monkeypatch.setattr(
        module.ctypes,
        "cast",
        lambda value, kind: (
            addresses[id(value)] if id(value) in addresses else real_cast(value, kind)
        ),
    )
    libc.dladdr = Mock(side_effect=dladdr)
    result = module._GlibcAllocator.load()
    supported = platform == "linux" and missing is None and not interposed
    assert (result is not None) == supported
    if platform != "linux":
        loader.assert_not_called()
    if supported:
        assert libc.mallinfo2.restype is module._Mallinfo2
        assert libc.malloc_trim.argtypes == [ctypes.c_size_t]
        assert libc.malloc_trim.restype is ctypes.c_int


@pytest.mark.parametrize("free,total", [(99, 100), (100, 1000), (100, 0)])
def test_both_thresholds_are_required(monkeypatch, free, total):
    reclaimer = module.MemoryReclaimer(
        MemoryReclaimConfig(enabled=True, min_free_bytes=100, min_free_ratio=0.5)
    )
    allocator = Mock()
    allocator.heap_info.return_value = (free, total)
    reclaimer._allocator = allocator
    reclaimer._check()
    allocator.trim.assert_not_called()


@pytest.mark.parametrize("result", [True, False, RuntimeError("trim failed")])
def test_attempts_cool_down_even_without_releasing_pages(monkeypatch, result):
    clock = [1000.0]
    monkeypatch.setattr(module.time, "monotonic", lambda: clock[0])
    rss = Mock(side_effect=[900, 500, 500, 500])
    monkeypatch.setattr(module, "_resident_bytes", rss)
    reclaimer = module.MemoryReclaimer(
        MemoryReclaimConfig(min_free_bytes=100, min_free_ratio=0.5, cooldown_seconds=30)
    )
    allocator = Mock()
    allocator.heap_info.return_value = (100, 200)

    def trim():
        clock[0] += 2
        if isinstance(result, Exception):
            raise result
        return result

    allocator.trim.side_effect = trim
    reclaimer._allocator = allocator
    if isinstance(result, Exception):
        with pytest.raises(RuntimeError, match="trim failed"):
            reclaimer._check()
    else:
        reclaimer._check()
    clock[0] = 1031
    reclaimer._check()
    assert allocator.trim.call_count == 1
    assert allocator.heap_info.call_count == 1
    clock[0] = 1032
    allocator.trim.side_effect = None
    reclaimer._check()
    assert allocator.trim.call_count == 2


async def test_worker_is_serial_and_close_drains_without_blocking_loop(monkeypatch):
    started, release = threading.Event(), threading.Event()
    calls = []

    def trim():
        calls.append(threading.get_ident())
        started.set()
        assert release.wait(5)
        return True

    allocator = Mock()
    allocator.heap_info.return_value = (100, 200)
    allocator.trim.side_effect = trim
    monkeypatch.setattr(module._GlibcAllocator, "load", lambda: allocator)
    reclaimer = module.MemoryReclaimer(
        MemoryReclaimConfig(
            enabled=True, min_free_bytes=100, check_interval_seconds=0.01, cooldown_seconds=0.01
        )
    )
    reclaimer.start()
    worker = reclaimer._thread
    reclaimer.start()
    assert reclaimer._thread is worker
    close_task = None
    try:
        assert await asyncio.to_thread(started.wait, 5)
        close_task = asyncio.create_task(reclaimer.close())
        await asyncio.sleep(0.03)
        assert not close_task.done()
        assert calls == [worker.ident]
        assert calls[0] != threading.get_ident()
    finally:
        release.set()
        await asyncio.wait_for(close_task or reclaimer.close(), timeout=5)
    assert not worker.is_alive()
    await reclaimer.close()


async def test_close_interrupts_long_initial_wait(monkeypatch):
    allocator = Mock()
    monkeypatch.setattr(module._GlibcAllocator, "load", lambda: allocator)
    reclaimer = module.MemoryReclaimer(
        MemoryReclaimConfig(enabled=True, check_interval_seconds=3600)
    )
    reclaimer.start()
    worker = reclaimer._thread
    await asyncio.wait_for(reclaimer.close(), timeout=1)
    assert not worker.is_alive()
    allocator.heap_info.assert_not_called()


async def test_worker_recovers_from_check_errors(monkeypatch):
    completed = threading.Event()
    allocator = Mock()
    allocator.heap_info.side_effect = [RuntimeError("transient"), (100, 200)]
    allocator.trim.side_effect = lambda: completed.set()
    monkeypatch.setattr(module._GlibcAllocator, "load", lambda: allocator)
    reclaimer = module.MemoryReclaimer(
        MemoryReclaimConfig(enabled=True, min_free_bytes=100, check_interval_seconds=0.01)
    )
    reclaimer.start()
    try:
        assert await asyncio.to_thread(completed.wait, 5)
    finally:
        await reclaimer.close()
    assert allocator.heap_info.call_count == 2
    allocator.trim.assert_called_once()


async def test_runtime_owns_reclaimer_even_if_background_shutdown_fails(monkeypatch):
    from fastapi import FastAPI

    from openviking.server import runtime

    order = []
    reclaimer = SimpleNamespace(close=AsyncMock(side_effect=lambda: order.append("reclaimer")))
    monkeypatch.setattr(runtime, "MemoryReclaimer", lambda config: reclaimer)
    service = SimpleNamespace(stop_background=AsyncMock(side_effect=RuntimeError("writers")))
    owner = runtime.ServerRuntime(FastAPI(), service, ServerConfig(), owns_service=False)
    with pytest.raises(RuntimeError, match="writers"):
        await owner.close()
    assert order == ["reclaimer"]
    service.stop_background.assert_awaited_once()


# Also runnable in an isolated Linux subprocess for a real allocator regression.
# Small malloc blocks with live guard blocks prevent brk contraction on free().
NATIVE_PROBE = """
import asyncio
import ctypes
import json
import time
from types import SimpleNamespace
from openviking.server.memory_reclaim import MemoryReclaimer, _GlibcAllocator, _resident_bytes

allocator = _GlibcAllocator.load()
if allocator is None:
    print(json.dumps({"skipped": "requires glibc mallinfo2 with no interposed allocator"}))
    raise SystemExit(0)
libc = ctypes.CDLL(None)
libc.malloc.argtypes = [ctypes.c_size_t]
libc.malloc.restype = ctypes.c_void_p
libc.free.argtypes = [ctypes.c_void_p]
libc.free.restype = None
blocks = []
for _ in range(32768):
    address = libc.malloc(8192)
    assert address
    ctypes.memset(address, 0x5A, 8192)
    blocks.append(address)
guards = []
for index, address in enumerate(blocks):
    if index % 16 == 15:
        guards.append(address)
    else:
        libc.free(address)

before = _resident_bytes()
free_bytes, arena_bytes = allocator.heap_info()
config = SimpleNamespace(
    enabled=True, check_interval_seconds=0.05, min_free_bytes=128 * 1024**2,
    min_free_ratio=0.2, cooldown_seconds=300,
)
worker = MemoryReclaimer(config)
async def run():
    worker.start()
    try:
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline:
            if before - _resident_bytes() >= 128 * 1024**2:
                break
            await asyncio.sleep(0.02)
    finally:
        await worker.close()
asyncio.run(run())
after = _resident_bytes()
for address in guards:
    assert ctypes.string_at(address, 8192) == b"Z" * 8192
    libc.free(address)
print(json.dumps({
    "rss_before_bytes": before, "rss_after_bytes": after,
    "rss_drop_bytes": before - after, "allocator_free_bytes": free_bytes,
    "arena_bytes": arena_bytes, "live_guards_verified": len(guards),
}))
assert before - after >= 128 * 1024**2
"""


@pytest.mark.skipif(sys.platform != "linux", reason="requires a Linux allocator subprocess")
def test_native_reclamation_preserves_live_allocations():
    result = subprocess.run(
        [sys.executable, "-c", NATIVE_PROBE],
        capture_output=True,
        text=True,
        timeout=30,
    )
    assert result.returncode == 0, result.stdout + result.stderr
    evidence = json.loads(result.stdout.strip().splitlines()[-1])
    if "skipped" in evidence:
        pytest.skip(evidence["skipped"])
    assert evidence["rss_drop_bytes"] >= 128 * 1024**2
    assert evidence["live_guards_verified"] == 2048
