# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Task/Work storage contract, shared result types, and semantic helpers."""

from __future__ import annotations

from copy import deepcopy
from dataclasses import dataclass, field
from enum import Enum
from typing import Any, Collection, Dict, List, Optional, Protocol, Sequence

from openviking.service.task.domain import (
    TERMINAL_TASK_STATUSES,
    DeletedTask,
    DeleteExpiredResult,
    TaskPatch,
    TaskRecord,
    TaskRetentionPolicy,
    TaskStatus,
    WorkRecord,
    WorkRecoveryMode,
    WorkState,
    WorkSummary,
)

SYSTEM_TASK_ACCOUNT_ID = "_system"
SYSTEM_TASK_USER_ID = "root"
TaskStatsSnapshot = Dict[str, Dict[str, int]]
QueueWorkCounts = Dict[str, Dict[str, int]]


class WorkRegistration(str, Enum):
    CREATED = "created"
    EXISTING = "existing"
    REJECTED = "rejected"

    def __bool__(self) -> bool:
        return self is not WorkRegistration.REJECTED


class StoreOperationOutcome(str, Enum):
    APPLIED = "applied"
    NOOP = "noop"
    REJECTED = "rejected"


class StoreOperationCode(str, Enum):
    OK = "ok"
    NOT_FOUND = "not_found"
    ACTIVE_TASK = "active_task"
    ALREADY_TERMINAL = "already_terminal"
    ALREADY_CANCELLED = "already_cancelled"
    INVALID_STATE = "invalid_state"
    NOT_CANCELLABLE = "not_cancellable"
    OPEN_WORK = "open_work"
    WORK_NOT_OPEN = "work_not_open"
    DUPLICATE = "duplicate"


@dataclass(frozen=True)
class StoreOperationResult:
    outcome: StoreOperationOutcome
    code: StoreOperationCode = StoreOperationCode.OK
    message: Optional[str] = None
    # Set only when this mutation persisted a transition to Task terminal state.
    terminal_task: Optional[TaskRecord] = None

    @property
    def accepted(self) -> bool:
        return self.outcome is not StoreOperationOutcome.REJECTED

    @property
    def is_applied(self) -> bool:
        return self.outcome is StoreOperationOutcome.APPLIED

    @classmethod
    def applied(
        cls,
        code: StoreOperationCode = StoreOperationCode.OK,
        *,
        terminal_task: Optional[TaskRecord] = None,
    ) -> "StoreOperationResult":
        return cls(StoreOperationOutcome.APPLIED, code, terminal_task=terminal_task)

    @classmethod
    def noop(
        cls,
        code: StoreOperationCode = StoreOperationCode.OK,
        message: Optional[str] = None,
    ) -> "StoreOperationResult":
        return cls(StoreOperationOutcome.NOOP, code, message)

    @classmethod
    def rejected(
        cls,
        code: StoreOperationCode,
        message: Optional[str] = None,
    ) -> "StoreOperationResult":
        return cls(StoreOperationOutcome.REJECTED, code, message)


@dataclass(frozen=True)
class TaskCreationResult:
    """The stored Task and whether this call inserted it."""

    task: TaskRecord
    created: bool


@dataclass(frozen=True)
class TaskDeletionBlocker:
    task_id: str
    account_id: str
    user_id: str
    task_type: str
    code: StoreOperationCode
    message: str


@dataclass(frozen=True)
class DeleteTasksResult:
    deleted: tuple[DeletedTask, ...] = ()
    result: StoreOperationResult = field(default_factory=StoreOperationResult.applied)
    blockers: tuple[TaskDeletionBlocker, ...] = ()

    @property
    def accepted(self) -> bool:
        return self.result.accepted


class TaskAlreadyActive(RuntimeError):
    def __init__(self, task_type: str, resource_id: Optional[str]) -> None:
        self.task_type = task_type
        self.resource_id = resource_id
        super().__init__(f"An active {task_type} task already exists for {resource_id}")


class TaskWorkStore(Protocol):
    """Atomic semantic operations required by TaskTracker.

    Implementations own transaction and revision details. Callers never replace
    a complete Task/Work aggregate or perform compare-and-set retries.
    """

    @property
    def work_recovery_mode(self) -> WorkRecoveryMode: ...

    async def create(
        self, task: TaskRecord, *, reject_if_active: bool = False
    ) -> TaskCreationResult: ...

    async def withdraw_unaccepted(
        self, task_id: str, *, account_id: str, user_id: str
    ) -> StoreOperationResult:
        """Atomically delete an initial pending Task only while it has no Work.

        Reject Tasks with execution progress or any retained Work, including
        closed Work. Serialize this decision with Task and Work mutations.
        """
        ...

    async def get_task(
        self,
        task_id: str,
        *,
        account_id: Optional[str] = None,
        user_id: Optional[str] = None,
    ) -> Optional[TaskRecord]: ...

    async def get_durable_task(
        self, task_id: str, *, account_id: str, user_id: str
    ) -> Optional[TaskRecord]:
        """Read one owner's persisted Task, including private state, bypassing local caches.

        Return None if the Task is absent. Storage and decoding errors propagate.
        """
        ...

    async def get_task_with_events(
        self,
        task_id: str,
        *,
        account_id: Optional[str] = None,
        user_id: Optional[str] = None,
    ) -> Optional[TaskRecord]: ...

    async def list(
        self,
        account_id: Optional[str] = None,
        *,
        user_id: Optional[str] = None,
        task_type: Optional[str] = None,
        status: Optional[str] = None,
        resource_id: Optional[str] = None,
        limit: Optional[int] = None,
        before: tuple[float, str] | None = None,
        include_internal: bool = True,
        q: Optional[str] = None,
        statuses: Optional[Collection[str]] = None,
        watch_task_id: Optional[str] = None,
    ) -> List[TaskRecord]: ...

    async def count_task_outcomes(
        self,
        *,
        since: float,
        until: float,
        owner: tuple[str, str] | None,
        task_type: str | None,
        exclude_task_types: Collection[str],
    ) -> tuple[int, int]:
        """Return completed and failed counts for the inclusive update-time window.

        Exclude internal tasks. A missing owner means the ROOT summary scope.
        """
        ...

    async def list_durable(
        self, account_id: str, *, task_type: Optional[str] = None
    ) -> List[TaskRecord]:
        """Read shared task records without a process-local cache for resource admission."""
        ...

    async def delete_tasks(
        self,
        task_id: Optional[str] = None,
        *,
        account_id: str,
        user_id: Optional[str] = None,
        allow_active_types: Collection[str] = (),
    ) -> DeleteTasksResult: ...

    async def delete_expired(
        self, policy: TaskRetentionPolicy, *, now: float, limit: int
    ) -> DeleteExpiredResult: ...

    def snapshot_task_stats(self) -> TaskStatsSnapshot: ...

    async def start_task(
        self,
        task_id: str,
        *,
        stage: Optional[str],
        account_id: Optional[str],
        user_id: Optional[str],
    ) -> StoreOperationResult: ...

    async def patch_task(
        self,
        task_id: str,
        patch: TaskPatch,
        *,
        account_id: str,
        user_id: str,
    ) -> StoreOperationResult: ...

    async def record_event(
        self,
        task_id: str,
        kind: str,
        *,
        operation: Optional[str],
        account_id: str,
        user_id: str,
    ) -> StoreOperationResult: ...

    async def record_outcome(
        self,
        task_id: str,
        *,
        result: Optional[Dict[str, Any]],
        error: Optional[str],
        resource_id: Optional[str],
        cancelled: bool,
        account_id: Optional[str],
        user_id: Optional[str],
    ) -> StoreOperationResult: ...

    async def request_cancellation(
        self,
        task_id: str,
        *,
        cancellable_types: Collection[str],
        allow_terminal: bool,
        account_id: str,
        user_id: str,
    ) -> StoreOperationResult: ...

    async def add_work(
        self, work: WorkRecord, *, account_id: str, user_id: str
    ) -> StoreOperationResult: ...

    async def reconcile_delivery(
        self, work: WorkRecord, *, account_id: str, user_id: str
    ) -> StoreOperationResult: ...

    async def discard_work(
        self, task_id: str, work_id: str, *, account_id: str, user_id: str
    ) -> StoreOperationResult: ...

    async def get_work(
        self, task_id: str, work_id: str, *, account_id: str, user_id: str
    ) -> Optional[WorkRecord]: ...

    async def get_works(
        self,
        task_id: str,
        work_ids: Collection[str],
        *,
        account_id: Optional[str],
        user_id: Optional[str],
    ) -> Dict[str, WorkRecord]: ...

    async def start_work(
        self,
        task_id: str,
        work_id: str,
        *,
        account_id: str,
        user_id: str,
        queue_name: Optional[str] = None,
    ) -> StoreOperationResult: ...

    async def finish_work(
        self,
        task_id: str,
        work_id: str,
        state: WorkState,
        *,
        error: Optional[str],
        errors: Optional[Collection[Any]],
        context_count_delta: int,
        account_id: str,
        user_id: str,
        token_usage: Optional[list[dict]] = None,
    ) -> StoreOperationResult: ...

    async def requeue_work(
        self,
        task_id: str,
        work_id: str,
        *,
        delta: int,
        account_id: str,
        user_id: str,
    ) -> StoreOperationResult: ...

    async def record_work_error(
        self,
        task_id: str,
        work_id: str,
        error: str,
        *,
        account_id: str,
        user_id: str,
    ) -> StoreOperationResult: ...

    async def settle_work(
        self, task_id: str, work_id: str, *, account_id: str, user_id: str
    ) -> StoreOperationResult: ...

    async def has_open_work(
        self,
        task_id: Optional[str],
        *,
        exclude_work_id: Optional[str],
        account_id: Optional[str],
        user_id: Optional[str],
        exclude_inline: bool = False,
    ) -> bool: ...

    async def get_queue_work_counts(self, *, account_id: str) -> QueueWorkCounts:
        """Count pending/running non-Inline Work by queue across an account's users."""

    async def summarize_works(
        self,
        task_id: str,
        *,
        work_ids: Optional[Collection[str]],
        account_id: Optional[str],
        user_id: Optional[str],
    ) -> WorkSummary: ...

    async def filter_cancellation_requested(
        self,
        task_ids: Collection[str],
        *,
        account_id: str,
        user_id: str,
    ) -> set[str]: ...

    async def get_task_statuses(
        self,
        items: Sequence[tuple[str, str, str]],
        *,
        bypass_cache: bool = False,
    ) -> dict[tuple[str, str, str], TaskStatus]:
        """Return existing task statuses without reading or updating local caches when bypassed."""
        ...


# Compatibility name for integrations that only annotate the constructor.
TaskStore = TaskWorkStore


def _can_withdraw_task(task: TaskRecord, *, has_work: bool) -> bool:
    return (
        task.status is TaskStatus.PENDING
        and not has_work
        and task.stage is None
        and task.result is None
        and task.error is None
        and task.processing_seconds is None
    )


def _deep_merge(target: Dict[str, Any], values: Dict[str, Any]) -> None:
    for key, value in values.items():
        if isinstance(value, dict) and isinstance(target.get(key), dict):
            _deep_merge(target[key], value)
        else:
            target[key] = value


def _apply_task_patch(task: TaskRecord, patch: TaskPatch) -> None:
    if "result" in patch.clear_fields:
        task.result = None
    elif patch.result is not None:
        task.result = deepcopy(patch.result)

    if "stage" in patch.clear_fields:
        task.stage = None
    elif patch.stage is not None:
        task.stage = patch.stage

    if "meta" in patch.clear_fields:
        task.meta = {}
    elif patch.meta is not None:
        _deep_merge(task.meta, deepcopy(patch.meta))

    if "auth" in patch.clear_fields:
        task.auth = {}
    elif patch.auth is not None:
        _deep_merge(task.auth, deepcopy(patch.auth))

    if patch.add_enqueue_complete_work_ids:
        completed = set(task.auth.get("enqueue_complete_work_ids") or ())
        completed.update(patch.add_enqueue_complete_work_ids)
        task.auth["enqueue_complete_work_ids"] = sorted(completed)


def _task_state_rejection(status: str, message: str) -> StoreOperationResult:
    """Map a rejected Task state to a result; callers decide which states they allow."""
    if status in (TaskStatus.CANCELLING.value, TaskStatus.CANCELLED.value):
        return StoreOperationResult.rejected(
            StoreOperationCode.ALREADY_CANCELLED,
            f"{message}: task is {status}",
        )
    if status in {item.value for item in TERMINAL_TASK_STATUSES}:
        return StoreOperationResult.rejected(
            StoreOperationCode.ALREADY_TERMINAL,
            f"{message}: task is already {status}",
        )
    return StoreOperationResult.rejected(
        StoreOperationCode.INVALID_STATE,
        f"{message}: task is {status}",
    )
