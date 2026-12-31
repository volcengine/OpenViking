# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Operation-scoped ownership for resource processing, independent of Task creation."""

from collections.abc import Awaitable, Callable, Iterator
from contextlib import contextmanager
from contextvars import ContextVar
from functools import wraps
from inspect import signature
from typing import ParamSpec, TypeVar

_resource_account: ContextVar[str | None] = ContextVar("openviking_resource_account", default=None)
_P = ParamSpec("_P")
_R = TypeVar("_R")


def get_resource_account() -> str | None:
    return _resource_account.get()


@contextmanager
def bind_resource_account(account_id: str) -> Iterator[None]:
    """Inherit ownership in asyncio tasks/to_thread; restore it even on cancellation.

    Persisted work must rebind from its RequestContext at the processing entry.
    Raw threads/executors must use copy_context().run or enter with an explicit ctx.
    """
    token = _resource_account.set(account_id)
    try:
        yield
    finally:
        _resource_account.reset(token)


def resource_account_scope(operation: Callable[_P, Awaitable[_R]]) -> Callable[_P, Awaitable[_R]]:
    """Bind the authenticated ctx for the entire operation, including child parsers."""
    parameters = signature(operation)

    @wraps(operation)
    async def bound(*args: _P.args, **kwargs: _P.kwargs) -> _R:
        ctx = parameters.bind(*args, **kwargs).arguments["ctx"]
        with bind_resource_account(ctx.account_id):
            return await operation(*args, **kwargs)

    return bound
