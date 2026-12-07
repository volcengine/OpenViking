"""Shared fixtures for the VikingBot suite."""

from pathlib import Path

import pytest


@pytest.fixture
def temp_dir(tmp_path: Path) -> Path:
    """Give each test its own pytest-managed directory."""
    return tmp_path
