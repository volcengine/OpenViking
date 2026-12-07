from pydantic import BaseModel, Field

from .config_utils import DEFAULT_SERVICE_NAME


class TracerConfig(BaseModel):
    """OpenTelemetry tracer configuration."""

    enabled: bool = Field(default=False, description="Enable OpenTelemetry tracing")
    endpoint: str = Field(default="", description="OTLP gRPC endpoint")
    service_name: str = Field(default=DEFAULT_SERVICE_NAME, description="Service name for tracing")
    topic: str = Field(default="", description="Trace topic")
    ak: str = Field(default="", description="Access key")
    sk: str = Field(default="", description="Secret key")


class TelemetryConfig(BaseModel):
    """Telemetry configuration including tracer."""

    tracer: TracerConfig = Field(
        default_factory=lambda: TracerConfig(), description="OpenTelemetry tracer configuration"
    )
