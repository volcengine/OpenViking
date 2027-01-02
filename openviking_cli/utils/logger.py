# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""
Logging utilities for OpenViking.
"""

import atexit
import contextvars
import copy
import errno as errno_module
import json
import logging
import queue
import re
import sys
import threading
import time
import warnings
from contextlib import contextmanager
from datetime import datetime, timezone
from logging.handlers import QueueHandler, QueueListener
from pathlib import Path
from typing import Any, Iterator, Optional, Tuple
from uuid import uuid4

from openviking.observability.context import (
    bind_execution_context,
    get_observability_context,
)
from openviking.observability.log_safety import (
    DEFAULT_LOG_FORMAT,
    safe_frame_path_for_log,
    safe_log_fields,
    safe_path_for_log,
)
from openviking_cli.utils.log_rotation import ProcessSafeTimedRotatingFileHandler

# Try to import opentelemetry - will be None if not installed
try:
    from opentelemetry import trace as otel_trace
    from opentelemetry._logs import set_logger_provider
    from opentelemetry.sdk._logs import LoggerProvider, LoggingHandler
    from opentelemetry.sdk._logs.export import BatchLogRecordProcessor
    from opentelemetry.sdk.resources import Resource
    from opentelemetry.trace import Status, StatusCode, format_span_id, format_trace_id

    # Try to import the gRPC exporter.
    try:
        from opentelemetry.exporter.otlp.proto.grpc._log_exporter import (
            OTLPLogExporter as OTLPGrpcLogExporter,
        )
    except ImportError:
        OTLPGrpcLogExporter = None

    # Try to import the HTTP exporter.
    try:
        from opentelemetry.exporter.otlp.proto.http._log_exporter import (
            OTLPLogExporter as OTLPHttpLogExporter,
        )
    except ImportError:
        OTLPHttpLogExporter = None
except ImportError:
    otel_trace = None
    set_logger_provider = None
    LoggerProvider = None
    LoggingHandler = None
    BatchLogRecordProcessor = None
    OTLPGrpcLogExporter = None
    OTLPHttpLogExporter = None
    Resource = None
    Status = None
    StatusCode = None
    format_span_id = None
    format_trace_id = None


# Global OTel log handler state
_otel_log_handler_initialized = False
_otel_log_handler: Any = None

_MANAGED_LOGGER_ROOTS = ("openviking", "openviking_cli", "uvicorn")
_DEPENDENCY_LOGGER_ROOTS = (
    "mcp",
    "fastmcp",
    "apscheduler",
    "LiteLLM",
    "LiteLLM Router",
    "LiteLLM Proxy",
    "litellm",
)
_shared_log_handler: Optional[logging.Handler] = None
_shared_log_handler_key: Optional[tuple[Any, ...]] = None
_server_logging_owned = False
_STANDARD_RECORD_FIELDS = frozenset(logging.makeLogRecord({}).__dict__)


class CommonLogFormatter(logging.Formatter):
    """UTC, typed fields and exactly one physical line per event."""

    def __init__(self, fmt: str = DEFAULT_LOG_FORMAT) -> None:
        if fmt != DEFAULT_LOG_FORMAT:
            raise ValueError("logging requires the common cross-runtime format")
        super().__init__(fmt)

    def formatTime(self, record: logging.LogRecord, datefmt: Optional[str] = None) -> str:
        return (
            datetime.fromtimestamp(record.created, timezone.utc)
            .isoformat(timespec="milliseconds")
            .replace("+00:00", "Z")
        )

    def format(self, record: logging.LogRecord) -> str:
        prepared = copy.copy(record)
        try:
            message = record.getMessage()
        except (TypeError, ValueError):
            message = "log message formatting failed"
        encoded = message.encode("utf-8")
        if len(encoded) > 2048:
            message = encoded[:2048].decode("utf-8", errors="ignore")
            prepared.truncated = True
            prepared.original_length = len(encoded)
        prepared.msg = json.dumps(message, ensure_ascii=False)
        prepared.args = ()
        prepared.exc_info = None
        prepared.exc_text = None
        prepared.stack_info = None
        prepared.request_id = getattr(record, "request_id", None) or "-"
        prepared.trace_id = getattr(record, "trace_id", None) or "-"
        prepared.levelname = {"WARN": "WARNING", "FATAL": "CRITICAL", "TRACE": "DEBUG"}.get(
            record.levelname, record.levelname
        )
        prepared.name = json.dumps(record.name, ensure_ascii=False)[1:-1].replace(" ", "\\u0020")
        rendered = super().format(prepared)
        fields = safe_log_fields(prepared.__dict__)
        fields.pop("request_id", None)
        fields.pop("trace_id", None)
        for key, value in fields.items():
            rendered += f" {key}=" + (
                "-" if value is None else json.dumps(value, ensure_ascii=False)
            )
        return rendered


class _ConfiguredLevelFilter(logging.Filter):
    def __init__(self, level: int):
        super().__init__()
        self.level = level

    def filter(self, record: logging.LogRecord) -> bool:
        return record.levelno >= self.level


class _ServerDependencyFilter(logging.Filter):
    """Route dependency records once, including handlers installed after bootstrap."""

    def filter(self, record: logging.LogRecord) -> bool:
        logging.getLogger().handle(record)
        return False


def _server_showwarning(message, category, filename, lineno, file=None, line=None) -> None:
    # Python's default warning renderer writes source paths and message text
    # directly to stderr, outside the logging formatter and field boundary.
    logging.getLogger("py.warnings").warning(
        "runtime warning error_type=%s",
        category.__name__,
        extra={"error_type": category.__name__, "target_id": safe_path_for_log(filename)},
    )


_TRACEBACK_MARKER = "Traceback (most recent call last):"
_TRACEBACK_EXCEPTION_RE = re.compile(
    r"^(?:[A-Za-z_][A-Za-z0-9_]*\.)*([A-Za-z_][A-Za-z0-9_]*)(?::|$)"
)
_TRACEBACK_FRAME_RE = re.compile(r'^\s*(?:\|\s+)?File "([^"]+)", line (\d+), in (.+)$')
_SAFE_FUNC_NAME_RE = re.compile(r"^[A-Za-z0-9_.<>-]{1,80}$")
_MAX_STACK_FRAMES = 5
_MAX_STACK_LENGTH = 512
_MAX_CAUSE_DEPTH = 3


def _format_safe_stack(frames: list[tuple[str, str, str]]) -> Optional[str]:
    entries: list[str] = []
    for filename, lineno, func in frames[-_MAX_STACK_FRAMES:]:
        if not lineno.isdigit():
            continue
        safe_func = func if _SAFE_FUNC_NAME_RE.fullmatch(func) else "?"
        entries.append(f"{safe_frame_path_for_log(filename)}:{lineno}:{safe_func}")
    while entries:
        rendered = "->".join(entries)
        if len(rendered) <= _MAX_STACK_LENGTH:
            return rendered
        entries.pop(0)
    return None


def _extract_tb_stack(tb: Any) -> Optional[str]:
    frames: list[tuple[str, str, str]] = []
    current = tb
    while current is not None:
        code = current.tb_frame.f_code
        frames.append((code.co_filename, str(current.tb_lineno), code.co_name))
        current = current.tb_next
    return _format_safe_stack(frames)


def _extract_exception_chain(exc: Optional[BaseException]) -> tuple[Optional[str], Optional[str]]:
    """Return (error_cause_chain, posix_errno_code) without reading exception text."""
    if exc is None:
        return None, None
    causes: list[str] = []
    errno_code: Optional[str] = None
    seen: set[int] = {id(exc)}
    current: Optional[BaseException] = exc
    while current is not None:
        if errno_code is None and isinstance(current, OSError) and current.errno is not None:
            errno_code = errno_module.errorcode.get(current.errno)
        nxt = current.__cause__ if current.__cause__ is not None else current.__context__
        if nxt is None or id(nxt) in seen:
            break
        seen.add(id(nxt))
        if len(causes) < _MAX_CAUSE_DEPTH:
            causes.append(type(nxt).__name__)
        current = nxt
    return (":".join(causes) if causes else None), errno_code


def _extract_traceback_block_error_type(block: str) -> Optional[str]:
    for raw_line in block.splitlines():
        stripped = raw_line.lstrip()
        if stripped.startswith("| "):
            line = stripped[2:]
        elif stripped == "|":
            continue
        else:
            line = raw_line
        if not line or line[0].isspace():
            continue
        match = _TRACEBACK_EXCEPTION_RE.match(line)
        if match:
            return match.group(1)
        break
    return None


def _extract_traceback_skeleton(
    message: str,
) -> tuple[Optional[str], Optional[str], Optional[str]]:
    """Extract (error_type, error_cause, error_stack) from a formatted Python traceback."""
    if _TRACEBACK_MARKER not in message:
        return None, None, None
    blocks = message.split(_TRACEBACK_MARKER)[1:]
    block_types = [
        err_type
        for block in blocks
        if (err_type := _extract_traceback_block_error_type(block)) is not None
    ]
    error_type = block_types[-1] if block_types else None
    cause_types = list(reversed(block_types[:-1]))[:_MAX_CAUSE_DEPTH]
    error_cause = ":".join(cause_types) if cause_types else None

    frames: list[tuple[str, str, str]] = []
    for raw_line in blocks[-1].splitlines():
        match = _TRACEBACK_FRAME_RE.match(raw_line)
        if match:
            frames.append((match.group(1), match.group(2), match.group(3).strip()))
    error_stack = _format_safe_stack(frames)
    return error_type, error_cause, error_stack


class _SafeLogRecordFilter(logging.Filter):
    def filter(self, record: logging.LogRecord) -> bool:
        safe = safe_log_fields(record.__dict__)
        for key in list(record.__dict__):
            if key not in _STANDARD_RECORD_FIELDS and key not in safe:
                del record.__dict__[key]
        record.__dict__.update(safe)
        if record.exc_info:
            exc_type, exc_val, exc_tb = record.exc_info
            if exc_type is not None:
                record.error_type = exc_type.__name__
            error_cause, errno_code = _extract_exception_chain(exc_val)
            if error_cause is not None and not record.__dict__.get("error_cause"):
                record.error_cause = error_cause
            if errno_code is not None and not record.__dict__.get("error_code"):
                record.error_code = errno_code
            if record.levelno >= logging.ERROR and exc_tb is not None:
                error_stack = _extract_tb_stack(exc_tb)
                if error_stack is not None:
                    record.error_stack = error_stack
            record.exc_info = None
        record.exc_text = None
        if not isinstance(record.msg, str):
            record.msg = type(record.msg).__name__
            record.args = ()

        def safe_arg(arg: Any) -> Any:
            return (
                arg
                if arg is None or isinstance(arg, (str, int, float, bool))
                else type(arg).__name__
            )

        if isinstance(record.args, tuple):
            record.args = tuple(safe_arg(arg) for arg in record.args)
        elif isinstance(record.args, dict):
            record.args = {key: safe_arg(arg) for key, arg in record.args.items()}
        try:
            message = record.getMessage()
        except (TypeError, ValueError, KeyError):
            message = "log message formatting failed"
            record.msg, record.args = message, ()
        if record.name == "uvicorn.error" and _TRACEBACK_MARKER in message:
            error_type, error_cause, error_stack = _extract_traceback_skeleton(message)
            if not record.__dict__.get("error_type") and error_type is not None:
                record.error_type = error_type
            if not record.__dict__.get("error_cause") and error_cause is not None:
                record.error_cause = error_cause
            if (
                record.levelno >= logging.ERROR
                and not record.__dict__.get("error_stack")
                and error_stack is not None
            ):
                record.error_stack = error_stack
            message = "asgi runtime failed"
            record.msg, record.args = message, ()
            record.error_code = "ASGI_RUNTIME_FAILED"
        encoded = message.encode("utf-8")
        if len(encoded) > 2048:
            message = encoded[:2048].decode("utf-8", errors="ignore")
            record.truncated = True
            record.original_length = len(encoded)
            record.msg, record.args = message, ()
        record.stack_info = None
        record.pathname = ""
        return True


# QueueListeners for thread-safe stdout/stderr logging (avoids StreamHandler stalls
# on application threads when process managers redirect streams).
_std_stream_handlers: dict[str, Tuple[QueueListener, logging.Handler]] = {}
_std_stream_handlers_lock = threading.RLock()
_std_stream_atexit_registered = False

_request_id_context: contextvars.ContextVar[str] = contextvars.ContextVar(
    "openviking_log_request_id", default=""
)


def _reopen_rust_tracing_file() -> None:
    """Ask the embedded Rust tracing writer to reopen the active log file."""
    try:
        from openviking.pyagfs import reopen_rust_tracing_file
    except ImportError:
        return

    try:
        reopen_rust_tracing_file()
    except Exception as exc:
        get_logger(__name__).info("rust log reopen failed error_type=%s", type(exc).__name__)


class _RustAwareTimedRotatingFileHandler(ProcessSafeTimedRotatingFileHandler):
    """Timed rotating file handler that refreshes the Rust tracing file handle."""

    # The server log must keep recording when its lock file cannot be opened.
    emit_without_lock = True

    def __init__(self, filename: str | Path, **kwargs: Any) -> None:
        self._rust_reopen_pending = False
        super().__init__(Path(filename), **kwargs)

    def emit(self, record: logging.LogRecord) -> None:
        try:
            super().emit(record)
        finally:
            if self._rust_reopen_pending:
                self._rust_reopen_pending = False
                _reopen_rust_tracing_file()

    def _refresh_after_external_rollover(self) -> None:
        identity = self._base_file_identity
        super()._refresh_after_external_rollover()
        if self._base_file_identity != identity:
            self._rust_reopen_pending = True

    def doRollover(self) -> None:
        """Rotate the active Python log file and then refresh the Rust writer."""
        try:
            super().doRollover()
        except OSError as exc:
            if self.stream is None and not self.delay:
                self.stream = self._open()
            # Retry at the next boundary, not on every subsequent record.
            current_time = int(time.time())
            self.rolloverAt = self.computeRollover(current_time)
            while self.rolloverAt <= current_time:
                self.rolloverAt += max(self.interval, 1)
            # Never report through this handler: that would recurse into rollover.
            try:
                sys.stderr.write(
                    f"Warning: log rotation failed; continuing with active log file: {exc}\n"
                )
            except (OSError, ValueError):
                pass
        finally:
            # Even a partially failed rotation can change the active file.
            # Reopen after emit releases the lock, since imports can log.
            self._rust_reopen_pending = True


@contextmanager
def bind_log_request_id(request_id: str) -> Iterator[None]:
    """Bind a request ID to logs emitted in the current execution context."""

    token = _request_id_context.set(request_id)
    try:
        yield
    finally:
        _request_id_context.reset(token)


def get_log_request_id() -> str:
    """Return the current correlation ID used by logs and outbound requests."""
    root = get_observability_context().root
    return _request_id_context.get() or (root.request_id if root is not None else "")


def _get_log_context() -> dict[str, Any]:
    """
    Build the log context dynamically for the current context.

    This function builds the log context from scratch on each call, ensuring
    that any context changes (e.g., account_id updated after authentication)
    are immediately reflected in subsequent log records.

    Context sources (in priority order):
    1. OTel current span (for trace_id, span_id)
    2. Root observability context (for request_id, account_id, etc.)
    3. Operation observability context (for operation, telemetry_id, etc.)
    4. Execution-level trace context (fallback when no OTel span)

    Returns:
        A dictionary containing all log context fields.
    """
    context: dict[str, Any] = {
        "trace_id": "",
        "span_id": "",
        "request_id": "",
        "operation": "",
        "account_id": "",
        "user_id": "",
    }

    # 1. Get trace_id and span_id from OTel span if available
    if otel_trace is not None and format_trace_id is not None and format_span_id is not None:
        try:
            current_span = otel_trace.get_current_span()
            if current_span is not None and hasattr(current_span, "context"):
                span_context = current_span.get_span_context()
                if span_context.is_valid:
                    context["trace_id"] = format_trace_id(span_context.trace_id)
                    context["span_id"] = format_span_id(span_context.span_id)
        except Exception:
            # Best-effort only - don't fail if OTel context retrieval fails
            pass

    # 2. Get unified observability context (contains root and operation)
    obs_ctx = get_observability_context()

    # Get fields from root context
    if obs_ctx.root is not None:
        root_fields = obs_ctx.root.to_log_fields()
        for key, value in root_fields.items():
            if value is not None:
                context[key] = value

    # Get fields from operation context
    if obs_ctx.operation is not None:
        operation_fields = obs_ctx.operation.to_log_fields()
        for key, value in operation_fields.items():
            if value is not None:
                context[key] = value

    # 3. Fall back to execution-level trace context if no OTel span
    if not context["trace_id"]:
        context["trace_id"] = obs_ctx.get_trace_id()
    if not context["span_id"]:
        context["span_id"] = obs_ctx.get_span_id()

    request_id = get_log_request_id()
    if request_id:
        context["request_id"] = request_id
    return context


def set_log_execution_trace_id(trace_id: Optional[str] = None) -> str:
    """
    Set the execution-level trace ID used by logs outside real OTel spans.

    This function uses the unified ObservabilityContext to store the trace ID.

    Args:
        trace_id: Optional 32-character lowercase hex trace ID. When omitted, a new
            trace ID is generated automatically.

    Returns:
        The effective execution trace ID stored in the current context.
    """
    ctx = get_observability_context()
    effective_trace_id = trace_id or uuid4().hex
    ctx.execution_trace_id = effective_trace_id
    return effective_trace_id


def set_log_execution_span_id(span_id: Optional[str] = None) -> str:
    """
    Set the execution-level span ID used by logs outside real OTel spans.

    This function uses the unified ObservabilityContext to store the span ID.

    Args:
        span_id: Optional 16-character lowercase hex span ID. When omitted, a new
            span ID is generated automatically.

    Returns:
        The effective execution span ID stored in the current context.
    """
    ctx = get_observability_context()
    effective_span_id = span_id or uuid4().hex[:16]
    ctx.execution_span_id = effective_span_id
    return effective_span_id


def get_effective_trace_id() -> str:
    """
    Return the current execution-level trace ID, or an empty string when unset.

    This function uses the unified ObservabilityContext to retrieve the trace ID.
    It also checks the OTel current span for a valid trace ID.

    Returns:
        The effective trace ID, or empty string if not available.
    """
    ctx = get_observability_context()
    return ctx.get_trace_id()


def get_effective_span_id() -> str:
    """
    Return the current execution-level span ID, or an empty string when unset.

    This function uses the unified ObservabilityContext to retrieve the span ID.
    It also checks the OTel current span for a valid span ID.

    Returns:
        The effective span ID, or empty string if not available.
    """
    ctx = get_observability_context()
    return ctx.get_span_id()


def clear_log_execution_trace_id() -> None:
    """
    Clear the execution-level trace ID from the current logging context.

    This function clears the execution trace ID and span ID from the
    unified ObservabilityContext.
    """
    ctx = get_observability_context()
    ctx.execution_trace_id = None
    ctx.execution_span_id = None


@contextmanager
def bind_log_execution_trace(trace_id: Optional[str] = None, span_id: Optional[str] = None):
    """
    Bind a stable execution-level trace ID and span ID for logs emitted in this context.

    This context manager is intended for non-request entry points, such as process startup,
    CLI execution, or background tasks that do not run under a real OTel request span.

    This is a convenience wrapper around the unified `bind_execution_context` from
    the observability context module.

    Args:
        trace_id: Optional 32-character lowercase hex trace ID. When omitted, a new
            trace ID is generated automatically for this execution unit.
        span_id: Optional 16-character lowercase hex span ID. When omitted, the first 16
            characters of the trace_id are used as the span_id.

    Yields:
        A tuple of (trace_id, span_id).
    """
    with bind_execution_context(trace_id, span_id) as (effective_trace_id, effective_span_id):
        yield effective_trace_id, effective_span_id


def init_otel_log_handler(
    protocol: str = "grpc",  # "grpc" or "http"
    endpoint: str = "localhost:4317",  # gRPC default: 4317; HTTP default: 4318
    service_name: str = "openviking-server",
    insecure: bool = False,
    headers: Optional[dict[str, str]] = None,
    enabled: bool = True,
) -> Any:
    """Initialize OTel LoggingHandler.

    Args:
        protocol: OTLP protocol ("grpc" or "http").
        endpoint: OTLP logs endpoint.
        service_name: Service name.
        insecure: For OTLP/gRPC only. When True, use plaintext instead of TLS.
        headers: Additional OTLP exporter headers for vendor-specific auth.
        enabled: Whether to enable the handler.

    Returns:
        The initialized LoggingHandler instance, or None if initialization fails.
    """
    global _otel_log_handler_initialized, _otel_log_handler

    if not enabled:
        return None

    if _otel_log_handler_initialized:
        return _otel_log_handler

    # Validate protocol
    protocol = protocol.lower()
    if protocol not in ["grpc", "http"]:
        protocol = "grpc"

    if (
        set_logger_provider is None
        or LoggerProvider is None
        or LoggingHandler is None
        or BatchLogRecordProcessor is None
        or Resource is None
    ):
        return None

    try:
        normalized_headers = {str(key): str(value) for key, value in (headers or {}).items()}
        # Create resource
        resource = Resource.create(
            {
                "service.name": service_name,
            }
        )

        # Create logger provider
        logger_provider = LoggerProvider(resource=resource)

        # Select exporter based on protocol
        otlp_exporter = None
        if protocol == "grpc":
            if OTLPGrpcLogExporter is None:
                raise ImportError("gRPC OTLP log exporter not available")
            try:
                otlp_exporter = OTLPGrpcLogExporter(
                    endpoint=endpoint,
                    insecure=insecure,
                    headers=normalized_headers,
                )
            except TypeError:
                otlp_exporter = OTLPGrpcLogExporter(
                    endpoint=endpoint,
                    headers=normalized_headers,
                )
        elif protocol == "http":
            if OTLPHttpLogExporter is None:
                raise ImportError("HTTP OTLP log exporter not available")
            # HTTP endpoint must be a full URL (with scheme). Do not auto-prefix to avoid implicit behavior.
            if not endpoint.startswith("http://") and not endpoint.startswith("https://"):
                raise ValueError(
                    "OTLP/HTTP endpoint must include scheme, e.g. 'http://localhost:4318/v1/logs'"
                )
            otlp_exporter = OTLPHttpLogExporter(
                endpoint=endpoint,
                headers=normalized_headers,
            )

        if otlp_exporter is None:
            raise ValueError(f"Failed to create log exporter for protocol={protocol}")

        # Create batch log processor
        log_processor = BatchLogRecordProcessor(otlp_exporter)
        logger_provider.add_log_record_processor(log_processor)

        # Set global logger provider
        set_logger_provider(logger_provider)

        # Create logging handler
        _otel_log_handler = LoggingHandler(
            level=logging.NOTSET,
            logger_provider=logger_provider,
        )
        level_name, _, _, _ = _load_log_config()
        _otel_log_handler.addFilter(_ConfiguredLevelFilter(getattr(logging, level_name)))
        _add_trace_id_filter(_otel_log_handler)
        _otel_log_handler.addFilter(_SafeLogRecordFilter())

        _otel_log_handler_initialized = True

        logger = get_logger(__name__)
        logger.info(
            "otel log export initialized protocol=%s",
            protocol,
        )

        return _otel_log_handler
    except Exception as e:
        logger = get_logger(__name__)
        logger.info(
            "otel log export unavailable error_type=%s degraded=true",
            type(e).__name__,
            extra={"degraded": True},
        )
        return None


def attach_otel_log_handler_to_existing_loggers() -> None:
    """Attach the global OTel log handler to already-created loggers."""
    if _otel_log_handler is None:
        return

    for root_name in _MANAGED_LOGGER_ROOTS:
        add_otel_log_handler_to_logger(logging.getLogger(root_name))
    if _server_logging_owned:
        add_otel_log_handler_to_logger(logging.getLogger())


def init_otel_log_handler_from_server_config(server_config: Any) -> Any:
    """Initialize OTLP log export from server.observability.logs."""
    logs_cfg = server_config.observability.logs
    if not logs_cfg.enabled:
        return None

    handler = init_otel_log_handler(
        protocol=logs_cfg.protocol,
        endpoint=logs_cfg.endpoint,
        service_name=logs_cfg.service_name,
        insecure=logs_cfg.tls.insecure,
        headers=logs_cfg.headers,
        enabled=logs_cfg.enabled,
    )
    attach_otel_log_handler_to_existing_loggers()
    return handler


def add_otel_log_handler_to_logger(logger: logging.Logger) -> None:
    """Add OTel LoggingHandler to the specified logger.

    Args:
        logger: The logger instance to add the handler to.
    """
    if _otel_log_handler is not None:
        root_name = _managed_root_name(logger.name)
        if root_name and logger.name != root_name:
            logger = logging.getLogger(root_name)
        elif _server_logging_owned and not root_name:
            logger = logging.getLogger()
        # Check if the handler has already been added
        if not any(isinstance(h, type(_otel_log_handler)) for h in logger.handlers):
            logger.addHandler(_otel_log_handler)


class TraceContextFilter(logging.Filter):
    """
    Log filter that injects OTel trace context information.

    Automatically extracts trace_id, span_id, and other fields from the current span
    and injects them into log records, enabling automatic correlation between logs and traces.

    This filter builds the context dynamically on each call to ensure that any context
    changes (e.g., account_id updated after authentication) are immediately reflected
    in subsequent log records.
    """

    def filter(self, record: logging.LogRecord) -> bool:
        """
        Inject trace context information into the log record.

        Builds the context dynamically on each call to ensure freshness.

        Args:
            record: The log record object.

        Returns:
            bool: Always returns True, indicating the log should be recorded.
        """
        # Build context dynamically to ensure freshness
        context = _get_log_context()

        # Apply context fields to the log record
        for key, value in context.items():
            if not hasattr(record, key):
                setattr(record, key, value)

        return True


class _RequestIdLoggingFilter(logging.Filter):
    """Inject the request ID bound by the HTTP server without modifying the message."""

    def filter(self, record: logging.LogRecord) -> bool:
        request_id = _request_id_context.get()
        if request_id:
            record.request_id = request_id
        return True


class LogToSpanEventFilter(logging.Filter):
    """
    Log filter that automatically maps log records to OTel span events.

    This filter allows developers to only write log.xxx() calls, and the logs
    will automatically be recorded as span events when OTel is available.
    This eliminates the need to write duplicate code for both logging and tracing.

    Key features:
    - Logs are automatically added as span events when a span is active
    - Exception types are included without raw exception text or stack traces
    - Extra fields from log records are included as span attributes
    - Best-effort only: never breaks logging if OTel is not available

    Usage:
        handler.addFilter(LogToSpanEventFilter(
            min_level=logging.INFO,
            excluded_loggers={"uvicorn.access", "uvicorn.error"}
        ))
    """

    def __init__(
        self,
        name: str = "",
        min_level: int = logging.INFO,
        excluded_loggers: Optional[set] = None,
    ):
        """
        Initialize the LogToSpanEventFilter.

        Args:
            name: Filter name.
            min_level: Minimum log level to be mapped to span events.
                Logs below this level will only be recorded, not added as span events.
            excluded_loggers: Set of logger names to exclude from span event mapping.
                Useful for excluding noisy loggers like access logs.
        """
        super().__init__(name)
        self._min_level = min_level
        self._excluded_loggers = excluded_loggers or set()

    def _extract_attributes(self, record: logging.LogRecord) -> dict:
        """
        Extract span attributes from a log record.

        Extracts standard fields and extra fields from the log record
        to be used as span event attributes.

        Args:
            record: The log record object.

        Returns:
            Dictionary of attributes to be included in the span event.
        """
        attributes = {
            "log.level": record.levelname,
            "log.logger": record.name,
        }

        attributes.update(
            {
                key: value
                for key, value in safe_log_fields(record.__dict__).items()
                if value is not None
            }
        )

        return attributes

    def filter(self, record: logging.LogRecord) -> bool:
        """
        Map log record to span event (best-effort).

        This method is called for each log record. It:
        1. Checks if the logger should be excluded
        2. Checks if the log level is above the minimum threshold
        3. If OTel is available and a span is active, adds the log as a span event
        4. For exceptions, records only the exception type

        Args:
            record: The log record object.

        Returns:
            bool: Always returns True, indicating the log should be recorded.
        """
        # Check if this logger should be excluded
        if record.name in self._excluded_loggers:
            return True

        # Check if log level is below the minimum threshold for span events
        if record.levelno < self._min_level:
            return True

        # Check if OTel is available
        if otel_trace is None:
            return True

        try:
            # Get the current span
            current_span = otel_trace.get_current_span()
            if current_span is None or not current_span.is_recording():
                return True

            # Extract attributes from the log record
            attributes = self._extract_attributes(record)

            # Handle exceptions specially
            if record.exc_info is not None:
                exc_type, exc_value, exc_tb = record.exc_info
                if exc_value is not None:
                    # Record the exception in the span
                    current_span.add_event(
                        "exception",
                        attributes={**attributes, "exception.type": type(exc_value).__name__},
                    )

                    # Set span status to ERROR if Status/StatusCode are available
                    if Status is not None and StatusCode is not None:
                        try:
                            current_span.set_status(Status(StatusCode.ERROR))
                        except Exception:
                            pass
            else:
                # Add as a regular span event
                event_name = "log"
                current_span.add_event(event_name, attributes=attributes)

        except Exception:
            # Best-effort only: never break logging
            pass

        return True


def _load_log_config() -> Tuple[str, str, str, Optional[Any]]:
    config = None
    try:
        from openviking_cli.utils.config import get_openviking_config

        config = get_openviking_config()
        log_level_str = config.log.level.upper()
        log_format = config.log.format
        log_output = config.log.output

        if log_output == "file":
            workspace_path = Path(config.storage.workspace).resolve()
            log_dir = workspace_path / "log"
            log_dir.mkdir(parents=True, exist_ok=True)
            log_output = str(log_dir / "openviking.log")
    except Exception:
        config = None
        log_level_str = "INFO"
        log_format = DEFAULT_LOG_FORMAT
        log_output = "stdout"

    return log_level_str, log_format, log_output, config


def _managed_root_name(name: str) -> Optional[str]:
    for root_name in _MANAGED_LOGGER_ROOTS:
        if name == root_name or name.startswith(f"{root_name}."):
            return root_name
    return None


def _stop_std_stream_listeners() -> None:
    """Stop queue listeners created for stdout/stderr logging."""
    with _std_stream_handlers_lock:
        listeners = list(_std_stream_handlers.values())
        _std_stream_handlers.clear()

    for listener, real_handler in listeners:
        try:
            listener.stop()
        except Exception:
            pass
        try:
            real_handler.close()
        except Exception:
            pass


def _create_queued_stream_handler(log_output: str) -> QueueHandler:
    """Create a QueueHandler backed by a per-stream QueueListener."""
    global _std_stream_atexit_registered

    if log_output not in ("stdout", "stderr"):
        raise ValueError(f"unsupported stream log output: {log_output}")

    with _std_stream_handlers_lock:
        entry = _std_stream_handlers.get(log_output)
        if entry is None:
            stream = sys.stdout if log_output == "stdout" else sys.stderr
            real_handler = logging.StreamHandler(stream)
            log_queue: queue.Queue = queue.Queue(-1)
            listener = QueueListener(log_queue, real_handler, respect_handler_level=True)
            listener.start()
            _std_stream_handlers[log_output] = (listener, real_handler)
            entry = (listener, real_handler)
            if not _std_stream_atexit_registered:
                atexit.register(_stop_std_stream_listeners)
                _std_stream_atexit_registered = True

        listener, real_handler = entry
        handler = QueueHandler(listener.queue)
        handler._ov_real_handler = real_handler  # type: ignore[attr-defined]
        return handler


def _add_trace_id_filter(handler: logging.Handler) -> None:
    if not any(isinstance(filter_, TraceContextFilter) for filter_ in handler.filters):
        handler.addFilter(TraceContextFilter())


def _create_log_handler(log_output: str, config: Optional[Any]) -> logging.Handler:
    # Prevent creating a file literally named "file"
    if log_output == "file":
        log_output = "stdout"

    if log_output in ("stdout", "stderr"):
        return _create_queued_stream_handler(log_output)
    else:
        if config is not None:
            try:
                log_rotation = config.log.rotation
                if log_rotation:
                    log_rotation_days = config.log.rotation_days
                    log_rotation_interval = config.log.rotation_interval

                    if log_rotation_interval == "midnight":
                        when = "midnight"
                        interval = 1
                    else:
                        when = log_rotation_interval
                        interval = 1

                    return _RustAwareTimedRotatingFileHandler(
                        log_output,
                        when=when,
                        interval=interval,
                        backupCount=log_rotation_days,
                        encoding="utf-8",
                    )
                else:
                    return logging.FileHandler(log_output, encoding="utf-8")
            except Exception:
                return logging.FileHandler(log_output, encoding="utf-8")
        else:
            return logging.FileHandler(log_output, encoding="utf-8")


def _build_standard_handler(
    log_output: str,
    config: Optional[Any],
    format_string: str,
) -> logging.Handler:
    handler = _create_log_handler(log_output, config)

    # QueueHandler must enrich and format records on the caller thread so
    # context-local trace data and per-logger format strings are captured before
    # the shared listener-side stream handler writes the prepared message.
    if isinstance(handler, QueueHandler):
        real = getattr(handler, "_ov_real_handler", None)
        if real is not None:
            real.setFormatter(logging.Formatter("%(message)s"))

    handler.setFormatter(CommonLogFormatter(format_string))
    handler.addFilter(
        _ConfiguredLevelFilter(
            getattr(logging, config.log.level) if config is not None else logging.INFO
        )
    )
    _add_trace_id_filter(handler)
    handler.addFilter(_RequestIdLoggingFilter())
    handler.addFilter(_SafeLogRecordFilter())
    return handler


def _get_shared_handler(
    log_output: str,
    config: Optional[Any],
    format_string: str,
    *,
    force: bool = False,
) -> logging.Handler:
    global _shared_log_handler, _shared_log_handler_key

    if config is None:
        handler_key = (log_output, format_string, None)
    else:
        handler_key = (
            log_output,
            format_string,
            config.log.level,
            bool(config.log.rotation),
            config.log.rotation_interval,
            config.log.rotation_days,
        )
    if not force and _shared_log_handler is not None and _shared_log_handler_key == handler_key:
        return _shared_log_handler

    _shared_log_handler = _build_standard_handler(log_output, config, format_string)
    _shared_log_handler_key = handler_key
    return _shared_log_handler


def _configure_logger_instance(
    logger: logging.Logger,
    *,
    level: int,
    handler: Optional[logging.Handler],
    propagate: bool,
) -> None:
    old_handlers = list(logger.handlers)
    logger.handlers.clear()
    if handler is not None:
        logger.addHandler(handler)
        if _otel_log_handler is not None and isinstance(_otel_log_handler, logging.Handler):
            logger.addHandler(_otel_log_handler)
    logger.propagate = propagate
    logger.setLevel(level)
    current_handlers = set(logger.handlers)
    for old_handler in old_handlers:
        if old_handler in current_handlers or old_handler is _otel_log_handler:
            continue
        try:
            old_handler.close()
        except Exception:
            pass


def get_logger(
    name: str = "openviking",
    format_string: Optional[str] = None,
    add_otel_handler: bool = False,
) -> logging.Logger:
    """Get a configured logger instance.

    Before adding or changing logs, follow the logging policy:
    https://github.com/volcengine/OpenViking/blob/main/docs/repository/LOGGING.md

    Args:
        name: Logger name, defaults to "openviking".
        format_string: Custom log format string, optional.
        add_otel_handler: Whether to add OTel LoggingHandler, defaults to False.

    Returns:
        logging.Logger: Configured logger instance with automatic trace context injection.
    """
    logger = logging.getLogger(name)

    if not logger.handlers:
        log_level_str, log_format, log_output, config = _load_log_config()
        level = getattr(logging, log_level_str, logging.INFO)
        if format_string is None:
            format_string = log_format
        root_name = _managed_root_name(name)
        if root_name:
            handler = _get_shared_handler(log_output, config, format_string)
            root_logger = logging.getLogger(root_name)
            _configure_logger_instance(
                root_logger,
                level=level,
                handler=handler,
                propagate=False,
            )
            if name != root_name:
                _configure_logger_instance(logger, level=level, handler=None, propagate=True)
        else:
            handler = _build_standard_handler(log_output, config, format_string)
            _configure_logger_instance(
                logger,
                level=level,
                handler=handler,
                propagate=False,
            )

    # If OTel log export is globally initialized, attach the handler automatically.
    if add_otel_handler or _otel_log_handler_initialized:
        add_otel_log_handler_to_logger(logger)

    return logger


class _LazyDefaultLogger:
    """Compatibility proxy that defers logger creation until first use."""

    def _logger(self) -> logging.Logger:
        return get_logger()

    def __getattr__(self, name: str) -> Any:
        return getattr(self._logger(), name)


default_logger = _LazyDefaultLogger()


def reconfigure_logging() -> None:
    """Re-apply logging configuration to already-created OpenViking loggers."""
    log_level_str, log_format, log_output, config = _load_log_config()
    level = getattr(logging, log_level_str, logging.INFO)
    if isinstance(_otel_log_handler, logging.Handler):
        for filter_ in _otel_log_handler.filters:
            if isinstance(filter_, _ConfiguredLevelFilter):
                filter_.level = level
    handler = _get_shared_handler(log_output, config, log_format, force=True)

    logger_dict = logging.Logger.manager.loggerDict
    target_names = [
        name
        for name, candidate in logger_dict.items()
        if isinstance(candidate, logging.Logger) and _managed_root_name(name)
    ]
    target_names.extend(_MANAGED_LOGGER_ROOTS)

    for logger_name in sorted(set(target_names)):
        logger = logging.getLogger(logger_name)
        root_name = _managed_root_name(logger_name)
        _configure_logger_instance(
            logger,
            level=level,
            handler=handler if root_name == logger_name else None,
            propagate=root_name != logger_name,
        )
    if _server_logging_owned:
        _configure_logger_instance(
            logging.getLogger(), level=level, handler=handler, propagate=False
        )


def configure_uvicorn_logging() -> None:
    """Configure Uvicorn logging to use OpenViking's logging configuration.

    Configures the 'uvicorn', 'uvicorn.error', and 'uvicorn.access' loggers
    to use the same handlers, format, and trace context injection as openviking logs.
    """
    log_level_str, log_format, log_output, config = _load_log_config()
    level = getattr(logging, log_level_str, logging.INFO)
    handler = _get_shared_handler(log_output, config, log_format)

    # Configure all Uvicorn loggers
    uvicorn_logger_names = ["uvicorn", "uvicorn.error", "uvicorn.access"]
    for logger_name in uvicorn_logger_names:
        logger = logging.getLogger(logger_name)
        _configure_logger_instance(
            logger,
            level=level,
            handler=handler if logger_name == "uvicorn" else None,
            propagate=logger_name != "uvicorn",
        )


def configure_server_logging(*, bootstrap: bool = False) -> None:
    """Own the root logger only at the standalone server entry point.

    Output and initialization policy:
    https://github.com/volcengine/OpenViking/blob/main/docs/repository/LOGGING.md
    """
    global _server_logging_owned
    _server_logging_owned = True
    # A worker factory runs after Uvicorn has disabled access handlers. Keep
    # them disabled when reconfiguring propagation; our middleware owns completion.
    logging.getLogger("uvicorn.access").disabled = True
    warnings.showwarning = _server_showwarning
    # LiteLLM can add its own terminal handlers while configuration is importing
    # model modules. Install the bridge before that import, not only afterwards.
    for name in _DEPENDENCY_LOGGER_ROOTS:
        dependency = logging.getLogger(name)
        if not any(isinstance(filter_, _ServerDependencyFilter) for filter_ in dependency.filters):
            dependency.addFilter(_ServerDependencyFilter())
    if bootstrap:
        level, output, config = logging.INFO, "stderr", None
        handler = _get_shared_handler(output, config, DEFAULT_LOG_FORMAT)
    else:
        level_name, format_string, output, config = _load_log_config()
        level = getattr(logging, level_name)
        handler = _get_shared_handler(output, config, format_string)
    _configure_logger_instance(logging.getLogger(), level=level, handler=handler, propagate=False)
    if not bootstrap:
        reconfigure_logging()
        names = set(logging.Logger.manager.loggerDict) | set(_DEPENDENCY_LOGGER_ROOTS)
        for name in names:
            if any(
                name == root or name.startswith(root + ".") for root in _DEPENDENCY_LOGGER_ROOTS
            ):
                dependency = logging.getLogger(name)
                _configure_logger_instance(
                    dependency, level=dependency.level, handler=None, propagate=True
                )
                if not any(
                    isinstance(filter_, _ServerDependencyFilter) for filter_ in dependency.filters
                ):
                    dependency.addFilter(_ServerDependencyFilter())
