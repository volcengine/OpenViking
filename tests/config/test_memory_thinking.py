from __future__ import annotations

import pytest

from openviking_cli.utils.config.memory_config import MemoryConfig


def test_trajectory_experience_thinking_defaults_to_enabled():
    assert MemoryConfig().trajectory_experience_thinking is True
    assert MemoryConfig.from_dict({}).trajectory_experience_thinking is True


@pytest.mark.parametrize("thinking", [False, True])
def test_trajectory_experience_thinking_round_trips_explicit_override(thinking):
    config = MemoryConfig.from_dict({"trajectory_experience_thinking": thinking})
    assert config.trajectory_experience_thinking is thinking
    assert MemoryConfig.from_dict(config.to_dict()).trajectory_experience_thinking is thinking
