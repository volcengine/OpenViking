"""Agent Evolution runtime configuration."""

from pydantic import BaseModel

from .runtime_field import RuntimeField


class AgentEvolutionConfig(BaseModel):
    """Agent Evolution switch shared by cluster and account configuration."""

    enabled: bool = RuntimeField(default=False)
