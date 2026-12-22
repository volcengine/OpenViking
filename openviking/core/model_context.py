# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Business context for model calls. No exporter, configuration or I/O dependencies."""

from collections.abc import AsyncIterator, Iterator
from contextlib import asynccontextmanager, contextmanager
from contextvars import ContextVar
from typing import Literal

VLMPurpose = Literal[
    "resource_parse",
    "resource_summary",
    "session_summary",
    "memory_extract",
    "rule_compile",
    "search_query",
    "rollout",
]

# These bindings are internal to the executing code. A caller-supplied source
# label or a missing member is never evidence of a library system task.
_vlm_purpose: ContextVar[VLMPurpose | None] = ContextVar("execution_vlm_purpose", default=None)
_system_task: ContextVar[str | None] = ContextVar("execution_system_task", default=None)


@contextmanager
def bind_vlm_purpose(purpose: VLMPurpose) -> Iterator[None]:
    token = _vlm_purpose.set(purpose)
    try:
        yield
    finally:
        _vlm_purpose.reset(token)


@asynccontextmanager
async def vlm_operation(purpose: VLMPurpose) -> AsyncIterator[None]:
    """Declare the purpose once for an async operation, including all its retries."""
    with bind_vlm_purpose(purpose):
        yield


@contextmanager
def bind_system_task(task: str | None) -> Iterator[None]:
    token = _system_task.set(task)
    try:
        yield
    finally:
        _system_task.reset(token)


def current_vlm_purpose() -> VLMPurpose | None:
    return _vlm_purpose.get()


def current_system_task() -> str | None:
    return _system_task.get()
