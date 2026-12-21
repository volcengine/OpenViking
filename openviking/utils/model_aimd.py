# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Congestion control for offline logical model calls."""

import asyncio
import json
import threading
import time
from collections import deque
from contextlib import contextmanager
from contextvars import ContextVar, copy_context
from dataclasses import dataclass, field
from functools import partial
from typing import Callable

from openviking.models.model_error import ModelError, ModelErrorKind, model_error_kind
from openviking.utils.exceptions import AllCredentialsFailedError
from openviking_cli.utils import get_logger

logger = get_logger(__name__)

MODEL_RATE_LIMIT_COOLDOWN_SECONDS = 1.0
MODEL_RATE_LIMIT_PROBE_SECONDS = 5.0
MODEL_RATE_LIMIT_NO_SUCCESS_SECONDS = 60.0
MODEL_AIMD_WINDOW_METRIC = "openviking_model_aimd_window"


def explicit_model_error_kind(error: BaseException) -> ModelErrorKind | None:
    seen = set()
    while error is not None and id(error) not in seen:
        seen.add(id(error))
        kind = getattr(error, "kind", None)
        if isinstance(kind, ModelErrorKind):
            return kind
        if isinstance(error, (ModelError, AllCredentialsFailedError)):
            return model_error_kind(error) or ModelErrorKind.UNKNOWN
        error = error.__cause__
    return None


def record_summary_degradation(
    error: Exception, *, summary_type: str, account_id: str | None = None
) -> None:
    try:
        from openviking.metrics.datasources import ResourceIngestionEventDataSource

        kind = explicit_model_error_kind(error)
        if kind is not None:
            ResourceIngestionEventDataSource.record_summary_degraded(
                summary_type=summary_type, error_code=kind.value, account_id=account_id
            )
    except Exception:
        logger.debug("Summary degradation metric unavailable")


# Inherited by credential and hybrid component calls, including asyncio.to_thread.
skip_rate_limit_backoff: ContextVar[bool] = ContextVar("skip_rate_limit_backoff", default=False)
raise_semantic_model_errors: ContextVar[bool] = ContextVar(
    "raise_semantic_model_errors", default=False
)
offline_model_calls: ContextVar[bool] = ContextVar("offline_model_calls", default=False)
model_request_audit: ContextVar[dict | None] = ContextVar("model_request_audit", default=None)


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
        provider_code = provider_error_code(error) if error is not None else "none"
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
            "provider_code": provider_code,
        }
        logger.debug("model_request %s", json.dumps(row, ensure_ascii=False))
    except Exception:
        logger.debug("model_request audit_unavailable=true")


@contextmanager
def model_admission_scope(enabled: bool = True):
    token = offline_model_calls.set(enabled)
    try:
        yield
    finally:
        offline_model_calls.reset(token)


@contextmanager
def offline_model_scope():
    with model_admission_scope():
        errors = raise_semantic_model_errors.set(True)
        try:
            yield
        finally:
            raise_semantic_model_errors.reset(errors)


def all_routes_rate_limited(exc: BaseException) -> bool:
    if isinstance(exc, AllCredentialsFailedError):
        return bool(exc.errors) and all(
            all_routes_rate_limited(error) for _, _, error, _ in exc.errors
        )
    return model_error_kind(exc) is ModelErrorKind.RATE_LIMIT_ERROR


def any_route_rate_limited(exc: BaseException) -> bool:
    if isinstance(exc, AllCredentialsFailedError):
        return bool(exc.errors) and any(
            any_route_rate_limited(error) for _, _, error, _ in exc.errors
        )
    return model_error_kind(exc) is ModelErrorKind.RATE_LIMIT_ERROR


def provider_error_code(exc: BaseException | None) -> str:
    """Return a bounded structured provider error code for observability."""
    try:
        return _provider_error_code(exc)
    except Exception:
        return "unknown"


def provider_error_message(exc: BaseException | None, *, limit: int = 512) -> str:
    """Keep the provider's bounded error text for rate-limit event logs."""
    if exc is None:
        return "unknown"
    message = " ".join(str(exc).split())
    return message[:limit] if message else type(exc).__name__


def _provider_error_code(exc: BaseException | None) -> str:
    """Extract bounded structured provider evidence for observability."""
    if exc is None:
        return "unknown"
    if isinstance(exc, AllCredentialsFailedError):
        codes = sorted({provider_error_code(error) for _, _, error, _ in exc.errors})
        return ";".join(code for code in codes if code != "unknown") or "unknown"

    codes, seen = [], set()
    current = exc
    while current is not None and id(current) not in seen:
        seen.add(id(current))
        values = [getattr(current, name, None) for name in ("code", "error_code")]
        status_code = getattr(current, "status_code", None)
        if status_code is not None:
            values.append(status_code)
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
            if value is not None:
                value = str(value)
                if value and len(value) <= 128:
                    codes.append(value)
        current = current.__cause__ or current.__context__
    return codes[0] if codes else "unknown"


class ModelRateLimited(ModelError):
    def __init__(self, cause: Exception):
        super().__init__(ModelErrorKind.RATE_LIMIT_ERROR, str(cause))


class ModelRecoveryExhausted(ModelRateLimited):
    """A window-one request still failed after a minute without model success."""

    def __init__(self, cause: Exception):
        super().__init__(cause)
        self.message = (
            f"Model rate limit recovery exhausted after 60 seconds without model success: {cause}"
        )
        self.args = (self.message,)


class ModelAimd:
    """Congestion window shared by one effective model resource."""

    def __init__(
        self,
        ceiling: int,
        *,
        role: str = "unknown",
        model_type: str = "unknown",
        model_name: str = "unknown",
        provider: str = "unknown",
    ):
        self.ceiling = self.limit = max(1, ceiling)
        self.role = role
        self.model_type = model_type
        self.model_name = model_name
        self.provider = provider
        self._last_provider_code = "none"
        self.cooldown_until = 0.0
        self._last_success_at: float | None = None
        self._first_rate_limit_at: float | None = None
        self._probing = False
        self._epoch = 0
        self._active = 0
        self._successes = 0
        self._reached_limit = False
        logger.debug(
            "model_aimd event=initialize role=%s epoch=0 old_limit=0 new_limit=%d "
            "reason=configured_ceiling model_name=%s provider=%s",
            self.role,
            self.limit,
            json.dumps(self.model_name),
            json.dumps(self.provider),
        )
        self._update_window_metric()

    def _update_window_metric(self, *, delete: bool = False) -> None:
        try:
            from openviking.metrics import get_metrics_registry

            labels = {
                "resource": str(self.role),
                "model_type": str(self.model_type),
                "model_name": str(self.model_name),
                "provider": str(self.provider),
            }
            registry = get_metrics_registry()
            if delete:
                registry.delete_matching(MODEL_AIMD_WINDOW_METRIC, match_labels=labels)
            else:
                registry.set_gauge(
                    MODEL_AIMD_WINDOW_METRIC,
                    float(self.limit),
                    labels=labels,
                    label_names=("model_name", "model_type", "provider", "resource"),
                )
        except Exception:
            # Metrics are optional and must never affect model scheduling.
            return

    @property
    def cooling_down(self) -> bool:
        return time.monotonic() < self.cooldown_until

    def no_success_seconds(self, *, at: float | None = None) -> float:
        # A new rate-limit episode must not inherit idle time before its first 429.
        anchor = self._first_rate_limit_at
        if anchor is None:
            anchor = self._last_success_at
        if anchor is None:
            return 0.0
        return max(0.0, (time.monotonic() if at is None else at) - anchor)

    def recovery_exhausted(self, start_window: int, started_at: float) -> bool:
        return (
            start_window == 1
            and self.no_success_seconds(at=started_at) >= MODEL_RATE_LIMIT_NO_SUCCESS_SECONDS
        )

    def _probe_started(self) -> None:
        if self.limit == 1 and self._probing:
            self.cooldown_until = max(
                self.cooldown_until, time.monotonic() + MODEL_RATE_LIMIT_PROBE_SECONDS
            )

    def configure(self, ceiling: int) -> None:
        old_limit = self.limit
        self.ceiling = max(1, ceiling)
        self.limit = min(self.limit, self.ceiling)
        if self.limit != old_limit:
            self._successes = 0
            self._reached_limit = False
            logger.debug(
                "model_aimd event=decrease role=%s epoch=%d old_limit=%d new_limit=%d "
                "reason=configuration_limit provider_code=none ceiling=%d "
                "model_name=%s provider=%s",
                self.role,
                self._epoch,
                old_limit,
                self.limit,
                self.ceiling,
                json.dumps(self.model_name),
                json.dumps(self.provider),
            )
            self._update_window_metric()

    def _limited(
        self,
        epoch: int,
        requeues: int,
        *,
        cause: BaseException | None = None,
    ) -> float:
        provider_code = provider_error_code(cause)
        provider_error = provider_error_message(cause)
        if self._first_rate_limit_at is None:
            self._first_rate_limit_at = time.monotonic()
        # Window values can recur after growth; generations identify stale feedback.
        if epoch != self._epoch:
            logger.debug(
                "model_aimd event=ignored_limit role=%s epoch=%d request_epoch=%d "
                "old_limit=%d new_limit=%d reason=stale_epoch provider_code=%s provider_error=%s "
                "model_name=%s provider=%s",
                self.role,
                self._epoch,
                epoch,
                self.limit,
                self.limit,
                provider_code,
                json.dumps(provider_error, ensure_ascii=False),
                json.dumps(self.model_name),
                json.dumps(self.provider),
            )
            return 0.0
        old_limit = self.limit
        self.limit = max(1, old_limit // 2)
        self._probing = self.limit == 1
        self._epoch += 1
        self._successes = 0
        self._reached_limit = False
        self._last_provider_code = provider_code
        cooldown = (
            MODEL_RATE_LIMIT_PROBE_SECONDS if self.limit == 1 else MODEL_RATE_LIMIT_COOLDOWN_SECONDS
        )
        self.cooldown_until = time.monotonic() + cooldown
        logger.debug(
            "model_aimd event=decrease role=%s epoch=%d old_limit=%d new_limit=%d "
            "cooldown_seconds=%.3f requeue_count=%d reason=rate_limit provider_code=%s "
            "request_epoch=%d provider_error=%s model_name=%s provider=%s",
            self.role,
            self._epoch,
            old_limit,
            self.limit,
            cooldown,
            requeues,
            provider_code,
            epoch,
            json.dumps(provider_error, ensure_ascii=False),
            json.dumps(self.model_name),
            json.dumps(self.provider),
        )
        self._update_window_metric()
        return cooldown

    def _succeeded(self, epoch: int) -> None:
        self._last_success_at = time.monotonic()
        self._first_rate_limit_at = None
        if epoch == self._epoch and self.limit == 1:
            self._probing = False
            self.cooldown_until = 0.0
        # Growth keeps this epoch so outstanding rate-limit feedback stays valid.
        if epoch == self._epoch and self.limit < self.ceiling:
            self._successes = min(self.limit, self._successes + 1)
            if self._reached_limit and self._successes >= self.limit:
                old_limit = self.limit
                success_credit = self._successes
                self.limit += 1
                if old_limit == 1:
                    self.cooldown_until = 0.0
                self._successes = 0
                self._reached_limit = False
                logger.debug(
                    "model_aimd event=increase role=%s epoch=%d old_limit=%d new_limit=%d "
                    "success_credit=%d reason=success_credit last_provider_code=%s "
                    "model_name=%s provider=%s",
                    self.role,
                    self._epoch,
                    old_limit,
                    self.limit,
                    success_credit,
                    self._last_provider_code,
                    json.dumps(self.model_name),
                    json.dumps(self.provider),
                )
                self._update_window_metric()

    def close(self) -> None:
        self._update_window_metric(delete=True)


@dataclass(eq=False)
class _ModelJob:
    loop: asyncio.AbstractEventLoop
    future: asyncio.Future
    invoke: Callable | None
    context: object = field(default_factory=copy_context)
    state: str = "waiting"
    task: asyncio.Task | None = None
    requeues: int = 0
    started_at: float = 0.0
    start_epoch: int = 0
    start_window: int = 0
    job_id: int = 0
    requested_max_tokens: int | None = None


class _AdmissionChanged(Exception):
    """A foreign loop delayed starting a reserved call past a window change."""


class OfflineModelQueue:
    """One bounded model queue; each HTTP call stays on its submitting loop.

    The lock protects only dispatch state. No model call or await runs under it.
    Capacity includes retries and in-flight jobs, but not blocked producers.
    """

    def __init__(
        self,
        ceiling: int,
        *,
        resource_id: str = "vlm",
        model_type: str = "unknown",
        model_name: str = "unknown",
        provider: str = "unknown",
    ):
        self.window = ModelAimd(
            ceiling,
            role=resource_id,
            model_type=model_type,
            model_name=model_name,
            provider=provider,
        )
        self._lock = threading.RLock()
        self._waiting = deque()
        self._ready = deque()
        self._jobs: set[_ModelJob] = set()
        self._admitted = 0
        self._inflight = 0
        self._closed = False
        self._sequence = 0
        self._completed = 0
        self._cooldown_timer: threading.Timer | None = None
        self._cooldown_timer_deadline = 0.0
        self._cooldown_generation = 0

    @property
    def active(self) -> int:
        with self._lock:
            return self.window._active

    async def call(self, invoke, *args, **kwargs):
        loop = asyncio.get_running_loop()
        job = _ModelJob(loop, loop.create_future(), partial(invoke, *args, **kwargs))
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
                from openviking.service.task.tracker_concurrency import run_to_completion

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
        if not self._waiting and not self._ready:
            self._cancel_cooldown_timer_locked()
            return
        delay = self.window.cooldown_until - time.monotonic()
        if delay > 0:
            self._schedule_cooldown_timer_locked(self.window.cooldown_until)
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

    def _schedule_cooldown_timer_locked(self, deadline: float) -> None:
        timer = self._cooldown_timer
        if timer is not None and timer.is_alive():
            if self._cooldown_timer_deadline <= deadline:
                return
            timer.cancel()
        self._cooldown_generation += 1
        generation = self._cooldown_generation
        delay = max(0.0, deadline - time.monotonic())
        timer = threading.Timer(delay, self._cooldown_wake, args=(generation,))
        timer.daemon = True
        self._cooldown_timer = timer
        self._cooldown_timer_deadline = deadline
        timer.start()

    def _cancel_cooldown_timer_locked(self) -> None:
        if self._cooldown_timer is not None:
            self._cooldown_timer.cancel()
        self._cooldown_timer = None
        self._cooldown_timer_deadline = 0.0
        self._cooldown_generation += 1

    def _cooldown_wake(self, generation: int) -> None:
        with self._lock:
            if generation != self._cooldown_generation or self._closed:
                return
            self._cooldown_timer = None
            self._cooldown_timer_deadline = 0.0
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
            job.task = job.context.run(job.loop.create_task, self._run(job))
            job.context.run(job.task.add_done_callback, partial(self._attempt_done, job))

    async def _run(self, job):
        token = skip_rate_limit_backoff.set(True)
        audit_token = None
        invoking = False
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
                job.started_at = time.monotonic()
                self._inflight += 1
                invoking = True
                if self._inflight >= self.window.limit:
                    self.window._reached_limit = True
                self.window._probe_started()
                self.window._update_window_metric()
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
            if invoking:
                with self._lock:
                    self._inflight -= 1
            if audit_token is not None:
                model_request_audit.reset(audit_token)
            skip_rate_limit_backoff.reset(token)

    def _attempt_done(self, job, task):
        result, error = None, None
        try:
            result = task.result()
        except asyncio.CancelledError as exc:
            error = exc
        except Exception as exc:
            error = exc
        with self._lock:
            job.task = None
            self.window._active -= 1
            if self._closed or job.future.cancelled() or isinstance(error, asyncio.CancelledError):
                self._settle_locked(job, cancelled=True)
            elif isinstance(error, _AdmissionChanged):
                job.state = "ready"
                self._ready.appendleft(job)
            elif isinstance(error, Exception) and any_route_rate_limited(error):
                self.window._limited(job.start_epoch, job.requeues, cause=error)
                job.requeues += 1
                if self.window.recovery_exhausted(job.start_window, job.started_at):
                    logger.error(
                        "model_job event=exhausted resource=%s job=%d attempts=%d no_success_seconds=%.3f",
                        self.window.role,
                        job.job_id,
                        job.requeues,
                        self.window.no_success_seconds(),
                    )
                    exhausted = ModelRecoveryExhausted(error)
                    exhausted.__cause__ = error
                    self._settle_locked(job, error=exhausted)
                else:
                    job.state = "ready"
                    self._ready.append(job)
                    logger.debug(
                        "model_job event=requeue resource=%s job=%d attempt=%d start_window=%d "
                        "no_success_seconds=%.3f completed_before=%d",
                        self.window.role,
                        job.job_id,
                        job.requeues,
                        job.start_window,
                        self.window.no_success_seconds(),
                        self._completed,
                    )
            elif error is not None:
                self._settle_locked(job, error=error)
            else:
                self.window._succeeded(job.start_epoch)
                self._completed += 1
                logger.debug(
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
            self._cancel_cooldown_timer_locked()
            for job in tuple(self._jobs):
                self._post(job, job.future.cancel)
                self._cancel(job)
            self.window.close()
