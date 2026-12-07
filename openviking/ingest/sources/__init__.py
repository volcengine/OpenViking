"""Harness log-source adapters. Importing this package registers all built-ins."""

# Import for side effects: each module's @register_source populates SOURCE_REGISTRY.
from openviking.ingest.sources import (  # noqa: F401
    claude_code,
    codex,
    cursor,
    hermes,
    mimo,
    openclaw,
    opencode,
    workbuddy,
)

__all__ = [
    "claude_code",
    "codex",
    "cursor",
    "hermes",
    "mimo",
    "opencode",
    "openclaw",
    "workbuddy",
]
