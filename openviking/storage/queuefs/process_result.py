# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""The outcome of one delivery, not the outcome of its owning business task."""

from dataclasses import dataclass
from enum import Enum
from typing import Any, Optional, Tuple, Union


class ProcessOutcome(str, Enum):
    SUCCESS = "success"
    FAILED = "failed"
    REQUEUED = "requeued"
    RETRY = "retry"
    CANCELLED = "cancelled"


@dataclass(frozen=True)
class ProcessResult:
    """A delivery outcome settled after middleware completes.

    REQUEUED means the handler already enqueued a replacement. Exceptions,
    including unhandled cancellation, leave the current delivery unacknowledged.
    RETRY returns the original message to pending without ACK or replacement.
    """

    outcome: ProcessOutcome
    value: Any = None
    error: Optional[str] = None
    errors: Optional[Tuple[Union[str, dict], ...]] = None
    retry_settlement: bool = False
    replacement_exists: bool = False

    def __post_init__(self) -> None:
        if not isinstance(self.outcome, ProcessOutcome):
            raise ValueError("outcome must be a ProcessOutcome")
        if self.outcome is ProcessOutcome.FAILED:
            if not isinstance(self.error, str):
                raise ValueError("failed results require an error string")
            if self.errors is not None and (
                not self.errors or not all(isinstance(value, (str, dict)) for value in self.errors)
            ):
                raise ValueError(
                    "failed result errors must be a non-empty tuple of strings or dicts"
                )
        elif self.error is not None or self.errors is not None:
            raise ValueError("only failed results may contain errors")

    @classmethod
    def success(cls, value: Any = None) -> "ProcessResult":
        return cls(ProcessOutcome.SUCCESS, value=value)

    @classmethod
    def failed(
        cls,
        error: str,
        *,
        errors: Optional[Tuple[str, ...]] = None,
    ) -> "ProcessResult":
        return cls(ProcessOutcome.FAILED, error=error, errors=errors)

    @classmethod
    def requeued(
        cls, *, retry_settlement: bool = False, replacement_exists: bool = False
    ) -> "ProcessResult":
        return cls(
            ProcessOutcome.REQUEUED,
            retry_settlement=retry_settlement,
            replacement_exists=replacement_exists,
        )

    @classmethod
    def retry(cls, *, retry_settlement: bool = False) -> "ProcessResult":
        return cls(ProcessOutcome.RETRY, retry_settlement=retry_settlement)

    @classmethod
    def cancelled(cls) -> "ProcessResult":
        return cls(ProcessOutcome.CANCELLED)
