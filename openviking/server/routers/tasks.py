# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Task tracking endpoints for OpenViking HTTP Server.

Provides observability for background operations (e.g. session commit
with ``wait=false``).  Callers receive a ``task_id`` and can poll these
endpoints to check completion, results, or errors.
"""

import time
from typing import Any, Optional

from fastapi import APIRouter, Depends, Query, Request, status
from fastapi.exceptions import RequestValidationError
from pydantic import BaseModel, ConfigDict, Field, ValidationError

from openviking.server.auth import get_request_context
from openviking.server.dependencies import get_service
from openviking.server.identity import RequestContext, Role
from openviking.server.models import Response
from openviking.service.pack.full_dump import FULL_DUMP_TASK_TYPES
from openviking.service.task.domain import TaskRecord, TaskStatus
from openviking.service.task.handlers.directory_expire.targets import (
    DirectoryTaskScope,
    DirectoryTaskTarget,
)
from openviking.service.task.store_base import SYSTEM_TASK_ACCOUNT_ID, SYSTEM_TASK_USER_ID
from openviking.service.task.tracker import TaskTracker, get_task_tracker
from openviking.service.view.operations import check_task_record, task_visible
from openviking_cli.exceptions import (
    FailedPreconditionError,
    InvalidArgumentError,
    OpenVikingError,
    PermissionDeniedError,
)

router = APIRouter(prefix="/api/v1", tags=["tasks"])


async def _list_user_tasks(tracker, ctx, *, before=None, limit, **filters):
    """Skip hidden tasks without consuming the caller's page or exposing a cursor for one."""
    hidden_types = () if ctx.role == Role.ROOT else FULL_DUMP_TASK_TYPES
    if filters.get("task_type") in hidden_types:
        return []
    visible: list[TaskRecord] = []
    batch = limit
    while True:
        page = await tracker.list_tasks(
            account_id=ctx.account_id,
            user_id=ctx.user.user_id,
            limit=batch,
            **({"before": before} if before is not None else {}),
            **filters,
        )
        visible.extend(
            task for task in page if task.task_type not in hidden_types and task_visible(ctx, task)
        )
        if len(visible) >= limit or len(page) < batch:
            return visible[:limit]
        before = (page[-1].created_at, page[-1].task_id)
        # A view can hide most tasks, and the file store rescans them for every batch.
        batch = limit - len(visible) if ctx.view is None else min(1000, batch * 2)


def _list_item(task: TaskRecord) -> dict:
    """Return a task list entry with Compile rollback bookkeeping reserved for task details."""
    item = task.to_dict()
    if task.task_type == "compile":
        item["meta"].pop("rollback_lock_retries", None)
    return item


class DirectoryExpireTaskArgs(BaseModel):
    model_config = ConfigDict(extra="forbid")

    scope: DirectoryTaskScope = Field(
        DirectoryTaskScope.USER,
        description="Ownership scope: user (caller only) or account (all users, ADMIN only)",
    )
    target: DirectoryTaskTarget = Field(
        DirectoryTaskTarget.ALL,
        description="Data target to clean: events, sessions, temp, memory_bucket, or all",
    )
    older_than: str = Field(
        ...,
        description="Age threshold in whole days, for example 1d",
    )


class EmitTaskRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    task_type: str
    args: dict[str, Any] = Field(default_factory=dict)


def _parse_directory_expire_args(body: EmitTaskRequest) -> DirectoryExpireTaskArgs:
    try:
        return DirectoryExpireTaskArgs.model_validate(body.args)
    except ValidationError as exc:
        errors = [
            {**error, "loc": ("body", "args", *error["loc"])}
            for error in exc.errors(include_url=False, include_input=False, include_context=False)
        ]
        raise RequestValidationError(errors) from exc


@router.post("/tasks/emit", status_code=status.HTTP_202_ACCEPTED)
async def emit_task(
    body: EmitTaskRequest,
    request: Request,
    _ctx: RequestContext = Depends(get_request_context),
):
    """Create a durable directory maintenance task for the current caller."""
    config = getattr(request.app.state, "config", None)
    auth_mode_getter = getattr(config, "get_effective_auth_mode", None)
    auth_mode = auth_mode_getter() if callable(auth_mode_getter) else "api_key"
    if _ctx.role == Role.ROOT and auth_mode != "dev":
        raise PermissionDeniedError(
            "ROOT may not emit user-scoped directory cleanup tasks outside dev mode; "
            "use a user/admin API key or a tenant identity in trusted mode."
        )

    if body.task_type != "directory_expire":
        raise InvalidArgumentError(
            f"unsupported task_type: {body.task_type}",
            details={"task_type": body.task_type},
        )
    args = _parse_directory_expire_args(body)
    if (
        args.scope is DirectoryTaskScope.ACCOUNT
        and _ctx.role == Role.ADMIN
        and getattr(request.app.state, "api_key_manager", None) is None
    ):
        raise FailedPreconditionError(
            "Account-scoped directory_expire requires an initialized account store"
        )
    task = await get_service().task_emitter.emit_directory_expire(
        _ctx,
        target=args.target,
        older_than=args.older_than,
        scope=args.scope,
    )
    return Response(status="ok", result=task.to_dict())


@router.get("/tasks/summary")
async def summarize_tasks(
    task_type: Optional[str] = Query(None, description="Filter by task type"),
    _ctx: RequestContext = Depends(get_request_context),
):
    """Summarize completed and failed attempts in the trailing 24 hours.

    Uses the completed-task retention window, independently of list limits,
    resource folding and status filters. Internal tasks are excluded.
    """
    until = time.time()
    since = until - TaskTracker.TTL_COMPLETED
    root_scope = _ctx.role == Role.ROOT
    completed, failed = await get_task_tracker().count_task_outcomes(
        since=since,
        until=until,
        owner=None if root_scope else (_ctx.account_id, _ctx.user.user_id),
        task_type=task_type,
        exclude_task_types=() if root_scope else FULL_DUMP_TASK_TYPES,
    )
    total = completed + failed
    return Response(
        status="ok",
        result={
            "window_seconds": TaskTracker.TTL_COMPLETED,
            "since": since,
            "until": until,
            "completed": completed,
            "failed": failed,
            "total": total,
            "success_rate": completed / total * 100 if total else None,
        },
    )


@router.get("/tasks/{task_id}")
async def get_task(
    task_id: str,
    request: Request,
    include_events: bool = Query(False, description="Include recorded execution events"),
    _ctx: RequestContext = Depends(get_request_context),
):
    """Get the status of a single background task."""
    tracker = get_task_tracker()
    get_task_record = tracker.get_with_events if include_events else tracker.get
    if _ctx.role == Role.ROOT and request.app.state.config.get_effective_auth_mode() != "trusted":
        task = await get_task_record(task_id)
        if task is None:
            task = await get_task_record(
                task_id, account_id=_ctx.account_id, user_id=_ctx.user.user_id
            )
        if task is None:
            task = await get_task_record(
                task_id,
                account_id=SYSTEM_TASK_ACCOUNT_ID,
                user_id=SYSTEM_TASK_USER_ID,
            )
    else:
        task = await get_task_record(
            task_id,
            account_id=_ctx.account_id,
            user_id=_ctx.user.user_id,
        )
        if task is None and _ctx.role == Role.ROOT:
            candidate = await get_task_record(task_id)
            if candidate is not None and candidate.task_type in FULL_DUMP_TASK_TYPES:
                task = candidate
    if not task or (_ctx.role != Role.ROOT and task.task_type in FULL_DUMP_TASK_TYPES):
        raise OpenVikingError(
            "Task not found or expired",
            code="NOT_FOUND",
            details={"resource": task_id, "type": "task"},
        )
    check_task_record(_ctx, task)
    return Response(status="ok", result=task.to_dict(include_events=include_events))


@router.post("/tasks/{task_id}/cancel")
async def cancel_task(
    task_id: str,
    _ctx: RequestContext = Depends(get_request_context),
):
    """Request cooperative cancellation of a background task."""
    if _ctx.role == Role.ROOT:
        raise PermissionDeniedError("ROOT may not cancel tasks")
    tracker = get_task_tracker()
    existing = await tracker.get(task_id, account_id=_ctx.account_id, user_id=_ctx.user.user_id)
    if existing is not None and existing.task_type in FULL_DUMP_TASK_TYPES:
        raise OpenVikingError("Task not found or expired", code="NOT_FOUND")
    if existing is not None:
        check_task_record(_ctx, existing, write=True)
    try:
        task = await tracker.cancel(
            task_id,
            account_id=_ctx.account_id,
            user_id=_ctx.user.user_id,
        )
    except ValueError as exc:
        raise FailedPreconditionError(str(exc)) from exc
    if task is None:
        raise OpenVikingError(
            "Task not found or expired",
            code="NOT_FOUND",
            details={"resource": task_id, "type": "task"},
        )
    if (
        task.task_type == "compile"
        and task.status == TaskStatus.CANCELLED
        and task.stage == "queued"
    ):
        lifecycle = get_service().compile.lifecycle
        if lifecycle is not None:
            await lifecycle.cancel_queued_run(task)
    return Response(status="ok", result=task.to_dict())


@router.get("/tasks")
async def list_tasks(
    task_type: Optional[str] = Query(None, description="Filter by task type (e.g. session_commit)"),
    status: Optional[str] = Query(
        None,
        description="Filter by status (pending/running/cancelling/completed/failed/cancelled)",
    ),
    resource_id: Optional[str] = Query(None, description="Filter by resource ID (e.g. session_id)"),
    include_internal: bool = Query(
        False, description="Include internal Connector import and Compile target tagging tasks"
    ),
    limit: int = Query(50, ge=1, le=200, description="Max results"),
    pagination: Optional[str] = Query(None, pattern="^cursor$"),
    cursor: Optional[str] = Query(None, max_length=2048),
    q: Optional[str] = Query(None, max_length=200),
    _ctx: RequestContext = Depends(get_request_context),
):
    """List background tasks with optional filters."""
    tracker = get_task_tracker()
    if pagination == "cursor":
        from openviking.service.task.pagination import decode_cursor, encode_cursor, page_scope

        filters = {
            "task_type": task_type,
            "status": status,
            "resource_id": resource_id,
            "include_internal": include_internal,
            "q": q,
        }
        scope = page_scope(
            account=_ctx.account_id, user=_ctx.user.user_id, role=str(_ctx.role), **filters
        )
        list_call = (
            tracker.list_root_tasks(
                account_id=_ctx.account_id,
                user_id=_ctx.user.user_id,
                limit=limit + 1,
                before=decode_cursor(cursor, scope),
                task_type=task_type,
                status=status,
                resource_id=resource_id,
                include_internal=include_internal,
                q=q,
            )
            if _ctx.role == Role.ROOT and _ctx.view is None
            else _list_user_tasks(
                tracker,
                _ctx,
                limit=limit + 1,
                before=decode_cursor(cursor, scope),
                task_type=task_type,
                status=status,
                resource_id=resource_id,
                include_internal=include_internal,
                q=q,
            )
        )
        tasks = await list_call
        more = len(tasks) > limit
        items = [_list_item(t) for t in tasks[:limit]]
        return Response(
            status="ok",
            result={
                "items": items,
                "has_more": more,
                "next_cursor": encode_cursor(items[-1], scope) if more else None,
            },
        )
    if _ctx.role == Role.ROOT and _ctx.view is None:
        system_tasks = await tracker.list_tasks(
            task_type=task_type,
            status=status,
            resource_id=resource_id,
            limit=limit,
            account_id=SYSTEM_TASK_ACCOUNT_ID,
            user_id=SYSTEM_TASK_USER_ID,
            include_internal=include_internal,
        )
        cached_tasks = await tracker.list_tasks(
            task_type=task_type,
            status=status,
            resource_id=resource_id,
            limit=limit,
            include_internal=include_internal,
        )
        tasks_by_id = {task.task_id: task for task in cached_tasks}
        tasks_by_id.update({task.task_id: task for task in system_tasks})
        tasks = sorted(tasks_by_id.values(), key=lambda task: task.created_at, reverse=True)[:limit]
    else:
        tasks = await _list_user_tasks(
            tracker,
            _ctx,
            task_type=task_type,
            status=status,
            resource_id=resource_id,
            limit=limit,
            include_internal=include_internal,
        )
    return Response(status="ok", result=[_list_item(t) for t in tasks])
