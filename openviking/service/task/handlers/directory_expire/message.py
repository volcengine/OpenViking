# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Durable queue message for one directory maintenance task."""

from __future__ import annotations

from dataclasses import asdict, dataclass, fields
from typing import Any, Dict

from openviking.service.task.handlers.directory_expire.targets import DirectoryTaskScope


@dataclass
class DirectoryTaskMessage:
    task_id: str
    target: str
    older_than_days: int
    cutoff_ms: int
    account_id: str
    user_id: str
    scope: str = DirectoryTaskScope.USER.value
    _task_work_id: str = ""

    def to_dict(self) -> Dict[str, Any]:
        return asdict(self)

    @classmethod
    def from_dict(cls, payload: Dict[str, Any]) -> "DirectoryTaskMessage":
        if not isinstance(payload, dict):
            raise ValueError("directory task queue payload must be an object")
        required = ("task_id", "target", "account_id", "user_id")
        missing = [name for name in required if not payload.get(name)]
        if missing:
            raise ValueError(f"Missing required directory task fields: {missing}")
        try:
            older_than_days = int(payload["older_than_days"])
            cutoff_ms = int(payload["cutoff_ms"])
        except (KeyError, TypeError, ValueError) as exc:
            raise ValueError("Invalid directory task cutoff fields") from exc
        if older_than_days <= 0:
            raise ValueError("older_than_days must be positive")
        known = {item.name for item in fields(cls)}
        data = {key: value for key, value in payload.items() if key in known}
        return cls(
            task_id=str(payload["task_id"]),
            target=str(payload["target"]),
            older_than_days=older_than_days,
            cutoff_ms=cutoff_ms,
            account_id=str(payload["account_id"]),
            user_id=str(payload["user_id"]),
            scope=str(payload.get("scope") or DirectoryTaskScope.USER.value),
            _task_work_id=str(data.get("_task_work_id") or ""),
        )
