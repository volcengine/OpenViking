"""Memory telemetry backend."""

from openviking.telemetry.operation import OperationTelemetry


class MemoryOperationTelemetry(OperationTelemetry):
    """In-process operation telemetry collector."""


__all__ = ["MemoryOperationTelemetry"]
