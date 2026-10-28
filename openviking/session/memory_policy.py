# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Memory extraction policy for session commits."""

from __future__ import annotations

import warnings
from dataclasses import dataclass
from typing import Any, Optional

from openviking.session.memory.constants import (
    AGENT_EVOLUTION_MEMORY_TYPES,
    CASE_MEMORY_TYPE,
    DEFAULT_EXTRACT_MAX_ITERATIONS,
    EXPERIENCE_MEMORY_TYPE,
    TRAJECTORY_MEMORY_TYPE,
)
from openviking_cli.exceptions import InvalidArgumentError

_POLICY_KEYS = {
    "self",
    "peer",
    "memory_types",
    "working_memory",
    "extract_max_iterations",
    "extract_thinking",
    "trajectory_experience_thinking",
    "python_edit_mode",
}
_TARGET_KEYS = {"enabled"}
_TRUE_STRINGS = {"1", "true", "yes", "on"}
_FALSE_STRINGS = {"", "0", "false", "no", "off"}


def _memory_policy_shape_error(key: str) -> str:
    if key == "working_memory":
        return "memory_policy.working_memory must be an object"
    return "memory_policy target must be an object"


def _memory_policy_keys_error(key: str) -> str:
    if key == "working_memory":
        return "memory_policy.working_memory supports only: enabled"
    return "memory_policy target supports only: enabled"


def _parse_enabled(value: Any, *, key: str) -> bool:
    if isinstance(value, bool):
        return value

    warnings.warn(
        f"memory_policy.{key}.enabled should be a boolean; legacy coercion is deprecated",
        FutureWarning,
        stacklevel=3,
    )
    if isinstance(value, str):
        normalized = value.strip().casefold()
        if normalized in _TRUE_STRINGS:
            return True
        if normalized in _FALSE_STRINGS:
            return False

    # Preserve the permissive pre-v0.5 behavior for uncommon legacy values.
    # This avoids breaking persisted policy dictionaries while callers migrate
    # to genuine JSON booleans.
    return bool(value)


def _target_enabled(data: Any, *, default_enabled: bool, key: str = "target") -> bool:
    if data is None:
        return default_enabled
    if not isinstance(data, dict):
        raise InvalidArgumentError(_memory_policy_shape_error(key))
    extra_keys = set(data) - _TARGET_KEYS
    if extra_keys:
        raise InvalidArgumentError(_memory_policy_keys_error(key))
    if "enabled" not in data:
        return default_enabled
    return _parse_enabled(data["enabled"], key=key)


def _parse_memory_types(data: Any) -> Optional[set[str]]:
    if data is None:
        return None
    if not isinstance(data, list):
        raise InvalidArgumentError("memory_policy.memory_types must be a list")
    memory_types = set()
    for item in data:
        if not isinstance(item, str) or not item:
            raise InvalidArgumentError("memory_policy.memory_types must contain non-empty strings")
        memory_types.add(item)
    if EXPERIENCE_MEMORY_TYPE in memory_types:
        memory_types.update(AGENT_EVOLUTION_MEMORY_TYPES)
    elif TRAJECTORY_MEMORY_TYPE in memory_types:
        memory_types.add(CASE_MEMORY_TYPE)
    else:
        memory_types.difference_update(AGENT_EVOLUTION_MEMORY_TYPES)
    return memory_types


@dataclass
class MemoryPolicy:
    """Effective memory policy for one commit."""

    self_enabled: bool = True
    peer_enabled: bool = True
    memory_types: Optional[set[str]] = None
    working_memory_enabled: bool = True
    extract_max_iterations: int = DEFAULT_EXTRACT_MAX_ITERATIONS
    extract_thinking: bool = False
    trajectory_experience_thinking: bool | None = None
    python_edit_mode: str | None = None

    def __post_init__(self) -> None:
        if self.python_edit_mode is not None and self.python_edit_mode not in (
            "overwrite",
            "sed",
            "edit",
        ):
            raise InvalidArgumentError(
                "memory_policy.python_edit_mode must be overwrite, sed or edit"
            )
        if self.trajectory_experience_thinking is not None and not isinstance(
            self.trajectory_experience_thinking, bool
        ):
            raise InvalidArgumentError(
                "memory_policy.trajectory_experience_thinking must be a boolean"
            )
        if not isinstance(self.extract_thinking, bool):
            raise InvalidArgumentError("memory_policy.extract_thinking must be a boolean")
        if (
            isinstance(self.extract_max_iterations, bool)
            or not isinstance(self.extract_max_iterations, int)
            or self.extract_max_iterations < 1
        ):
            raise InvalidArgumentError(
                "memory_policy.extract_max_iterations must be a positive integer"
            )

    @classmethod
    def default(cls) -> "MemoryPolicy":
        return cls()

    @classmethod
    def from_dict(cls, data: Any) -> "MemoryPolicy":
        if data is None:
            return cls.default()
        if isinstance(data, MemoryPolicy):
            return data
        if not isinstance(data, dict):
            raise InvalidArgumentError("memory_policy must be an object")
        extra_keys = set(data) - _POLICY_KEYS
        if extra_keys:
            raise InvalidArgumentError(
                "memory_policy supports only: " + ", ".join(sorted(_POLICY_KEYS))
            )
        return cls(
            self_enabled=_target_enabled(data.get("self"), default_enabled=True, key="self"),
            peer_enabled=_target_enabled(data.get("peer"), default_enabled=True, key="peer"),
            memory_types=_parse_memory_types(data.get("memory_types")),
            working_memory_enabled=_target_enabled(
                data.get("working_memory"), default_enabled=True, key="working_memory"
            ),
            extract_max_iterations=data.get(
                "extract_max_iterations", DEFAULT_EXTRACT_MAX_ITERATIONS
            ),
            extract_thinking=data.get("extract_thinking", False),
            trajectory_experience_thinking=data.get("trajectory_experience_thinking"),
            python_edit_mode=data.get("python_edit_mode"),
        )

    def validate_memory_types(self, known_memory_types: set[str]) -> None:
        if self.memory_types is None:
            return
        unknown = self.memory_types - known_memory_types
        if unknown:
            raise InvalidArgumentError(
                "Unknown memory_policy.memory_types: " + ", ".join(sorted(unknown))
            )

    def to_dict(self) -> dict[str, Any]:
        data: dict[str, Any] = {
            "self": {"enabled": self.self_enabled},
            "peer": {"enabled": self.peer_enabled},
        }
        if not self.working_memory_enabled:
            data["working_memory"] = {"enabled": False}
        if self.extract_max_iterations != DEFAULT_EXTRACT_MAX_ITERATIONS:
            data["extract_max_iterations"] = self.extract_max_iterations
        if self.python_edit_mode is not None:
            data["python_edit_mode"] = self.python_edit_mode
        if self.trajectory_experience_thinking is not None:
            data["trajectory_experience_thinking"] = self.trajectory_experience_thinking
        if self.extract_thinking:
            data["extract_thinking"] = True
        if self.memory_types is not None:
            data["memory_types"] = sorted(self.memory_types)
        return data
