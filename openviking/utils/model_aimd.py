# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Congestion control for offline logical model calls."""

import asyncio
import time
from contextvars import ContextVar
from typing import Awaitable, Callable, TypeVar

from openviking.models.model_error import ModelError, ModelErrorKind, model_error_kind
from openviking.utils.exceptions import AllCredentialsFailedError

# Inherited by credential and hybrid component calls, including asyncio.to_thread.
skip_rate_limit_backoff: ContextVar[bool] = ContextVar("skip_rate_limit_backoff", default=False)
raise_semantic_model_errors: ContextVar[bool] = ContextVar(
    "raise_semantic_model_errors", default=False
)
T = TypeVar("T")


def all_routes_rate_limited(exc: BaseException) -> bool:
    if isinstance(exc, AllCredentialsFailedError):
        return bool(exc.errors) and all(
            all_routes_rate_limited(error) for _, _, error, _ in exc.errors
        )
    return model_error_kind(exc) is ModelErrorKind.RATE_LIMIT_ERROR


class ModelRateLimited(ModelError):
    def __init__(self, cause: Exception):
        super().__init__(ModelErrorKind.RATE_LIMIT_ERROR, str(cause))


class ModelAimd:
    """Owned by one QueueFS worker loop. Each permit carries an epoch."""

    def __init__(self, ceiling: int):
        self.ceiling = self.limit = max(1, ceiling)
        self.cooldown_until = 0.0
        self._epoch = 0
        self._active = 0
        self._successes = 0
        self._changed = asyncio.Event()
        self._loop = None

    @property
    def cooling_down(self) -> bool:
        return time.monotonic() < self.cooldown_until

    def attempt(self, requeues: int) -> "ModelAttempt":
        return ModelAttempt(self, requeues)

    def _notify(self) -> None:
        self._changed.set()
        self._changed = asyncio.Event()

    async def _acquire(self, attempt: "ModelAttempt") -> int:
        loop = asyncio.get_running_loop()
        if self._loop is not loop:
            self._loop = loop
            self._changed = asyncio.Event()
        while True:
            if attempt.error is not None:
                raise ModelRateLimited(attempt.error) from attempt.error
            delay = self.cooldown_until - time.monotonic()
            if delay <= 0 and self._active < self.limit:
                self._active += 1
                return self._epoch
            if delay <= 0:
                await self._changed.wait()
            else:
                try:
                    await asyncio.wait_for(self._changed.wait(), timeout=delay)
                except asyncio.TimeoutError:
                    pass

    def _limited(self, epoch: int, requeues: int) -> None:
        if epoch != self._epoch:
            return
        from openviking.utils.model_retry import rate_limit_retry_delay

        self.limit = max(1, self.limit // 2)
        self._epoch += 1
        self._successes = 0
        self.cooldown_until = time.monotonic() + rate_limit_retry_delay(requeues + 1)

    def _succeeded(self, epoch: int) -> None:
        if epoch == self._epoch and self.limit < self.ceiling:
            self._successes += 1
            if self._successes >= self.limit:
                self.limit += 1
                self._successes = 0


class ModelAttempt:
    """Stop admitting new calls from a delivery when any of its calls hits 429."""

    def __init__(self, controller: ModelAimd, requeues: int):
        self._controller = controller
        self._requeues = requeues
        self.error: Exception | None = None

    async def call(self, invoke: Callable[..., Awaitable[T]], *args, **kwargs) -> T:
        window = self._controller
        epoch = await window._acquire(self)
        token = skip_rate_limit_backoff.set(True)
        try:
            result = await invoke(*args, **kwargs)
        except Exception as exc:
            if all_routes_rate_limited(exc):
                if self.error is None:
                    self.error = exc
                window._limited(epoch, self._requeues)
                raise ModelRateLimited(exc) from exc
            raise
        else:
            window._succeeded(epoch)
            return result
        finally:
            skip_rate_limit_backoff.reset(token)
            window._active -= 1
            window._notify()
