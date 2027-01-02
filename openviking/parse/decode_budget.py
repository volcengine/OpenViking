# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

import asyncio
import threading
from collections import deque
from contextlib import suppress
from types import SimpleNamespace

MiB = 1024 * 1024


class ProcessDecodeBudget:
    def __init__(self, capacity: int = 1024 * MiB):
        self.capacity, self._reserved, self._lock = capacity, 0, threading.Lock()
        self._waiting, self._active = deque(), {}

    def _wake_locked(self):
        while self._waiting:
            it, lp = self._waiting[0], self._waiting[0].ready.get_loop()
            stale = it.ready.cancelled() or lp.is_closed()
            limit = min(it.cap, min((x.cap for x in self._active.values()), default=it.cap))
            if not stale and self._reserved + it.size > limit:
                break
            self._waiting.popleft()
            with suppress(RuntimeError):
                if not stale:
                    lp.call_soon_threadsafe(lambda f=it.ready: f.done() or f.set_result(None))
                    self._reserved += it.size
                    it.reserved, self._active[id(it)] = True, it

    def _release_locked(self, it):
        self._reserved -= it.size if it.reserved else 0
        it.reserved, _ = False, self._active.pop(id(it), None)
        self._waiting.remove(it) if it in self._waiting else None
        self._wake_locked()

    async def run(self, size: int, fn, /, *args, **kw):
        raw, on_ab = kw.pop("max_budget_bytes", None), kw.pop("on_abandon", None)
        on_hd = kw.pop("on_handed", None)
        cap = self.capacity if raw is None else int(raw)
        if isinstance(raw, bool) or cap <= 0:
            raise ValueError("max_budget_bytes must be positive")
        fut, sz = asyncio.get_running_loop().create_future(), min(max(1, int(size)), cap)
        it = SimpleNamespace(size=sz, cap=cap, ready=fut, reserved=False, handed=False, dead=False)

        def worker():
            with self._lock:
                if it.dead:
                    return None
                it.handed = True
            res = None
            try:
                return (res := fn(*args, **kw))
            finally:
                with self._lock:
                    it.handed, dead = False, it.dead
                    self._release_locked(it) if dead else None
                on_ab(res) if (dead and on_ab) else None

        with self._lock:
            self._waiting.append(it) or self._wake_locked()
        try:
            await fut
            return await asyncio.to_thread(worker)
        finally:
            with self._lock:
                it.dead = True
                on_hd() if (it.handed and on_hd) else None
                self._release_locked(it) if not it.handed else None


decode_budget = ProcessDecodeBudget()
