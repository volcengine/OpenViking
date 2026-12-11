# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Invocation-local authority for writes made by a claimed Work."""

from contextlib import contextmanager
from contextvars import ContextVar
from dataclasses import dataclass
from typing import Generator

MAX_DELIVERY_GENERATION = (1 << 63) - 1


class StaleTaskExecution(RuntimeError):
    """The durable Work no longer belongs to this invocation."""


@dataclass(frozen=True)
class WorkExecution:
    task_id: str
    work_id: str
    account_id: str
    user_id: str
    expected_generation: int
    delivery_token: str

    def __post_init__(self) -> None:
        if (
            not all(
                (self.task_id, self.work_id, self.account_id, self.user_id, self.delivery_token)
            )
            or type(self.expected_generation) is not int
            or not 0 < self.expected_generation <= MAX_DELIVERY_GENERATION
        ):
            raise ValueError("Invalid Work execution identity")

    def verify(self, work) -> None:
        if (
            work is None
            or work.task_id != self.task_id
            or work.work_id != self.work_id
            or work.account_id != self.account_id
            or work.user_id != self.user_id
            or work.delivery_generation != self.expected_generation
            or work.delivery_token != self.delivery_token
        ):
            raise StaleTaskExecution("Work execution has been superseded")


_execution: ContextVar[WorkExecution | None] = ContextVar("task_work_execution", default=None)


def get_work_execution() -> WorkExecution | None:
    return _execution.get()


@contextmanager
def bind_work_execution(execution: WorkExecution | None) -> Generator[None, None, None]:
    token = _execution.set(execution)
    try:
        yield
    finally:
        _execution.reset(token)
