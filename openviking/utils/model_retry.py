from __future__ import annotations

import asyncio
import random
import re
import threading
import time
from contextlib import asynccontextmanager
from contextvars import ContextVar
from typing import AsyncIterator, Awaitable, Callable, TypeVar

from openviking.models.model_error import (
    ModelErrorKind,
    model_error_from_exception,
    model_error_kind,
)
from openviking_cli.utils import get_logger

logger = get_logger(__name__)

T = TypeVar("T")

_max_retries_override: ContextVar[int | None] = ContextVar(
    "model_max_retries_override",
    default=None,
)


@asynccontextmanager
async def model_retry_scope(max_retries: int) -> AsyncIterator[None]:
    """Temporarily override model retries for the current async context."""
    if max_retries < 0:
        raise ValueError("max_retries must be non-negative")
    token = _max_retries_override.set(max_retries)
    try:
        yield
    finally:
        _max_retries_override.reset(token)


def effective_max_retries(configured_max_retries: int) -> int:
    """Return the request override when set, otherwise the configured value."""
    override = _max_retries_override.get()
    return configured_max_retries if override is None else override


_METRIC_ERROR_CODE_MAX_LENGTH = 64
RATE_LIMIT_RETRY_BASE_DELAY_SECONDS = 5.0
RATE_LIMIT_RETRY_MAX_DELAY_SECONDS = 120.0
_RETRYABLE_MODEL_ERROR_KINDS = frozenset(
    {
        ModelErrorKind.TRANSIENT_SERVICE_ERROR,
        ModelErrorKind.TRANSIENT_NETWORK_ERROR,
        ModelErrorKind.RATE_LIMIT_ERROR,
        ModelErrorKind.UNKNOWN,
    }
)


def _iter_exception_chain(exc: BaseException) -> list[BaseException]:
    chain: list[BaseException] = []
    seen: set[int] = set()
    cur: BaseException | None = exc
    while cur is not None and id(cur) not in seen:
        chain.append(cur)
        seen.add(id(cur))
        cur = cur.__cause__ or cur.__context__
    return chain


def _normalize_metric_error_code(value: object) -> str | None:
    """Return a bounded structured error code suitable for a metric label."""
    if value is None:
        return None
    if isinstance(value, int) and 100 <= value <= 599:
        return str(value)
    if not isinstance(value, str):
        return None
    code = value.strip()
    if not code or len(code) > _METRIC_ERROR_CODE_MAX_LENGTH:
        return None
    if not re.fullmatch(r"[A-Za-z0-9_.-]+", code):
        return None
    return code


def extract_metric_error_code(error: BaseException) -> str:
    """Extract a low-cardinality provider error code for model-call metrics.

    Structured HTTP/SDK error codes are preferred over message parsing.  Free-form
    provider messages and request IDs are intentionally never used as metric labels.
    """
    error_chain = _iter_exception_chain(error)
    for exc in error_chain:
        for attr in ("status_code", "error_code", "code"):
            normalized = _normalize_metric_error_code(getattr(exc, attr, None))
            if normalized is not None:
                return normalized

        body = getattr(exc, "body", None)
        if isinstance(body, dict):
            candidates = [body.get("status_code"), body.get("error_code"), body.get("code")]
            nested = body.get("error")
            if isinstance(nested, dict):
                candidates.extend(
                    [nested.get("status_code"), nested.get("error_code"), nested.get("code")]
                )
            for value in candidates:
                normalized = _normalize_metric_error_code(value)
                if normalized is not None:
                    return normalized

    if any(isinstance(exc, TimeoutError) for exc in error_chain):
        return "timeout"
    if any(isinstance(exc, ConnectionError) for exc in error_chain):
        return "connection_error"
    return "unknown"


def is_retryable_api_error(error: Exception) -> bool:
    """Return True if *error* is a retryable model API failure."""
    model_error = model_error_from_exception(error)
    if model_error is not None and model_error.status_code == 451:
        return False
    return model_error_kind(error) in _RETRYABLE_MODEL_ERROR_KINDS


_RATE_LIMIT_TEXT_MARKERS = (
    "toomanyrequests",
    "too many requests",
    "ratelimit",
    "rate limit",
    "rate_limit",
    "tpm (tokens per minute) limit",
    "rpm (requests per minute) limit",
)
_RATE_LIMIT_STATUS_RE = re.compile(
    r"\b(?:HTTP|status(?:\s+code)?|error(?:\s+code)?)\s*[:=]?\s*429\b",
    re.IGNORECASE,
)


def is_retryable_rate_limit_error(exc: BaseException) -> bool:
    """Return True for retryable model rate-limit errors."""
    kind = model_error_kind(exc)
    if kind is not None and kind is not ModelErrorKind.UNKNOWN:
        return kind is ModelErrorKind.RATE_LIMIT_ERROR
    model_error = model_error_from_exception(exc)
    if model_error is not None and model_error.status_code == 429:
        return True
    text = str(exc or "")
    lowered = text.lower()
    return any(marker in lowered for marker in _RATE_LIMIT_TEXT_MARKERS) or bool(
        _RATE_LIMIT_STATUS_RE.search(text)
    )


def rate_limit_retry_delay(attempt: int) -> float:
    """Exponential backoff delay with jitter for LLM rate-limit retries."""
    delay = min(
        RATE_LIMIT_RETRY_MAX_DELAY_SECONDS,
        RATE_LIMIT_RETRY_BASE_DELAY_SECONDS * (2 ** min(5, max(0, attempt - 1))),
    )
    return delay * random.uniform(0.8, 1.2)


def _compute_delay(
    attempt: int,
    *,
    base_delay: float,
    max_delay: float,
    jitter: bool,
) -> float:
    delay = min(base_delay * (2**attempt), max_delay)
    if jitter:
        delay += random.uniform(0.0, min(base_delay, delay))
    return delay


def _retry_delay(
    error: BaseException,
    attempt: int,
    *,
    base_delay: float,
    max_delay: float,
    jitter: bool,
) -> float:
    """Pick the backoff to wait before the next attempt."""
    if is_retryable_rate_limit_error(error):
        return rate_limit_retry_delay(attempt + 1)
    return _compute_delay(
        attempt,
        base_delay=base_delay,
        max_delay=max_delay,
        jitter=jitter,
    )


def _retry_limit(
    error: Exception,
    *,
    max_retries: int,
    is_retryable: Callable[[Exception], bool],
    model_errors_only: bool,
) -> int:
    from openviking.utils.model_aimd import all_routes_rate_limited, skip_rate_limit_backoff

    if skip_rate_limit_backoff.get() and all_routes_rate_limited(error):
        return 0
    model_error = model_error_from_exception(error)
    if model_error is not None:
        if model_error.status_code == 451:
            return 0
        return max_retries if model_error.kind in _RETRYABLE_MODEL_ERROR_KINDS else 0
    if model_errors_only:
        return 0
    return max_retries if is_retryable(error) else 0


def retry_sync(
    func: Callable[[], T],
    *,
    max_retries: int,
    base_delay: float = 0.5,
    max_delay: float = 8.0,
    jitter: bool = True,
    is_retryable: Callable[[Exception], bool] = is_retryable_api_error,
    logger=None,
    operation_name: str = "operation",
    model_errors_only: bool = False,
) -> T:
    """Retry a sync function on known transient errors."""
    attempt = 0

    while True:
        try:
            return func()
        except Exception as e:
            retry_limit = _retry_limit(
                e,
                max_retries=max_retries,
                is_retryable=is_retryable,
                model_errors_only=model_errors_only,
            )
            if attempt >= retry_limit:
                raise

            delay = _retry_delay(
                e,
                attempt,
                base_delay=base_delay,
                max_delay=max_delay,
                jitter=jitter,
            )
            if logger:
                logger.info(
                    "retry operation=%s attempt=%d/%d delay=%.2fs error_type=%s",
                    operation_name,
                    attempt + 1,
                    retry_limit,
                    delay,
                    type(e).__name__,
                    extra={"operation": operation_name, "error_type": type(e).__name__},
                )
            time.sleep(delay)
            attempt += 1


async def retry_async(
    func: Callable[[], Awaitable[T]],
    *,
    max_retries: int,
    base_delay: float = 0.5,
    max_delay: float = 8.0,
    jitter: bool = True,
    is_retryable: Callable[[Exception], bool] = is_retryable_api_error,
    logger=None,
    operation_name: str = "operation",
    model_errors_only: bool = False,
) -> T:
    """Retry an async function on known transient errors."""
    attempt = 0

    while True:
        try:
            return await func()
        except Exception as e:
            retry_limit = _retry_limit(
                e,
                max_retries=max_retries,
                is_retryable=is_retryable,
                model_errors_only=model_errors_only,
            )
            if attempt >= retry_limit:
                raise

            delay = _retry_delay(
                e,
                attempt,
                base_delay=base_delay,
                max_delay=max_delay,
                jitter=jitter,
            )
            if logger:
                logger.info(
                    "retry operation=%s attempt=%d/%d delay=%.2fs error_type=%s",
                    operation_name,
                    attempt + 1,
                    retry_limit,
                    delay,
                    type(e).__name__,
                    extra={"operation": operation_name, "error_type": type(e).__name__},
                )
            await asyncio.sleep(delay)
            attempt += 1


class PrimaryBackupSwitcher:
    """Thread-safe primary/backup switcher with automatic failback logic.

    When a credential- or provider-specific model error occurs, switches to
    backup immediately. Then, after either:
    - 10 minutes have passed, OR
    - 200 requests have been made to backup
    it will attempt to failback to primary. If failback fails, it switches back
    to backup and resets the timer/counter.
    """

    def __init__(
        self,
        failback_timeout_seconds: float = 600.0,  # 10 minutes
        failback_request_count: int = 200,
    ):
        self._failback_timeout = failback_timeout_seconds
        self._failback_request_count = failback_request_count
        self._lock = threading.Lock()

        # State
        self._using_backup = False
        self._switch_to_backup_time: float = 0.0
        self._backup_request_count = 0

    def should_try_primary(self) -> bool:
        """Check if we should try primary again.

        Returns True if we're using backup and either the timeout has elapsed
        or we've made enough requests to backup.
        """
        with self._lock:
            if not self._using_backup:
                return True  # Already using primary

            elapsed = time.monotonic() - self._switch_to_backup_time
            if elapsed >= self._failback_timeout:
                logger.info(
                    "failback timeout elapsed; attempting primary elapsed_seconds=%.0f", elapsed
                )
                return True

            if self._backup_request_count >= self._failback_request_count:
                logger.info(
                    "failback request count reached; attempting primary total=%d",
                    self._backup_request_count,
                )
                return True

            return False

    def record_primary_success(self) -> None:
        """Record a successful primary call - stay on primary."""
        with self._lock:
            if self._using_backup:
                logger.info("primary recovered; switching from backup to primary")
                self._using_backup = False
                self._backup_request_count = 0
            # else already on primary, do nothing

    def record_primary_failure(self, error: Exception) -> bool:
        """Record a primary failure. Returns True if should switch to backup.

        Request-specific errors and unknown failures do not switch models.
        """
        kind = model_error_kind(error)
        if kind in {
            ModelErrorKind.TRANSIENT_SERVICE_ERROR,
            ModelErrorKind.TRANSIENT_NETWORK_ERROR,
            ModelErrorKind.RATE_LIMIT_ERROR,
            ModelErrorKind.AUTHENTICATION_ERROR,
            ModelErrorKind.PERMISSION_DENIED,
            ModelErrorKind.QUOTA_EXHAUSTED,
            ModelErrorKind.MODEL_NOT_FOUND,
        }:
            with self._lock:
                if not self._using_backup:
                    logger.info(
                        "primary failed; switching to backup error_code=%s",
                        kind.value,
                        extra={"error_code": kind.value},
                    )
                    self._using_backup = True
                # Always reset timer and counter when we fail (whether initial fail or failback fail)
                self._switch_to_backup_time = time.monotonic()
                self._backup_request_count = 0
            return True
        return False

    def record_backup_request(self) -> None:
        """Record a request to backup (for counting towards failback)."""
        with self._lock:
            if self._using_backup:
                self._backup_request_count += 1

    @property
    def is_using_backup(self) -> bool:
        """Check if currently using backup."""
        with self._lock:
            return self._using_backup


class OrderedCredentialSwitcher:
    """Thread-safe ordered N-credential switcher with hierarchical failback.

    Supports ordered failover across multiple credentials.
    After failback thresholds are met, it attempts to move back to a higher-priority
    credential (one step at a time, not all the way back to index 0).

    _active_idx == _n indicates all credentials are exhausted.
    """

    def __init__(
        self,
        n: int,
        failback_timeout_seconds: float = 600.0,  # 10 minutes
        failback_request_count: int = 50,
    ):
        """Initialize the switcher.

        Args:
            n: Number of credentials (must be >= 1)
            failback_timeout_seconds: Time after which to attempt failback
            failback_request_count: Number of requests after which to attempt failback

        Note:
            Request-specific and unknown model errors fail fast. Credential,
            model-routing, quota, and exhausted transient failures advance.
        """
        if n < 1:
            raise ValueError("Number of credentials must be >= 1")

        # Configuration (read-only after construction)
        self._n = n
        self._failback_timeout = failback_timeout_seconds
        self._failback_request_count = failback_request_count

        # Runtime state (protected by _lock)
        self._lock = threading.Lock()
        self._active_idx = 0
        self._last_switch_time: float = 0.0
        self._active_request_count = 0

    @property
    def n(self) -> int:
        """Get the number of credentials."""
        return self._n

    def maybe_failback(self) -> int:
        """Attempt a one-step failback toward higher-priority credentials.

        If the active credential is not already the highest priority (index 0)
        and a failback threshold (timeout or request count) is met, move the
        active index back one step. This mutates state and must be called only
        when about to issue a request, not for pure observation.

        Returns the (possibly updated) active credential index.
        """
        with self._lock:
            if self._active_idx > 0:
                timer_hit = (time.monotonic() - self._last_switch_time) >= self._failback_timeout
                count_hit = self._active_request_count >= self._failback_request_count
                if timer_hit or count_hit:
                    previous_idx = self._active_idx
                    self._active_idx -= 1
                    self._last_switch_time = time.monotonic()
                    self._active_request_count = 0
                    logger.info(
                        "failback condition met; switching credential previous_index=%d active_index=%d",
                        previous_idx,
                        self._active_idx,
                    )
            return self._active_idx

    def get_active_index(self) -> int:
        """Return the current active credential index (pure read, no side effects).

        Use :meth:`maybe_failback` to trigger failback before issuing a request.
        """
        with self._lock:
            return self._active_idx

    def on_success(self, idx: int) -> None:
        """Record a successful call on the given credential index.

        Increments the request counter for active_idx if idx matches.
        """
        with self._lock:
            if idx == self._active_idx and self._active_idx > 0:
                self._active_request_count += 1

    @staticmethod
    def is_fail_fast(kind: ModelErrorKind | None) -> bool:
        """Whether an error is request-level and must not try other credentials.

        Unknown failures remain within the retry layer and never expand into a
        credential or model failover.
        """
        return kind is None or kind in {
            ModelErrorKind.UNSUPPORTED,
            ModelErrorKind.INVALID_REQUEST,
            ModelErrorKind.INPUT_TOO_LARGE,
            ModelErrorKind.CONTENT_SAFETY,
            ModelErrorKind.UNKNOWN,
        }

    def commit_success(self, idx: int) -> None:
        """Record that credential ``idx`` successfully served a request.

        - If ``idx`` is the current active credential, advance the failback
          request counter (so failback to a higher-priority credential can
          eventually trigger).
        - If ``idx`` differs (a lower/other-priority credential served the
          request after the active one was unavailable), commit it as the new
          active credential (fast failover) and reset failback timers/counters.
        """
        with self._lock:
            if idx == self._active_idx:
                if self._active_idx > 0:
                    self._active_request_count += 1
                return
            logger.info(
                "failover succeeded; switching credential previous_index=%d active_index=%d",
                self._active_idx,
                idx,
            )
            self._active_idx = idx
            self._last_switch_time = time.monotonic()
            self._active_request_count = 0
