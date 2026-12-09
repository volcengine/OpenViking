# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

from asyncio import CancelledError, sleep
from contextvars import ContextVar
from typing import Awaitable, Callable, TypeVar
from uuid import NAMESPACE_URL, uuid5

from openviking.pyagfs.exceptions import (
    AGFSInvalidOperationError,
    AGFSInvalidPathError,
    AGFSNotFoundError,
    AGFSNotSupportedError,
    AGFSPermissionDeniedError,
)
from openviking.service.task_domain import TaskWorkRejected
from openviking.utils.model_retry import _compute_delay
from openviking_cli.utils import get_logger

logger = get_logger(__name__)
queue_retry_stopped: ContextVar[Callable[[], bool] | None] = ContextVar(
    "queue_retry_stopped", default=None
)
T = TypeVar("T")
_PERMANENT_QUEUE_ERRORS = (
    TaskWorkRejected,
    ValueError,
    TypeError,
    AttributeError,
    KeyError,
    FileNotFoundError,
    AGFSNotFoundError,
    AGFSInvalidOperationError,
    AGFSInvalidPathError,
    AGFSNotSupportedError,
    AGFSPermissionDeniedError,
)


def is_permanent_queue_error(error: BaseException) -> bool:
    from openviking.models.model_error import model_error_kind
    from openviking.utils.model_retry import is_retryable_api_error

    return isinstance(error, _PERMANENT_QUEUE_ERRORS) or bool(
        model_error_kind(error) and not is_retryable_api_error(error)
    )


def model_delivery_id(queue: str, logical_id: str, requeues: int):
    return uuid5(NAMESPACE_URL, f"openviking:{queue}:{logical_id}:rate-limit:{requeues}")


async def has_model_replacement(queue, message, *, generation: int | None = None) -> bool | None:
    generation = message.failure_requeue_count + 1 if generation is None else generation
    delivery_id = str(model_delivery_id(queue.name, message.id, generation))

    async def check():
        return (await queue.has_delivery(delivery_id),)

    (found,) = await retry_queue_io(check)
    return found


async def retry_queue_io(operation: Callable[[], Awaitable[T]]) -> T:
    """Hold the delivery until storage confirms the current stage."""
    attempt = 0
    stopped = queue_retry_stopped.get()
    while True:
        if attempt and stopped is not None and stopped():
            raise CancelledError("Queue worker stopped during settlement retry")
        try:
            receipt = await operation()
            if receipt:
                return receipt
        except _PERMANENT_QUEUE_ERRORS:
            raise
        except Exception as exc:
            logger.warning("Retrying queue settlement error_type=%s", type(exc).__name__)
        delay = _compute_delay(attempt, base_delay=0.5, max_delay=8.0, jitter=True)
        if stopped is None:
            await sleep(delay)
        else:
            # Shielded I/O may finish during shutdown, but backoff must not hold
            # a queue worker until storage comes back.
            while delay > 0 and not stopped():
                interval = min(delay, 0.25)
                await sleep(interval)
                delay -= interval
        attempt = min(attempt + 1, 4)
