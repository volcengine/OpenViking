# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Persistence contract for fault-local index repair, independent of TaskStore."""

from __future__ import annotations

import hashlib
import json
from dataclasses import dataclass, field
from enum import Enum
from typing import Any, Protocol


class RepairStatus(str, Enum):
    PENDING = "pending"
    INFLIGHT = "inflight"
    RETRY_WAIT = "retry_wait"
    BLOCKED = "blocked"
    OBSOLETE = "obsolete"


class RepairUpdate(str, Enum):
    APPLIED = "applied"
    CONFLICT = "conflict"
    NOT_FOUND = "not_found"


@dataclass(frozen=True)
class RepairRequirement:
    account_id: str
    owner_space: str
    uri: str
    stage: str
    artifact_unit: str
    event_id: str
    snapshot: dict[str, Any]
    reason: str = "unavailable"
    status: RepairStatus = RepairStatus.PENDING

    def __post_init__(self) -> None:
        for name in ("account_id", "uri", "artifact_unit", "event_id"):
            if not isinstance(getattr(self, name), str) or not getattr(self, name):
                raise ValueError(f"Repair {name} must be a nonempty string")
        if not isinstance(self.owner_space, str):
            raise ValueError("Repair owner_space must be a string; global namespaces use empty")
        if self.stage not in {"embedding", "semantic_file", "semantic_directory"}:
            raise ValueError("Unsupported repair stage")
        if self.status not in {RepairStatus.PENDING, RepairStatus.BLOCKED}:
            raise ValueError("A new requirement must be pending or blocked")

    def identity(self, service_name: str) -> str:
        values = [
            service_name,
            self.account_id,
            self.owner_space,
            self.uri,
            self.stage,
            self.artifact_unit,
        ]
        return hashlib.sha256(json.dumps(values, ensure_ascii=False).encode()).hexdigest()


@dataclass(frozen=True)
class RepairItem:
    repair_id: str
    service_name: str
    account_id: str
    owner_space: str
    uri: str
    stage: str
    artifact_unit: str
    generation: int
    snapshot: dict[str, Any]
    reason: str
    status: RepairStatus
    next_attempt_at: float
    consecutive_failures: int
    first_seen_at: float
    last_seen_at: float
    attempt_id: str = ""
    task_id: str = ""
    lease_owner: str = ""
    lease_epoch: int = 0
    lease_expires_at: float = 0
    started: bool = False
    checkpoint: dict[str, Any] = field(default_factory=dict)


class RepairStore(Protocol):
    async def load(self) -> None: ...
    async def close(self) -> None: ...
    async def record_failure(self, requirement: RepairRequirement) -> RepairItem: ...
    async def get(self, repair_id: str, *, account_id: str) -> RepairItem | None: ...
    async def list_items(
        self,
        *,
        account_id: str | None = None,
        status: RepairStatus | None = None,
        after: str = "",
        limit: int = 100,
    ) -> list[RepairItem]: ...
    async def get_summary(self, *, account_id: str | None = None) -> dict[str, Any]: ...
    async def claim_due(
        self, owner: str, *, lease_seconds: float, stages: tuple[str, ...] | None = None
    ) -> RepairItem | None: ...
    async def start_attempt(self, item: RepairItem) -> RepairUpdate: ...
    async def validate_attempt(self, item: RepairItem) -> RepairUpdate: ...
    async def renew_lease(self, item: RepairItem, *, lease_seconds: float) -> RepairUpdate: ...
    async def checkpoint(self, item: RepairItem, values: dict[str, Any]) -> RepairUpdate: ...
    async def source_references(self, *, account_id: str) -> set[tuple[str, str]]: ...
    async def finish_attempt(
        self,
        item: RepairItem,
        *,
        status: RepairStatus | None,
        reason: str = "",
        retry_seconds: float = 0,
    ) -> RepairUpdate:
        """status=None deletes a verified successful item under full attempt CAS."""
        ...

    async def invalidate_source(
        self,
        *,
        account_id: str,
        uri: str,
        source_identity: str,
    ) -> int: ...


class RepairRecordingError(RuntimeError):
    """The original delivery must remain unacknowledged when recording fails."""


class RepairBlocked(RuntimeError):
    """An automatic attempt cannot safely execute its current source/contract."""

    def __init__(self, reason: str):
        self.reason = reason
        super().__init__(reason)


class RepairObsolete(RuntimeError):
    """The failed source incarnation has been deleted or replaced."""
