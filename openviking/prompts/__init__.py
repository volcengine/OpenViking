"""Prompt template management for OpenViking."""

from .manager import get_llm_config, get_manager, render_prompt

__all__ = ["render_prompt", "get_llm_config", "get_manager"]
