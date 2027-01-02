# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Watch management endpoints for OpenViking HTTP Server.

Implements RFC #2104 (Watch Management API) on the REST control plane.
Routes mirror WatchManager primitives with dual-key support: every
single-resource endpoint accepts either path parameter ``{task_id}`` or
query parameter ``?to_uri=``. Cross-key conflict returns 400.
"""

from typing import Optional

from fastapi import APIRouter, Body, Depends, Path, Query
from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

from openviking.core.uri_validation import validate_request_viking_uri
from openviking.resource import watch_manager as wm_mod
from openviking.resource.watch_manager import WatchManager, WatchTask
from openviking.resource.watch_pagination import DEFAULT_WATCH_PAGE_SIZE, MAX_WATCH_PAGE_SIZE
from openviking.server.auth import get_request_context
from openviking.server.dependencies import get_service
from openviking.server.identity import RequestContext
from openviking.server.models import Response
from openviking_cli.exceptions import (
    FailedPreconditionError,
    InvalidArgumentError,
    NotFoundError,
    PermissionDeniedError,
)

router = APIRouter(prefix="/api/v1", tags=["watches"])


class WatchCredentialState(BaseModel):
    """Owner-bound lifecycle notification from the managed credential resolver."""

    model_config = ConfigDict(extra="forbid")

    account_id: str = Field(min_length=1)
    resource_id: str = Field(min_length=1)
    user_id: str = Field(min_length=1)
    ov_user_id: str = Field(min_length=1)
    ov_account_id: str = Field(min_length=1)
    type: str = Field(min_length=1)
    platform: str = Field(min_length=1)
    version: int = Field(gt=0, strict=True)
    authorized: bool = Field(strict=True)


class UpdateWatchRequest(BaseModel):
    """Partial-update body for PATCH /watches.

    Any field left unset is preserved on the underlying task. ``is_active``
    and ``watch_interval`` are orthogonal: flip ``is_active`` to pause/resume
    without losing the configured cadence.
    """

    model_config = ConfigDict(extra="forbid")

    watch_interval: Optional[float] = None
    is_active: Optional[bool] = None
    reason: Optional[str] = None
    instruction: Optional[str] = None
    credential_state: Optional[WatchCredentialState] = None

    @model_validator(mode="after")
    def _credential_update_is_separate(self):
        if self.credential_state is not None and any(
            value is not None
            for value in (self.is_active, self.watch_interval, self.reason, self.instruction)
        ):
            raise ValueError("credential_state must be updated separately")
        return self

    @field_validator("watch_interval")
    @classmethod
    def _interval_must_be_positive(cls, value: Optional[float]) -> Optional[float]:
        # `None` means "leave unchanged" — only validate when the caller
        # actually supplied a value. Mirrors the CLI/MCP boundary checks so
        # the three control planes agree on "non-positive is invalid".
        # Without this, PATCH would persist `watch_interval <= 0`, which then
        # makes a later `is_active=true` resume fail inside update_task with
        # ValueError and surface as 404.
        if value is not None and value <= 0:
            raise ValueError(
                "watch_interval must be > 0 (use is_active=false to pause "
                "without losing the cadence)"
            )
        return value


def _wm() -> WatchManager:
    svc = get_service()
    wm = getattr(svc, "watch_manager", None)
    if wm is None:
        raise FailedPreconditionError("Watch service not initialized")
    return wm


def _identity(ctx: RequestContext):
    return (ctx.account_id, ctx.user.user_id, str(ctx.role))


async def _resolve_task(
    task_id: Optional[str],
    to_uri: Optional[str],
    ctx: RequestContext,
    *,
    write: bool = True,
) -> WatchTask:
    """Return the task identified by either task_id (path) or to_uri (query).

    When both keys are given they must refer to the same task — this enables
    callers to double-key cross-validate. Rejection happens only when the
    two keys disagree, not just because both are present.

    Raises:
        InvalidArgumentError: neither key supplied, or both supplied but they
            resolve to different tasks.
        NotFoundError: no task matches (or caller lacks visibility).
    """
    if not task_id and not to_uri:
        raise InvalidArgumentError("Either {task_id} or ?to_uri= is required")
    if to_uri:
        to_uri = validate_request_viking_uri(to_uri, ctx, field_name="to_uri")
        ctx.native_for(to_uri, write=write, whole=False)

    wm = _wm()
    account_id, user_id, role = _identity(ctx)
    if task_id:
        task = await wm.get_task(task_id, account_id, user_id, role)
    else:
        task = await wm.get_task_by_uri(to_uri, account_id, user_id, role)
    # `wm.get_task*` return None for both "task does not exist" and "task
    # exists but the caller fails the permission check" (watch_manager.py
    # `_check_permission`). Collapsing both into 404 is deliberate: it avoids
    # leaking the existence of another tenant's task to an unauthorized
    # caller. The trade-off is that callers see 404 instead of 403 on a
    # cross-tenant access attempt, which matches the security-first stance
    # used elsewhere in OpenViking.
    if task is None:
        raise NotFoundError(task_id or to_uri or "", "watch_task")
    _check_watch_target(task, ctx, write=write)
    if task_id and to_uri and task.to_uri != to_uri:
        raise InvalidArgumentError(
            f"task_id {task_id} maps to to_uri={task.to_uri!r}, not {to_uri!r}"
        )
    return task


def _translate_perm(exc: wm_mod.PermissionDeniedError, target: str) -> PermissionDeniedError:
    """Convert watch_manager's own PermissionDeniedError (plain Exception)
    into the OpenVikingError-rooted one so the global handler renders 403.
    """
    return PermissionDeniedError(str(exc) or "Permission denied", resource=target)


@router.get("/watches")
async def list_or_get_watch(
    active_only: bool = Query(False, description="Only return tasks with is_active=true"),
    to_uri: Optional[str] = Query(None, description="If set, return the single task with this URI"),
    limit: Optional[int] = Query(
        None, ge=1, le=MAX_WATCH_PAGE_SIZE, description="Page size; enables cursor pagination"
    ),
    cursor: Optional[str] = Query(
        None, max_length=2048, description="Next-page cursor returned by the previous page"
    ),
    _ctx: RequestContext = Depends(get_request_context),
):
    """List watch tasks, or look one up by ``to_uri``.

    Without ``to_uri`` returns ``{tasks: [...], total: N}``. With ``to_uri``
    returns the single matching task object (404 if missing). When both
    ``to_uri`` and ``active_only=true`` are supplied, a paused task at that
    URI still 404s — the active-only filter stays consistent in both modes.
    With ``limit`` or ``cursor``, lists newest first and adds ``has_more`` and
    ``next_cursor``. A cursor without a limit uses a page size of 100.
    """
    wm = _wm()
    account_id, user_id, role = _identity(_ctx)
    if to_uri:
        if limit is not None or cursor is not None:
            raise InvalidArgumentError("Pagination cannot be combined with to_uri lookup")
        to_uri = validate_request_viking_uri(to_uri, _ctx, field_name="to_uri")
        _ctx.native_for(to_uri, write=False, whole=False)
        task = await wm.get_task_by_uri(to_uri, account_id, user_id, role)
        if task is None or (active_only and not task.is_active):
            raise NotFoundError(to_uri, "watch_task")
        _check_watch_target(task, _ctx, write=False)
        return Response(status="ok", result=task.to_dict())

    def visible(task: dict) -> bool:
        return (
            (task["account_id"], task["user_id"]) == (account_id, user_id)
            and bool(task["to_uri"])
            and _ctx.view.covers(task["to_uri"])
        )

    if _ctx.view:
        everything = await wm.get_all_tasks(account_id, user_id, role, active_only=active_only)
        shown = [task for task in (t.to_dict() for t in everything) if visible(task)]
        if limit is None and cursor is None:
            return Response(status="ok", result={"tasks": shown, "total": len(shown)})

        # Fill the page. Return a cursor only when another visible task follows.
        size, tasks, next_cursor = limit or DEFAULT_WATCH_PAGE_SIZE, [], None
        while True:
            page = await wm.get_tasks_page(
                account_id,
                user_id,
                role,
                active_only=active_only,
                limit=size - len(tasks) or 100,
                cursor=cursor,
            )
            rows = [task for task in page.tasks if visible(task)]
            if len(tasks) == size and rows:
                break
            tasks += rows
            cursor = page.next_cursor
            if cursor is None:
                next_cursor = None
                break
            if len(tasks) == size and next_cursor is None:
                next_cursor = cursor
        result = {"tasks": tasks, "total": len(shown), "has_more": next_cursor is not None}
        return Response(status="ok", result={**result, "next_cursor": next_cursor})
    if limit is not None or cursor is not None:
        page = await wm.get_tasks_page(
            account_id,
            user_id,
            role,
            active_only=active_only,
            limit=limit if limit is not None else DEFAULT_WATCH_PAGE_SIZE,
            cursor=cursor,
        )
        return Response(
            status="ok",
            result={
                "tasks": page.tasks,
                "total": page.total,
                "has_more": page.next_cursor is not None,
                "next_cursor": page.next_cursor,
            },
        )
    tasks = await wm.get_all_tasks(account_id, user_id, role, active_only=active_only)
    return Response(
        status="ok", result={"tasks": [t.to_dict() for t in tasks], "total": len(tasks)}
    )


@router.get("/watches/{task_id}")
async def get_watch(
    task_id: str = Path(..., description="Watch task ID"),
    to_uri: Optional[str] = Query(
        None,
        description=(
            "Optional cross-key sanity check. If supplied, must equal the "
            "task's current `to_uri`; otherwise the request is rejected with "
            "400. Useful when the caller has both pieces of information and "
            "wants to guard against acting on a stale task_id."
        ),
    ),
    _ctx: RequestContext = Depends(get_request_context),
):
    """Get a single watch task by ID."""
    task = await _resolve_task(task_id, to_uri, _ctx, write=False)
    return Response(status="ok", result=task.to_dict())


def _check_watch_target(target: WatchTask, ctx: RequestContext, *, write: bool) -> None:
    if ctx.view:
        if (target.account_id, target.user_id) != (ctx.account_id, ctx.user.user_id):
            raise PermissionDeniedError("Watch belongs to a different user than the view owner")
        # The stored destination, not the optional query cross-check, is authoritative.
        if not target.to_uri:
            raise PermissionDeniedError("Watch has no fixed destination")
        ctx.view.require(target.to_uri, write=write, record=target.task_id)


async def _patch_impl(target: WatchTask, body: UpdateWatchRequest, ctx: RequestContext):
    """Forward to WatchManager.update_task.

    Exception translation: `watch_manager.PermissionDeniedError` is a plain
    Exception (not an OpenVikingError) so the global handler would not turn it
    into a 403 — we translate it explicitly. Any other watch_manager exception
    that already inherits from OpenVikingError (e.g. ConflictError) bubbles
    untouched and the global handler maps it to the right HTTP status.

    `ValueError` from update_task is currently only used for "task not found"
    after the inner lock acquires, which is a race window past the
    `_resolve_task` pre-check (e.g. another caller deleted the task). We map
    it to 404 to stay consistent with the pre-check behavior.
    """
    state = body.credential_state
    if body.is_active or (state and state.authorized and target.credential_paused):
        ctx.native_for(target.to_uri)
    wm = _wm()
    account_id, user_id, role = _identity(ctx)
    try:
        updated = await wm.update_task(
            target.task_id,
            account_id,
            user_id,
            role,
            watch_interval=body.watch_interval,
            is_active=body.is_active,
            reason=body.reason,
            instruction=body.instruction,
            credential_state=body.credential_state.model_dump() if body.credential_state else None,
        )
    except wm_mod.PermissionDeniedError as e:
        raise _translate_perm(e, target.to_uri or target.task_id) from e
    except ValueError as e:
        raise NotFoundError(target.task_id, "watch_task") from e
    return Response(status="ok", result=updated.to_dict())


@router.patch("/watches/{task_id}")
async def patch_watch_by_id(
    task_id: str = Path(..., description="Watch task ID"),
    to_uri: Optional[str] = Query(
        None,
        description=(
            "Optional cross-key sanity check. If supplied, must equal the "
            "task's current `to_uri`; otherwise the request is rejected with "
            "400. Useful when the caller has both pieces of information and "
            "wants to guard against acting on a stale task_id — but a wrong "
            "value here will block DELETE/PATCH/trigger on an otherwise valid "
            "task, so omit it unless the cross-check is desired."
        ),
    ),
    body: UpdateWatchRequest = Body(...),
    _ctx: RequestContext = Depends(get_request_context),
):
    """Partial update by task_id. Fields left null are preserved."""
    task = await _resolve_task(task_id, to_uri, _ctx)
    return await _patch_impl(task, body, _ctx)


@router.patch("/watches")
async def patch_watch_by_uri(
    to_uri: str = Query(..., description="Target URI of the watch task"),
    body: UpdateWatchRequest = Body(...),
    _ctx: RequestContext = Depends(get_request_context),
):
    """Partial update by to_uri (query parameter)."""
    task = await _resolve_task(None, to_uri, _ctx)
    return await _patch_impl(task, body, _ctx)


async def _delete_impl(target: WatchTask, ctx: RequestContext):
    wm = _wm()
    account_id, user_id, role = _identity(ctx)
    try:
        ok = await wm.delete_task(target.task_id, account_id, user_id, role)
    except wm_mod.PermissionDeniedError as e:
        raise _translate_perm(e, target.to_uri or target.task_id) from e
    if not ok:
        raise NotFoundError(target.task_id, "watch_task")
    return Response(
        status="ok",
        result={"task_id": target.task_id, "to_uri": target.to_uri, "deleted": True},
    )


@router.delete("/watches/{task_id}")
async def delete_watch_by_id(
    task_id: str = Path(..., description="Watch task ID"),
    to_uri: Optional[str] = Query(
        None,
        description=(
            "Optional cross-key sanity check. If supplied, must equal the "
            "task's current `to_uri`; otherwise the request is rejected with "
            "400. Useful when the caller has both pieces of information and "
            "wants to guard against acting on a stale task_id — but a wrong "
            "value here will block DELETE/PATCH/trigger on an otherwise valid "
            "task, so omit it unless the cross-check is desired."
        ),
    ),
    _ctx: RequestContext = Depends(get_request_context),
):
    """Delete a watch task by ID."""
    task = await _resolve_task(task_id, to_uri, _ctx)
    return await _delete_impl(task, _ctx)


@router.delete("/watches")
async def delete_watch_by_uri(
    to_uri: str = Query(..., description="Target URI of the watch task"),
    _ctx: RequestContext = Depends(get_request_context),
):
    """Delete a watch task by to_uri."""
    task = await _resolve_task(None, to_uri, _ctx)
    return await _delete_impl(task, _ctx)


async def _trigger_impl(target: WatchTask, ctx: RequestContext):
    """Report whether an ingestion Task was submitted or reused."""
    ctx.native_for(target.to_uri)
    receipt = await _wm().trigger(target.task_id)
    return Response(
        status="ok",
        result={
            "task_id": target.task_id,
            "to_uri": target.to_uri,
            "scheduled": receipt is not None,
        },
    )


@router.post("/watches/{task_id}/trigger")
async def trigger_watch_by_id(
    task_id: str = Path(..., description="Watch task ID"),
    to_uri: Optional[str] = Query(
        None,
        description=(
            "Optional cross-key sanity check. If supplied, must equal the "
            "task's current `to_uri`; otherwise the request is rejected with "
            "400. Useful when the caller has both pieces of information and "
            "wants to guard against acting on a stale task_id — but a wrong "
            "value here will block DELETE/PATCH/trigger on an otherwise valid "
            "task, so omit it unless the cross-check is desired."
        ),
    ),
    _ctx: RequestContext = Depends(get_request_context),
):
    """Submit or reuse the Watch's current ingestion before returning.

    Waits for resource submission, including credential restoration and any
    Connector acceptance request. Processing continues in the background; poll
    ``GET /watches/{task_id}`` for the recorded execution outcome.
    """
    task = await _resolve_task(task_id, to_uri, _ctx)
    return await _trigger_impl(task, _ctx)


@router.post("/watches/trigger")
async def trigger_watch_by_uri(
    to_uri: str = Query(..., description="Target URI of the watch task"),
    _ctx: RequestContext = Depends(get_request_context),
):
    """Submit or reuse a Watch by to_uri; see the by-id variant for semantics."""
    task = await _resolve_task(None, to_uri, _ctx)
    return await _trigger_impl(task, _ctx)
