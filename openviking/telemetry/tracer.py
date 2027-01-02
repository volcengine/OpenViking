# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""OpenTelemetry tracer integration for OpenViking."""

import functools
import inspect
import json
import logging
import os
import sys
import threading
from contextlib import contextmanager
from pathlib import Path
from typing import Any, Callable, Optional

from openviking.observability.log_safety import safe_log_fields, short_hash


def _get_logger():
    # The common logger imports span models through this package during startup.
    from openviking_cli.utils.logger import get_logger

    return get_logger(__name__)


# Try to import opentelemetry - will be None if not installed
try:
    from opentelemetry import trace as otel_trace
    from opentelemetry.context import Context
    from opentelemetry.propagate import extract, inject
    from opentelemetry.sdk.resources import Resource
    from opentelemetry.sdk.trace import Status, StatusCode, TracerProvider
    from opentelemetry.sdk.trace.export import BatchSpanProcessor, SpanExporter, SpanExportResult
    from opentelemetry.trace.propagation.tracecontext import TraceContextTextMapPropagator

    try:
        from google.protobuf.json_format import MessageToDict
        from opentelemetry.exporter.otlp.proto.common.trace_encoder import encode_spans
    except ImportError:
        MessageToDict = None
        encode_spans = None

    try:
        from opentelemetry.exporter.otlp.proto.grpc.trace_exporter import (
            OTLPSpanExporter as OTLPGrpcSpanExporter,
        )
    except ImportError:
        OTLPGrpcSpanExporter = None

    try:
        from opentelemetry.exporter.otlp.proto.http.trace_exporter import (
            OTLPSpanExporter as OTLPHttpSpanExporter,
        )
    except ImportError:
        OTLPHttpSpanExporter = None
except ImportError:
    otel_trace = None
    TracerProvider = None
    Status = None
    StatusCode = None
    BatchSpanProcessor = None
    SpanExporter = None
    SpanExportResult = None
    OTLPGrpcSpanExporter = None
    OTLPHttpSpanExporter = None
    TraceContextTextMapPropagator = None
    Context = None
    extract = None
    inject = None
    Resource = None
    MessageToDict = None
    encode_spans = None


# Global tracer instance
_otel_tracer: Any = None
_propagator: Any = None
_trace_id_filter_added: bool = False
_trace_failure_reported: bool = False


def _log_trace_internal_failure(message: str) -> None:
    global _trace_failure_reported
    level = logging.INFO if _trace_failure_reported else logging.ERROR
    _trace_failure_reported = True
    _get_logger().log(
        level,
        "tracing side channel unavailable error_type=%s degraded=true",
        type(sys.exc_info()[1]).__name__,
        extra={"degraded": True},
    )


_SpanExporterBase = SpanExporter if SpanExporter is not None else object

# Strict allowlist of non-content identifier keys kept when capture_content=False (Issue #7618).
CONTENT_FREE_ATTRIBUTE_ALLOWLIST = frozenset(
    {
        "http.method",
        "http.request.method",
        "http.route",
        "http.status_code",
        "http.response.status_code",
        "http.host",
        "url.scheme",
        "rpc.method",
        "rpc.service",
        "operation",
        "op",
        "telemetry_id",
        "status",
        "errors.stage",
        "errors.error_code",
        "source_type",
        "source_version",
        "request_id",
        "trace_id",
        "span_id",
        "account_id",
        "user_id",
        "tenant_id",
        "session_id",
        "service.name",
        "model",
        "provider",
    }
)


def filter_span_attributes_content_free(attributes: Any) -> dict[str, Any]:
    """Keep only numeric/bool values and allowlisted identifier strings (drop free-form/query text)."""
    if not attributes or not hasattr(attributes, "items"):
        return {}
    kept: dict[str, Any] = {}
    for key, value in attributes.items():
        if isinstance(value, (bool, int, float)):
            kept[key] = value
        elif isinstance(value, str) and key in CONTENT_FREE_ATTRIBUTE_ALLOWLIST:
            # Strip any query string that might accidentally appear in a route/identifier.
            kept[key] = value.split("?", 1)[0]
    return kept


class _ContentFreeStatus:
    """Status proxy exposing status_code while dropping free-form error descriptions."""

    def __init__(self, status: Any) -> None:
        self.status_code = getattr(status, "status_code", None)
        self.description = ""


class _ContentFreeSpan:
    """ReadableSpan-compatible proxy omitting events, links, status descriptions, and non-allowlisted strings."""

    def __init__(self, span: Any) -> None:
        self._span = span
        self.name = getattr(span, "name", "")
        self.context = getattr(span, "context", None)
        self.parent = getattr(span, "parent", None)
        self.kind = getattr(span, "kind", None)
        self.start_time = getattr(span, "start_time", None)
        self.end_time = getattr(span, "end_time", None)
        self.resource = getattr(span, "resource", None)
        self.instrumentation_scope = getattr(span, "instrumentation_scope", None)
        self.attributes = filter_span_attributes_content_free(getattr(span, "attributes", None))
        self.events = ()
        self.links = ()
        self.dropped_attributes = int(getattr(span, "dropped_attributes", 0) or 0)
        self.dropped_events = int(getattr(span, "dropped_events", 0) or 0)
        self.dropped_links = int(getattr(span, "dropped_links", 0) or 0)
        raw_status = getattr(span, "status", None)
        self.status = _ContentFreeStatus(raw_status) if raw_status is not None else None

    @property
    def instrumentation_info(self) -> Any:
        return getattr(self._span, "instrumentation_info", None)

    def get_span_context(self) -> Any:
        if hasattr(self._span, "get_span_context"):
            return self._span.get_span_context()
        return self.context

    def to_json(self, indent: int = 4) -> str:
        payload = {
            "name": self.name,
            "start_time": self.start_time,
            "end_time": self.end_time,
            "status_code": str(self.status.status_code),
            "attributes": self.attributes,
            "events": [],
        }
        return json.dumps(payload, indent=indent)


class ContentFreeSpanExporter(_SpanExporterBase):
    """Wrap any SpanExporter to export trace structure only (Issue #7618)."""

    def __init__(self, inner: Any) -> None:
        if SpanExporter is not None:
            super().__init__()
        self._inner = inner

    def export(self, spans: Any) -> Any:
        if not spans:
            return SpanExportResult.SUCCESS if SpanExportResult is not None else True
        sanitized = [_ContentFreeSpan(span) for span in spans]
        return self._inner.export(sanitized)

    def shutdown(self, *args: Any, **kwargs: Any) -> None:
        if hasattr(self._inner, "shutdown"):
            self._inner.shutdown(*args, **kwargs)

    def force_flush(self, timeout_millis: int = 30000) -> bool:
        if hasattr(self._inner, "force_flush"):
            return bool(self._inner.force_flush(timeout_millis=timeout_millis))
        return True


class LocalJsonlSpanExporter(_SpanExporterBase):
    """OpenTelemetry span exporter that writes OTLP JSON batches to a local JSONL file.

    Each exported batch is encoded as one JSON line using the protobuf JSON
    representation of ``ExportTraceServiceRequest``. The file is rotated by
    size and is intended for offline support/debug upload.
    """

    def __init__(
        self,
        path: str,
        *,
        rotation_mb: int = 40,
        backup_count: int = 2,
    ) -> None:
        if (
            SpanExporter is None
            or SpanExportResult is None
            or MessageToDict is None
            or encode_spans is None
        ):
            raise ImportError("OpenTelemetry trace exporter dependencies are not available")
        super().__init__()
        self._path = Path(os.path.expandvars(os.path.expanduser(path)))
        self._max_bytes = int(rotation_mb) * 1024 * 1024
        self._backup_count = int(backup_count)
        self._lock = threading.RLock()
        self._shutdown = False

        self._path.parent.mkdir(parents=True, exist_ok=True)
        # Validate writability during initialization so configuration errors
        # are surfaced once and tracing can fail open.
        with self._path.open("a", encoding="utf-8"):
            pass

    def export(self, spans: Any) -> Any:
        if self._shutdown:
            return SpanExportResult.FAILURE
        if not spans:
            return SpanExportResult.SUCCESS

        try:
            request = encode_spans(spans)
            payload = MessageToDict(
                request,
                preserving_proto_field_name=False,
                always_print_fields_with_no_presence=False,
            )
            line = json.dumps(payload, ensure_ascii=False, separators=(",", ":")) + "\n"
            encoded_size = len(line.encode("utf-8"))
            with self._lock:
                self._rotate_if_needed(encoded_size)
                with self._path.open("a", encoding="utf-8") as fp:
                    fp.write(line)
            return SpanExportResult.SUCCESS
        except Exception:
            _log_trace_internal_failure("[TRACER] failed to export local JSONL spans")
            return SpanExportResult.FAILURE

    def shutdown(self, *args: Any, **kwargs: Any) -> None:
        self._shutdown = True

    def force_flush(self, timeout_millis: int = 30000) -> bool:
        return True

    def _rotate_if_needed(self, incoming_bytes: int) -> None:
        if self._max_bytes <= 0 or not self._path.exists():
            return
        try:
            if self._path.stat().st_size + incoming_bytes <= self._max_bytes:
                return
        except OSError:
            return

        if self._backup_count <= 0:
            try:
                self._path.unlink()
            except FileNotFoundError:
                pass
            return

        for index in range(self._backup_count, 0, -1):
            src = self._path.with_name(f"{self._path.name}.{index}")
            if index == self._backup_count:
                try:
                    src.unlink()
                except FileNotFoundError:
                    pass
                continue
            dst = self._path.with_name(f"{self._path.name}.{index + 1}")
            try:
                src.replace(dst)
            except FileNotFoundError:
                pass

        try:
            self._path.replace(self._path.with_name(f"{self._path.name}.1"))
        except FileNotFoundError:
            pass


class TraceIdLoggingFilter(logging.Filter):
    """日志过滤器：注入 TraceID"""

    def filter(self, record):
        trace_id = get_trace_id()
        record.trace_id = trace_id
        if trace_id:
            record.trace_id = trace_id
        return True


def _setup_logging():
    """Correlation fields are injected by the common logger adapter."""
    global _trace_id_filter_added
    _trace_id_filter_added = True


def init_tracer_from_server_config(server_config: Any) -> Any:
    """Initialize tracer from server.observability.traces config.

    Args:
        server_config: The server configuration containing observability settings.

    Returns:
        The initialized tracer, or None if initialization failed or disabled.
    """
    try:
        trace_cfg = server_config.observability.traces
        if not trace_cfg.enabled:
            _get_logger().info("[TRACER] disabled in server.observability.traces")
            return None

        if trace_cfg.protocol.lower() != "local" and not trace_cfg.endpoint:
            _get_logger().info("[TRACER] server.observability.traces.endpoint not configured")
            return None

        return init_tracer(
            endpoint=trace_cfg.endpoint,
            service_name=trace_cfg.service_name,
            protocol=trace_cfg.protocol,
            insecure=trace_cfg.tls.insecure,
            headers=trace_cfg.headers,
            enabled=trace_cfg.enabled,
            local_path=trace_cfg.local_path,
            local_rotation_mb=trace_cfg.local_rotation_mb,
            local_backup_count=trace_cfg.local_backup_count,
            capture_content=bool(getattr(trace_cfg, "capture_content", True)),
        )
    except Exception as e:
        _get_logger().info(
            "tracer initialization failed; continuing without traces error_type=%s degraded=true",
            type(e).__name__,
            extra={"degraded": True},
        )
        return None


def _init_asyncio_instrumentation() -> None:
    """Initialize asyncio instrumentation to create child spans for create_task."""
    try:
        from opentelemetry.instrumentation.asyncio import AsyncioInstrumentor

        AsyncioInstrumentor().instrument()
        _get_logger().debug("[TRACER] initialized AsyncioInstrumentor")
    except ImportError:
        _get_logger().info("[TRACER] opentelemetry-instrumentation-asyncio not installed")
    except Exception as e:
        _get_logger().info(
            "asyncio instrumentation unavailable error_type=%s degraded=true",
            type(e).__name__,
            extra={"degraded": True},
        )


def init_tracer(
    endpoint: str,
    service_name: str,
    protocol: str = "grpc",
    insecure: bool = False,
    headers: Optional[dict[str, str]] = None,
    enabled: bool = True,
    local_path: str = "~/.openviking/logs/traces.jsonl",
    local_rotation_mb: int = 40,
    local_backup_count: int = 2,
    capture_content: bool = True,
) -> Any:
    """Initialize the OpenTelemetry tracer.

    Args:
        endpoint: OTLP endpoint
        service_name: Service name for tracing
        protocol: OTLP protocol ("grpc" or "http")
        insecure: For OTLP/gRPC only. When True, use plaintext instead of TLS.
        headers: Additional OTLP exporter headers for vendor-specific auth.
        enabled: Whether to enable tracing
        local_path: JSONL file path when protocol is "local".
        local_rotation_mb: Maximum size in MB before rotating local JSONL file.
        local_backup_count: Number of rotated local JSONL files to keep.
        capture_content: When False, export trace structure only without free-form content.

    Returns:
        The initialized tracer, or None if initialization failed
    """
    global _otel_tracer, _propagator

    if not enabled:
        _get_logger().info("[TRACER] disabled by config")
        return None

    if otel_trace is None or TracerProvider is None or Resource is None:
        _get_logger().info(
            "OpenTelemetry not installed. Install with: uv pip install opentelemetry-api "
            "opentelemetry-sdk opentelemetry-exporter-otlpprotogrpc"
        )
        return None

    try:
        normalized_headers = {str(key): str(value) for key, value in (headers or {}).items()}
        resource_attributes = {
            "service.name": service_name,
        }
        resource = Resource.create(resource_attributes)

        protocol = protocol.lower()
        if protocol == "grpc":
            if OTLPGrpcSpanExporter is None:
                raise ImportError("gRPC OTLP trace exporter not available")
            try:
                trace_exporter = OTLPGrpcSpanExporter(
                    endpoint=endpoint,
                    insecure=insecure,
                    headers=normalized_headers,
                )
            except TypeError:
                trace_exporter = OTLPGrpcSpanExporter(
                    endpoint=endpoint,
                    headers=normalized_headers,
                )
        elif protocol == "http":
            if OTLPHttpSpanExporter is None:
                raise ImportError("HTTP OTLP trace exporter not available")
            if not endpoint.startswith("http://") and not endpoint.startswith("https://"):
                raise ValueError(
                    "OTLP/HTTP trace endpoint must include scheme, e.g. 'http://localhost:4318/v1/traces'"
                )
            trace_exporter = OTLPHttpSpanExporter(
                endpoint=endpoint,
                headers=normalized_headers,
            )
        elif protocol == "local":
            trace_exporter = LocalJsonlSpanExporter(
                local_path,
                rotation_mb=local_rotation_mb,
                backup_count=local_backup_count,
            )
        else:
            raise ValueError(f"Unsupported trace protocol: {protocol}")

        if not capture_content:
            trace_exporter = ContentFreeSpanExporter(trace_exporter)

        trace_provider = TracerProvider(resource=resource)
        trace_provider.add_span_processor(
            BatchSpanProcessor(
                trace_exporter,
                max_export_batch_size=50,
                schedule_delay_millis=1000,
                export_timeout_millis=60000,
            )
        )
        otel_trace.set_tracer_provider(trace_provider)

        _otel_tracer = otel_trace.get_tracer(service_name)
        _propagator = TraceContextTextMapPropagator()

        # Setup logging with trace_id
        _setup_logging()

        # Initialize asyncio instrumentation to create child spans for create_task
        _init_asyncio_instrumentation()

        _get_logger().info("tracer initialized")
        return _otel_tracer

    except Exception as e:
        _get_logger().info(
            "tracer initialization failed error_type=%s degraded=true",
            type(e).__name__,
            extra={"degraded": True},
        )
        return None


def get_tracer() -> Any:
    """Get the current tracer instance."""
    return _otel_tracer


def is_enabled() -> bool:
    """Check if tracer is enabled."""
    return _otel_tracer is not None


def get_trace_id() -> str:
    """Get the current trace ID as a hex string.

    Returns:
        The trace ID in hex format, or empty string if no active span
    """
    if _otel_tracer is None:
        return ""

    try:
        current_span = otel_trace.get_current_span()
        if current_span is not None and hasattr(current_span, "context"):
            trace_id = "{:032x}".format(current_span.context.trace_id)
            return trace_id
    except Exception:
        _log_trace_internal_failure("[TRACER] failed to resolve current trace id")
    return ""


def to_trace_info() -> str:
    """Inject current trace context into a JSON string.

    Returns:
        JSON string with trace context, or empty JSON object if no active span
    """
    if _otel_tracer is None:
        return "{}"

    carrier = {}
    inject(carrier)
    return json.dumps(carrier)


def from_trace_info(trace_info: str) -> Optional[Any]:
    """Extract trace context from a JSON string.

    Args:
        trace_info: JSON string with trace context

    Returns:
        The extracted context, or None if extraction failed
    """
    if _otel_tracer is None or not trace_info:
        return None

    try:
        carrier = json.loads(trace_info)
        context = extract(carrier)
        return context
    except Exception as e:
        _get_logger().info("trace context unavailable error_type=%s", type(e).__name__)
        return None


@contextmanager
def start_current_span(name: str, *, trace_id: Optional[str] = None):
    """Start a span as the current context for an explicit code block."""

    with tracer.start_as_current_span(name=name, trace_id=trace_id) as span:
        yield span


def start_span(
    name: str,
    trace_id: Optional[str] = None,
) -> Any:
    """Start a new span.

    Args:
        name: Span name
        trace_id: Optional trace ID to continue from

    Returns:
        A context manager for the span
    """
    return tracer.start_as_current_span(name=name, trace_id=trace_id)


def set_attribute(key: str, value: Any) -> None:
    """Set an attribute on the current span."""
    tracer.set(key, value)


def add_event(name: str) -> None:
    """Add an event to the current span."""
    tracer.info(name)


def record_exception(exception: Exception) -> None:
    """Record an exception on the current span."""
    tracer.error(str(exception), e=exception, console=False)


class tracer:
    """Decorator class for tracing functions.

    Usage:
        @tracer("my_function")
        async def my_function():
            ...

        @tracer("my_function", ignore_result=False)
        def sync_function():
            ...

        @tracer("new_trace", is_new_trace=True)
        def new_trace_function():
            ...
    """

    def __init__(
        self,
        name: Optional[str] = None,
        ignore_result: bool = True,
        ignore_args: bool = True,
        is_new_trace: bool = False,
    ):
        """Initialize the tracer decorator.

        Args:
            name: Custom name for the span (defaults to function name)
            ignore_result: Whether to ignore the function result in the span
            ignore_args: Whether to ignore function arguments, or list of arg names to include
            is_new_trace: Whether to create a new trace (vs continue existing)
        """
        # 忽略结果
        self.ignore_result = ignore_result
        self.ignore_args = ignore_args

        # 需要忽略的参数
        if ignore_args is True:
            self.arg_trace_checker = lambda name: False
        elif ignore_args is False:
            self.arg_trace_checker = lambda name: True
        else:
            self.arg_trace_checker = lambda name: name not in ignore_args

        self.name = name
        self.is_new_trace = is_new_trace

    def __call__(self, func: Callable) -> Callable:
        """Decorator to trace a function."""
        context = Context() if self.is_new_trace else None

        if inspect.iscoroutinefunction(func):

            @functools.wraps(func)
            async def async_wrapper(*args, **kwargs):
                if _otel_tracer is None:
                    return await func(*args, **kwargs)

                span_name = self.name or f"{func.__module__}.{func.__name__}"
                with self.start_as_current_span(name=span_name, context=context) as span:
                    try:
                        # 记录输入参数
                        if not self.ignore_args and args:
                            self.set("total", len(args))
                        func_kwargs = {k: v for k, v in kwargs.items() if self.arg_trace_checker(k)}
                        if len(func_kwargs) > 0:
                            self.set("total", len(func_kwargs))

                        result = await func(*args, **kwargs)

                        if result is not None and not self.ignore_result:
                            self.info("function result available")

                        return result
                    except Exception as e:
                        span.add_event("exception", attributes={"exception.type": type(e).__name__})
                        span.set_status(Status(StatusCode.ERROR))
                        raise

            return async_wrapper
        else:

            @functools.wraps(func)
            def sync_wrapper(*args, **kwargs):
                if _otel_tracer is None:
                    return func(*args, **kwargs)

                span_name = self.name or f"{func.__module__}.{func.__name__}"
                with self.start_as_current_span(name=span_name, context=context) as span:
                    try:
                        # 记录输入参数
                        if not self.ignore_args and args:
                            self.set("total", len(args))
                        func_kwargs = {k: v for k, v in kwargs.items() if self.arg_trace_checker(k)}
                        if len(func_kwargs) > 0:
                            self.set("total", len(func_kwargs))

                        result = func(*args, **kwargs)

                        if result is not None and not self.ignore_result:
                            self.info("function result available")

                        return result
                    except Exception as e:
                        span.add_event("exception", attributes={"exception.type": type(e).__name__})
                        span.set_status(Status(StatusCode.ERROR))
                        raise

            return sync_wrapper

    @classmethod
    def start_as_current_span(cls, name: str, context=None, trace_id=None):
        """Start a new span as current context."""
        if _otel_tracer is None:
            return _DummySpanContext()

        try:
            if trace_id is not None:
                carrier = {"traceparent": f"00-{trace_id}-{format(1, '016x')}-01"}
                input_context = extract(carrier=carrier)
            elif context is not None:
                input_context = context
            else:
                input_context = None

            return _otel_tracer.start_as_current_span(
                name=name,
                context=input_context,
                record_exception=False,
                set_status_on_exception=False,
            )
        except Exception as e:
            _get_logger().info("trace span unavailable error_type=%s", type(e).__name__)
            return _DummySpanContext()

    @staticmethod
    def get_trace_id() -> str:
        """Get the current trace ID as a hex string."""
        return get_trace_id()

    @staticmethod
    def is_enabled() -> bool:
        """Check if tracer is enabled."""
        return is_enabled()

    @staticmethod
    def set(key: str, value: Any) -> None:
        """Set an attribute on the current span."""
        if _otel_tracer is None:
            return

        try:
            current_span = otel_trace.get_current_span()
            if current_span:
                # 检查 span 是否已结束
                if hasattr(current_span, "end_time") and current_span.end_time:
                    return  # span 已结束，不设置 attribute
                for field, safe_value in safe_log_fields({key: value}).items():
                    if safe_value is not None:
                        current_span.set_attribute(field, safe_value)
        except Exception:
            _log_trace_internal_failure("trace attribute unavailable")

    @staticmethod
    def info(line: str, console: bool = False) -> None:
        """Add an event to the current span."""
        if console:
            _get_logger().debug("trace event target_id=%s", short_hash(line))
        if _otel_tracer is None:
            return

        try:
            current_span = otel_trace.get_current_span()
            if current_span:
                # 检查 span 是否已结束
                if hasattr(current_span, "end_time") and current_span.end_time:
                    return  # span 已结束，不添加 event
                current_span.add_event("tracer.info", attributes={"target_id": short_hash(line)})
        except Exception:
            _log_trace_internal_failure("trace event unavailable")

    @staticmethod
    def info_span(line: str, console: bool = False) -> None:
        """Create a new span with the given name."""
        if console:
            _get_logger().debug("trace event target_id=%s", short_hash(line))
        if _otel_tracer is None:
            return
        with tracer.start_as_current_span(name="tracer.info_span"):
            pass

    @staticmethod
    def error(line: str, e: Optional[Exception] = None, console: bool = True) -> None:
        """Record an error on the current span."""
        if console:
            if e is not None:
                _get_logger().error(
                    "traced operation failed error_type=%s",
                    type(e).__name__,
                    extra={"error_type": type(e).__name__},
                )
            else:
                _get_logger().error("traced operation failed")
        if _otel_tracer is None:
            return

        try:
            current_span = otel_trace.get_current_span()
            if current_span:
                # 检查 span 是否已结束
                if hasattr(current_span, "end_time") and current_span.end_time:
                    return  # span 已结束，不记录 error
                if e is not None:
                    current_span.set_status(Status(StatusCode.ERROR))
                    current_span.add_event(
                        "exception", attributes={"exception.type": type(e).__name__}
                    )
                else:
                    current_span.set_status(Status(StatusCode.ERROR))
                    current_span.add_event(
                        "tracer.info", attributes={"target_id": short_hash(line)}
                    )
        except Exception:
            _log_trace_internal_failure("[TRACER] failed to record span error")


class _DummySpanContext:
    """Dummy context manager for when tracer is not enabled."""

    def __enter__(self):
        return self

    def __exit__(self, *args):
        pass

    def __aenter__(self):
        return self

    def __aexit__(self, *args):
        pass

    def set_attribute(self, key: str, value: Any):
        pass

    def add_event(self, name: str):
        pass

    def record_exception(self, exception: Exception):
        pass

    def set_status(self, status: Any):
        pass


# Keep trace_func as alias for backwards compatibility
trace_func = tracer


def trace(name: str):
    """Simple decorator to trace a function with a given name.

    Usage:
        @tracer.trace("my_function")
        async def my_function():
            ...
    """
    return tracer(name=name)
