# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Unified emission entrypoints for durable background tasks."""

from __future__ import annotations

import time
from typing import TYPE_CHECKING, Optional

from openviking.server.identity import RequestContext, Role
from openviking.service.task.handlers.directory_expire.message import DirectoryTaskMessage
from openviking.service.task.handlers.directory_expire.targets import (
    DIRECTORY_EXPIRE_TASK_TYPE,
    DIRECTORY_TASK_ACCOUNT_RESOURCE_ID,
    DIRECTORY_TASK_RESOURCE_ID,
    DirectoryTaskScope,
    DirectoryTaskTarget,
    compute_cutoff_ms,
    directory_task_roots,
    normalize_scope,
    normalize_target,
    parse_older_than_days,
)
from openviking.service.task.tracker import TaskAlreadyActive, TaskRecord, get_task_tracker
from openviking.service.task.work_index import bind_task_context
from openviking.storage.queuefs import get_queue_manager
from openviking_cli.exceptions import ConflictError, NotInitializedError, PermissionDeniedError

if TYPE_CHECKING:
    from openviking.storage.viking_fs import VikingFS


class TaskEmitter:
    """Create durable task records and enqueue work for emitted tasks."""

    def __init__(self, viking_fs: Optional["VikingFS"] = None) -> None:
        self._viking_fs = viking_fs

    def set_viking_fs(self, viking_fs: "VikingFS") -> None:
        self._viking_fs = viking_fs

    async def emit_directory_expire(
        self,
        ctx: RequestContext,
        *,
        target: DirectoryTaskTarget | str = DirectoryTaskTarget.ALL,
        older_than: str,
        scope: DirectoryTaskScope | str = DirectoryTaskScope.USER,
    ) -> TaskRecord:
        """Create one durable directory expiration task and enqueue its Work."""
        if self._viking_fs is None:
            raise NotInitializedError("VikingFS")
        try:
            queue_manager = get_queue_manager()
        except RuntimeError as exc:
            raise NotInitializedError("QueueManager") from exc

        selected_scope = normalize_scope(scope)
        if selected_scope is DirectoryTaskScope.ACCOUNT and ctx.role != Role.ADMIN:
            raise PermissionDeniedError("Account directory_expire requires ADMIN")

        selected_target = normalize_target(target)
        days = parse_older_than_days(older_than)
        # Workers run without the request view. Check their scan roots before enqueueing.
        if ctx.view is not None:
            roots = directory_task_roots(ctx, selected_target, selected_scope)
            ctx.view.require(*roots, write=True)
        cutoff_ms = compute_cutoff_ms(int(time.time() * 1000), days)
        tracker = get_task_tracker()
        resource_id = (
            DIRECTORY_TASK_ACCOUNT_RESOURCE_ID
            if selected_scope is DirectoryTaskScope.ACCOUNT
            else DIRECTORY_TASK_RESOURCE_ID
        )
        meta = {
            "scope": selected_scope.value,
            "target": selected_target.value,
            "older_than": older_than,
            "older_than_days": days,
            "cutoff_ms": cutoff_ms,
        }

        if selected_scope is DirectoryTaskScope.ACCOUNT and await tracker.has_running(
            DIRECTORY_EXPIRE_TASK_TYPE,
            resource_id,
            account_id=ctx.account_id,
        ):
            raise ConflictError(
                "A directory task is already active",
                details={"task_type": DIRECTORY_EXPIRE_TASK_TYPE, "scope": selected_scope.value},
            )
        try:
            task = await tracker.create(
                DIRECTORY_EXPIRE_TASK_TYPE,
                resource_id,
                account_id=ctx.account_id,
                user_id=ctx.user.user_id,
                meta=meta,
                reject_if_active=True,
            )
        except TaskAlreadyActive as exc:
            raise ConflictError(
                "A directory task is already active",
                details={"task_type": DIRECTORY_EXPIRE_TASK_TYPE, "scope": selected_scope.value},
            ) from exc

        message = DirectoryTaskMessage(
            task_id=task.task_id,
            target=selected_target.value,
            older_than_days=days,
            cutoff_ms=cutoff_ms,
            account_id=ctx.account_id,
            user_id=ctx.user.user_id,
            scope=selected_scope.value,
        )
        try:
            with bind_task_context(
                task.task_id,
                ctx.account_id,
                ctx.user.user_id,
                task_type=DIRECTORY_EXPIRE_TASK_TYPE,
            ):
                await queue_manager.enqueue(
                    queue_manager.DIRECTORY_TASK,
                    message.to_dict(),
                )
        except BaseException:
            if not await tracker.has_work(
                task.task_id,
                account_id=ctx.account_id,
                user_id=ctx.user.user_id,
            ):
                await tracker.fail(
                    task.task_id,
                    "Failed to enqueue directory task",
                    account_id=ctx.account_id,
                    user_id=ctx.user.user_id,
                )
            raise

        return (
            await tracker.get(
                task.task_id,
                account_id=ctx.account_id,
                user_id=ctx.user.user_id,
            )
            or task
        )
