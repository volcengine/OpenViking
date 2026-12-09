# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Congestion control for offline logical model calls."""

import asyncio
import json
import re
import threading
import time
from collections import deque
from contextlib import contextmanager
from contextvars import ContextVar, copy_context
from dataclasses import dataclass, field
from functools import partial
from typing import Awaitable, Callable, TypeVar

from openviking.models.model_error import ModelError, ModelErrorKind, model_error_kind
from openviking.utils.exceptions import AllCredentialsFailedError
from openviking_cli.utils import get_logger

logger = get_logger(__name__)

MODEL_RATE_LIMIT_COOLDOWN_SECONDS = 1.0

# Inherited by credential and hybrid component calls, including asyncio.to_thread.
skip_rate_limit_backoff: ContextVar[bool] = ContextVar("skip_rate_limit_backoff", default=False)
raise_semantic_model_errors: ContextVar[bool] = ContextVar(
    "raise_semantic_model_errors", default=False
)
offline_vlm_calls: ContextVar[bool] = ContextVar("offline_vlm_calls", default=False)
model_request_audit: ContextVar[dict | None] = ContextVar("model_request_audit", default=None)
T = TypeVar("T")


def record_model_request(
    *,
    model_name,
    provider,
    duration_seconds,
    input_tokens=None,
    output_tokens=None,
    cached_input_tokens=0,
    reasoning_output_tokens=0,
    max_tokens=None,
    error=None,
    error_code="OK",
):
    context = model_request_audit.get()
    if context is None:
        return
    try:
        context["sequence"] += 1
        ended = time.time()
        duration = max(0.0, float(duration_seconds))
        rate_type, provider_code = (
            rate_limit_details(error) if error is not None else ("none", "none")
        )
        row = {
            "resource": context["resource"],
            "job": context["job"],
            "attempt": context["attempt"],
            "physical_sequence": context["sequence"],
            "window": context["window"],
            "epoch": context["epoch"],
            "model_name": model_name,
            "provider": provider,
            "started_at_unix": ended - duration,
            "ended_at_unix": ended,
            "start_time_estimated": True,
            "duration_seconds": duration,
            "input_tokens": input_tokens,
            "output_tokens": output_tokens,
            "total_tokens": None
            if input_tokens is None or output_tokens is None
            else input_tokens + output_tokens,
            "cached_input_tokens": cached_input_tokens,
            "reasoning_output_tokens": reasoning_output_tokens,
            "max_tokens": context.get("max_tokens")
            if context.get("max_tokens") is not None
            else max_tokens,
            "error_code": error_code,
            "rate_type": rate_type,
            "provider_code": provider_code,
        }
        logger.info("model_request %s", json.dumps(row, ensure_ascii=False))
    except Exception:
        logger.info("model_request audit_unavailable=true")


@contextmanager
def offline_model_scope():
    token = offline_vlm_calls.set(True)
    errors = raise_semantic_model_errors.set(True)
    try:
        yield
    finally:
        raise_semantic_model_errors.reset(errors)
        offline_vlm_calls.reset(token)


def all_routes_rate_limited(exc: BaseException) -> bool:
    if isinstance(exc, AllCredentialsFailedError):
        return bool(exc.errors) and all(
            all_routes_rate_limited(error) for _, _, error, _ in exc.errors
        )
    return model_error_kind(exc) is ModelErrorKind.RATE_LIMIT_ERROR


def rate_limit_details(exc: BaseException | None) -> tuple[str, str]:
    """Observability must not prevent congestion feedback when metadata is opaque."""
    try:
        return _rate_limit_details(exc)
    except Exception:
        return "unknown", "unknown"


def _rate_limit_details(exc: BaseException | None) -> tuple[str, str]:
    """Extract bounded provider evidence, never infer RPM/TPM from HTTP 429 alone."""
    if exc is None:
        return "unknown", "unknown"
    if isinstance(exc, AllCredentialsFailedError):
        details = [rate_limit_details(error) for _, _, error, _ in exc.errors]
        kinds = {kind for kind, _ in details}
        codes = sorted({code for _, code in details})
        return (next(iter(kinds)) if len(kinds) == 1 else "mixed", ";".join(codes))
    codes, messages, seen = [], [], set()
    current = exc
    while current is not None and id(current) not in seen:
        seen.add(id(current))
        messages.append(str(current))
        values = [getattr(current, name, None) for name in ("code", "error_code")]
        body = getattr(current, "body", None)
        if isinstance(body, dict):
            values.extend(
                (
                    body.get("code"),
                    (body.get("error") or {}).get("code")
                    if isinstance(body.get("error"), dict)
                    else None,
                )
            )
        for value in values:
            if value is not None and re.fullmatch(r"[A-Za-z0-9_.-]{1,128}", str(value)):
                codes.append(str(value))
        current = current.__cause__ or current.__context__
    for message in messages:
        codes.extend(re.findall(r"\bRateLimit[A-Za-z0-9_.-]{0,118}\b", message))

    def code_kind(code):
        normalized = re.sub(r"[^A-Z0-9]", "", code.upper())
        found = set()
        for marker, scope in (
            ("TPM", "tpm"),
            ("TOKENSPERMINUTE", "tpm"),
            ("RPM", "rpm"),
            ("REQUESTSPERMINUTE", "rpm"),
            ("QPS", "qps"),
            ("CONCURRENCY", "concurrency"),
        ):
            if re.search(
                marker
                + r"(?:LIMIT|RATE(?:LIMIT)?|QUOTA|BUDGET)?(?:EXCEEDED|EXHAUSTED|REACHED|ERROR)?$",
                normalized,
            ):
                found.add(scope)
        return next(iter(found)) if len(found) == 1 else "mixed" if found else "unknown"

    specific = [
        (code_kind(code), code) for code in dict.fromkeys(codes) if code_kind(code) != "unknown"
    ]
    if specific:
        kinds = {item[0] for item in specific}
        return (
            next(iter(kinds)) if len(kinds) == 1 else "mixed",
            ";".join(code for _, code in specific),
        )
    kinds = set()
    for message in messages:
        if re.search(
            r"\b(?:RPM\s*(?:and|/|&)\s*TPM|TPM\s*(?:and|/|&)\s*RPM)\s+limits?\s+exceed",
            message,
            re.I,
        ):
            kinds.update(("rpm", "tpm"))
        for word, abbreviation, scope in (("token", "TPM", "tpm"), ("request", "RPM", "rpm")):
            subject = (
                rf"(?:\b{word}s?\s+per\s+minute\b(?:\s*\({abbreviation}\))?|\b{abbreviation}\b)"
            )
            pattern = (
                subject
                + r"[\s():]+(?:(?:limits?|quota|budget)\b[^;\n.!]{0,100})?(?:has\s+been\s+|is\s+|was\s+)?(?:exceed\w*|exhausted|reached|limited|hit)\b"
            )
            if re.search(pattern, message, re.I):
                kinds.add(scope)
    return (
        next(iter(kinds)) if len(kinds) == 1 else "mixed" if kinds else "unknown",
        codes[0] if codes else "unknown",
    )


class ModelRateLimited(ModelError):
    def __init__(self, cause: Exception):
        super().__init__(ModelErrorKind.RATE_LIMIT_ERROR, str(cause))


class ModelRecoveryExhausted(ModelRateLimited):
    """The same job failed three actual attempts started at window one."""

    def __init__(self, cause: Exception):
        super().__init__(cause)
        self.message = f"Model rate limit recovery exhausted at concurrency 1: {cause}"
        self.args = (self.message,)


class ModelCallDeferred(Exception):
    """A reserved permit became stale before its model call started."""


class ModelAimd:
    """Owned by one QueueFS worker loop. Each permit carries an epoch."""

    def __init__(
        self,
        ceiling: int,
        *,
        role: str = "unknown",
        model_name: str = "unknown",
        provider: str = "unknown",
    ):
        self.ceiling = self.limit = max(1, ceiling)
        self.role = role
        self.model_name = model_name
        self.provider = provider
        self._last_rate_type = "none"
        self._last_provider_code = "none"
        self.cooldown_until = 0.0
        self._epoch = 0
        self._active = 0
        self._successes = 0
        self._changed = asyncio.Event()
        self._loop = None
        logger.info(
            "model_aimd event=initialize role=%s epoch=0 old_limit=0 new_limit=%d "
            "reason=configured_ceiling model_name=%s provider=%s",
            self.role,
            self.limit,
            json.dumps(self.model_name),
            json.dumps(self.provider),
        )

    @property
    def cooling_down(self) -> bool:
        return time.monotonic() < self.cooldown_until

    def attempt(self, requeues: int) -> "ModelAttempt":
        return ModelAttempt(self, requeues)

    def try_attempt(self, requeues: int) -> "ModelAttempt | None":
        if self.cooling_down or self._active >= self.limit:
            return None
        attempt = self.attempt(requeues)
        self._active += 1
        attempt._reserved_epoch = self._epoch
        return attempt

    def configure(self, ceiling: int) -> None:
        old_limit = self.limit
        self.ceiling = max(1, ceiling)
        self.limit = min(self.limit, self.ceiling)
        if self.limit != old_limit:
            logger.info(
                "model_aimd event=decrease role=%s epoch=%d old_limit=%d new_limit=%d "
                "reason=configuration_limit rate_type=none provider_code=none ceiling=%d "
                "model_name=%s provider=%s",
                self.role,
                self._epoch,
                old_limit,
                self.limit,
                self.ceiling,
                json.dumps(self.model_name),
                json.dumps(self.provider),
            )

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

    def _limited(
        self,
        epoch: int,
        requeues: int,
        *,
        cause: BaseException | None = None,
        floor_failures: int = 0,
    ) -> None:
        rate_type, provider_code = rate_limit_details(cause)
        # Window values can recur after growth; generations identify stale feedback.
        if epoch != self._epoch:
            logger.info(
                "model_aimd event=ignored_limit role=%s epoch=%d request_epoch=%d "
                "old_limit=%d new_limit=%d reason=stale_epoch rate_type=%s provider_code=%s "
                "model_name=%s provider=%s",
                self.role,
                self._epoch,
                epoch,
                self.limit,
                self.limit,
                rate_type,
                provider_code,
                json.dumps(self.model_name),
                json.dumps(self.provider),
            )
            return
        old_limit = self.limit
        self.limit = max(1, old_limit // 2)
        self._epoch += 1
        self._successes = 0
        self._last_rate_type = rate_type
        self._last_provider_code = provider_code
        cooldown = MODEL_RATE_LIMIT_COOLDOWN_SECONDS
        if floor_failures:
            from openviking.utils.model_retry import rate_limit_retry_delay

            cooldown = rate_limit_retry_delay(floor_failures)
        self.cooldown_until = time.monotonic() + cooldown
        logger.info(
            "model_aimd event=decrease role=%s epoch=%d old_limit=%d new_limit=%d "
            "cooldown_seconds=%.3f requeue_count=%d reason=rate_limit rate_type=%s "
            "provider_code=%s request_epoch=%d model_name=%s provider=%s",
            self.role,
            self._epoch,
            old_limit,
            self.limit,
            cooldown,
            requeues,
            rate_type,
            provider_code,
            epoch,
            json.dumps(self.model_name),
            json.dumps(self.provider),
        )

    def _succeeded(self, epoch: int) -> None:
        # Growth keeps this epoch so outstanding rate-limit feedback stays valid.
        if epoch == self._epoch and self.limit < self.ceiling:
            self._successes += 1
            if self._successes >= self.limit:
                old_limit = self.limit
                success_credit = self._successes
                self.limit += 1
                self._successes = 0
                logger.info(
                    "model_aimd event=increase role=%s epoch=%d old_limit=%d new_limit=%d "
                    "success_credit=%d reason=success_credit last_rate_type=%s "
                    "last_provider_code=%s model_name=%s provider=%s",
                    self.role,
                    self._epoch,
                    old_limit,
                    self.limit,
                    success_credit,
                    self._last_rate_type,
                    self._last_provider_code,
                    json.dumps(self.model_name),
                    json.dumps(self.provider),
                )


class ModelAttempt:
    """Stop admitting new calls from a delivery when any of its calls hits 429."""

    def __init__(self, controller: ModelAimd, requeues: int):
        self._controller = controller
        self._requeues = requeues
        self.floor_failures = 0
        self.error: Exception | None = None
        self._reserved_epoch: int | None = None

    def release(self) -> None:
        if self._reserved_epoch is not None:
            self._reserved_epoch = None
            self._controller._active -= 1
            self._controller._notify()

    async def call(self, invoke: Callable[..., Awaitable[T]], *args, **kwargs) -> T:
        window = self._controller
        if self._reserved_epoch is None:
            epoch = await window._acquire(self)
        else:
            epoch = self._reserved_epoch
            if window.cooling_down or epoch != window._epoch or window._active > window.limit:
                self.release()
                raise ModelCallDeferred()
            self._reserved_epoch = None
        start_window = window.limit
        token = skip_rate_limit_backoff.set(True)
        try:
            result = await invoke(*args, **kwargs)
        except Exception as exc:
            if all_routes_rate_limited(exc):
                if self.error is None:
                    self.error = exc
                if start_window == 1:
                    self.floor_failures += 1
                window._limited(
                    epoch,
                    self._requeues,
                    cause=exc,
                    floor_failures=self.floor_failures if start_window == 1 else 0,
                )
                raise ModelRateLimited(exc) from exc
            raise
        else:
            window._succeeded(epoch)
            return result
        finally:
            skip_rate_limit_backoff.reset(token)
            window._active -= 1
            window._notify()


@dataclass(eq=False)
class _VLMJob:
    loop: asyncio.AbstractEventLoop
    future: asyncio.Future
    invoke: Callable | None
    context: object = field(default_factory=copy_context)
    state: str = "waiting"
    task: asyncio.Task | None = None
    timer: asyncio.TimerHandle | None = None
    wake_scheduled: bool = False
    requeues: int = 0
    floor_failures: int = 0
    start_epoch: int = 0
    start_window: int = 0
    job_id: int = 0
    requested_max_tokens: int | None = None


class _AdmissionChanged(Exception):
    """A foreign loop delayed starting a reserved call past a window change."""


class OfflineVLMQueue:
    """One bounded model queue; each HTTP call stays on its submitting loop.

    The lock protects only dispatch state. No model call or await runs under it.
    Capacity includes retries and in-flight jobs, but not blocked producers.
    """

    def __init__(
        self,
        ceiling: int,
        *,
        resource_id: str = "vlm",
        model_name: str = "unknown",
        provider: str = "unknown",
    ):
        self.window = ModelAimd(ceiling, role=resource_id, model_name=model_name, provider=provider)
        self._lock = threading.RLock()
        self._waiting = deque()
        self._ready = deque()
        self._jobs: set[_VLMJob] = set()
        self._admitted = 0
        self._closed = False
        self._sequence = 0
        self._completed = 0

    @property
    def active(self) -> int:
        with self._lock:
            return self.window._active

    async def call(self, invoke, *args, **kwargs):
        loop = asyncio.get_running_loop()
        job = _VLMJob(loop, loop.create_future(), partial(invoke, *args, **kwargs))
        job.requested_max_tokens = kwargs.get("max_tokens")
        with self._lock:
            if self._closed:
                raise asyncio.CancelledError("Offline model queue is closed")
            self._sequence += 1
            job.job_id = self._sequence
            self._jobs.add(job)
            self._waiting.append(job)
            self._pump_locked()
        try:
            return await job.future
        except asyncio.CancelledError:
            self._cancel(job)
            # Keep the caller's borrowed model resource alive until HTTP cleanup ends.
            task = job.task
            if task is not None:
                from openviking.service.task_tracker_concurrency import run_to_completion

                await run_to_completion(lambda: asyncio.gather(task, return_exceptions=True))
            raise

    def configure(self, ceiling: int) -> None:
        with self._lock:
            self.window.configure(ceiling)
            self._pump_locked()

    def _post(self, job, callback, *args) -> bool:
        try:
            job.loop.call_soon_threadsafe(callback, *args)
            return True
        except RuntimeError:
            return False

    def _pump_locked(self):
        if self._closed:
            return
        while self._waiting and self._admitted < 2 * self.window.ceiling:
            job = self._waiting.popleft()
            job.state = "ready"
            self._admitted += 1
            self._ready.append(job)
        delay = self.window.cooldown_until - time.monotonic()
        if delay > 0:
            for job in tuple(self._ready):
                if not job.wake_scheduled:
                    job.wake_scheduled = True
                    if not self._post(job, self._arm_wake, job):
                        self._settle_locked(job, cancelled=True)
            return
        while self._ready and self.window._active < self.window.limit:
            job = self._ready.popleft()
            if job.future.cancelled() or job.loop.is_closed():
                self._settle_locked(job, cancelled=True)
                continue
            job.state = "running"
            job.start_epoch = self.window._epoch
            job.start_window = self.window.limit
            self.window._active += 1
            if not self._post(job, self._start, job):
                self.window._active -= 1
                self._settle_locked(job, cancelled=True)

    def _arm_wake(self, job):
        with self._lock:
            if job.state != "ready" or self._closed:
                job.wake_scheduled = False
                return
            delay = max(0, self.window.cooldown_until - time.monotonic())
            job.timer = job.loop.call_later(delay, self._wake, job)

    def _wake(self, job):
        with self._lock:
            job.timer = None
            job.wake_scheduled = False
            self._pump_locked()

    def _start(self, job):
        with self._lock:
            if job.future.cancelled() or self._closed:
                self.window._active -= 1
                self._settle_locked(job, cancelled=True)
                self._pump_locked()
                return
            # A callback on another loop may arrive after the window has changed.
            if (
                self.window.cooling_down
                or job.start_epoch != self.window._epoch
                or self.window._active > self.window.limit
            ):
                self.window._active -= 1
                job.state = "ready"
                self._ready.appendleft(job)
                self._pump_locked()
                return
            if job.timer is not None:
                job.timer.cancel()
                job.timer = None
            job.wake_scheduled = False
            job.task = job.context.run(job.loop.create_task, self._run(job))
            job.context.run(job.task.add_done_callback, partial(self._attempt_done, job))

    async def _run(self, job):
        token = skip_rate_limit_backoff.set(True)
        audit_token = None
        try:
            with self._lock:
                if self._closed or job.future.cancelled():
                    raise asyncio.CancelledError()
                if (
                    self.window.cooling_down
                    or job.start_epoch != self.window._epoch
                    or self.window._active > self.window.limit
                ):
                    raise _AdmissionChanged()
                job.start_window = self.window.limit
            audit_token = model_request_audit.set(
                {
                    "resource": self.window.role,
                    "job": job.job_id,
                    "attempt": job.requeues + 1,
                    "window": job.start_window,
                    "epoch": job.start_epoch,
                    "sequence": 0,
                    "max_tokens": job.requested_max_tokens,
                }
            )
            return await job.invoke()
        finally:
            if audit_token is not None:
                model_request_audit.reset(audit_token)
            skip_rate_limit_backoff.reset(token)

    def _attempt_done(self, job, task):
        result, error = None, None
        try:
            result = task.result()
        except BaseException as exc:
            error = exc
        with self._lock:
            job.task = None
            self.window._active -= 1
            if self._closed or job.future.cancelled() or isinstance(error, asyncio.CancelledError):
                self._settle_locked(job, cancelled=True)
            elif isinstance(error, _AdmissionChanged):
                job.state = "ready"
                self._ready.appendleft(job)
            elif isinstance(error, Exception) and all_routes_rate_limited(error):
                if job.start_window == 1:
                    job.floor_failures += 1
                self.window._limited(
                    job.start_epoch,
                    job.requeues,
                    cause=error,
                    floor_failures=job.floor_failures if job.start_window == 1 else 0,
                )
                job.requeues += 1
                if job.floor_failures >= 3:
                    logger.info(
                        "model_job event=exhausted resource=%s job=%d attempts=%d floor_failures=%d",
                        self.window.role,
                        job.job_id,
                        job.requeues,
                        job.floor_failures,
                    )
                    exhausted = ModelRecoveryExhausted(error)
                    exhausted.__cause__ = error
                    self._settle_locked(job, error=exhausted)
                else:
                    job.state = "ready"
                    self._ready.append(job)
                    logger.info(
                        "model_job event=requeue resource=%s job=%d attempt=%d start_window=%d "
                        "floor_failures=%d completed_before=%d",
                        self.window.role,
                        job.job_id,
                        job.requeues,
                        job.start_window,
                        job.floor_failures,
                        self._completed,
                    )
            elif error is not None:
                self._settle_locked(job, error=error)
            else:
                self.window._succeeded(job.start_epoch)
                self._completed += 1
                logger.info(
                    "model_job event=success resource=%s job=%d retries=%d completed=%d",
                    self.window.role,
                    job.job_id,
                    job.requeues,
                    self._completed,
                )
                self._settle_locked(job, result=result)
            self._pump_locked()

    @staticmethod
    def _deliver(job, result, error, cancelled):
        if job.future.done():
            return
        if cancelled:
            job.future.cancel()
        elif error is not None:
            job.future.set_exception(error)
        else:
            job.future.set_result(result)

    def _settle_locked(self, job, *, result=None, error=None, cancelled=False):
        if job.state == "done":
            return
        if job.state == "waiting":
            self._waiting.remove(job)
        else:
            self._admitted -= 1
            if job in self._ready:
                self._ready.remove(job)
        job.state = "done"
        self._jobs.discard(job)
        if job.timer is not None:
            self._post(job, job.timer.cancel)
            job.timer = None
        job.invoke = job.context = None
        self._post(job, self._deliver, job, result, error, cancelled)

    def _cancel(self, job):
        with self._lock:
            if job.state == "running":
                if job.task is not None:
                    self._post(job, job.task.cancel)
            else:
                self._settle_locked(job, cancelled=True)
                self._pump_locked()

    def close(self):
        with self._lock:
            self._closed = True
            for job in tuple(self._jobs):
                self._post(job, job.future.cancel)
                self._cancel(job)
