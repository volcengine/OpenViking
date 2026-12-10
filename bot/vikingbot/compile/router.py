"""Compile routes registered on the existing authenticated OpenAPI channel."""

from __future__ import annotations

from typing import Any, Awaitable, Callable, Literal

from fastapi import APIRouter, Depends, Header, HTTPException, Request, status
from pydantic import BaseModel, ConfigDict

from vikingbot.compile.models import (
    CompileAccepted,
    CompileFailure,
    CompileRequest,
    CompileSessionRequest,
)
from vikingbot.compile.service import BotCompileService


class RuntimeTaskRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    task_type: Literal["compile"]
    payload: CompileRequest


_ERROR_HTTP_STATUS = {
    "INVALID_ARGUMENT": status.HTTP_400_BAD_REQUEST,
    "SKILL_INVALID": status.HTTP_400_BAD_REQUEST,
    "SKILL_CAPABILITY_UNAVAILABLE": status.HTTP_400_BAD_REQUEST,
    "UNAUTHENTICATED": status.HTTP_401_UNAUTHORIZED,
    "PERMISSION_DENIED": status.HTTP_403_FORBIDDEN,
    "NOT_FOUND": status.HTTP_404_NOT_FOUND,
    "RESOURCE_EXHAUSTED": status.HTTP_429_TOO_MANY_REQUESTS,
    "DEADLINE_EXCEEDED": status.HTTP_504_GATEWAY_TIMEOUT,
    "UNAVAILABLE": status.HTTP_503_SERVICE_UNAVAILABLE,
}


def _raise_http_failure(exc: CompileFailure) -> None:
    raise HTTPException(
        status_code=_ERROR_HTTP_STATUS.get(exc.code, status.HTTP_500_INTERNAL_SERVER_ERROR),
        detail={"code": exc.code, "message": str(exc)},
    ) from exc


def register_compile_routes(
    router: APIRouter,
    *,
    channel: Any,
    verify_gateway_request: Callable[..., Awaitable[Any]],
    service: BotCompileService,
) -> None:
    """Attach the existing Bot task query and cancellation endpoints."""

    @router.get("/compile/{task_id}")
    async def get_compile(
        task_id: str,
        http_request: Request,
        auth: Any = Depends(verify_gateway_request),
    ) -> dict[str, Any]:
        principal_scope = await channel._resolve_request_principal(http_request, auth)
        task = await service.get_task(task_id, principal_scope=principal_scope)
        if task is None:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail={"code": "NOT_FOUND", "message": "Compile task not found"},
            )
        return task

    @router.post("/compile/{task_id}/cancel")
    async def cancel_compile(
        task_id: str,
        http_request: Request,
        auth: Any = Depends(verify_gateway_request),
    ) -> dict[str, Any]:
        principal_scope = await channel._resolve_request_principal(http_request, auth)
        task = await service.cancel_task(task_id, principal_scope=principal_scope)
        if task is None:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail={"code": "NOT_FOUND", "message": "Compile task not found"},
            )
        return task


def register_runtime_task_routes(
    router: APIRouter,
    *,
    channel: Any,
    verify_gateway_request: Callable[..., Awaitable[Any]],
    service: BotCompileService,
) -> None:
    """Attach the Runtime task protocol using the existing Compile executor."""

    @router.post(
        "/runtime/v1/tasks",
        response_model=CompileAccepted,
        status_code=status.HTTP_202_ACCEPTED,
    )
    async def create_task(
        body: RuntimeTaskRequest,
        http_request: Request,
        auth: Any = Depends(verify_gateway_request),
        idempotency_key: str | None = Header(None, alias="Idempotency-Key"),
    ) -> CompileAccepted:
        await channel._prepare_compile_request(http_request, body.payload, auth)
        try:
            return await service.create_task(
                body.payload,
                principal_scope=body.payload._principal_scope,
                task_id=idempotency_key,
            )
        except CompileFailure as exc:
            _raise_http_failure(exc)

    async def load_session(
        body: CompileSessionRequest,
        http_request: Request,
        auth: Any,
        *,
        cancel: bool,
    ) -> dict[str, Any]:
        principal_scope = await channel._resolve_request_principal(http_request, auth)
        if cancel:
            task = await service.cancel_task(body.session_id, principal_scope=principal_scope)
        else:
            task = await service.get_task(
                body.session_id, principal_scope=principal_scope, include_recovery_proof=True
            )
        if task is None:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail={"code": "NOT_FOUND", "message": "Compile session not found"},
            )
        task_status = str(task.get("status") or "running")
        response: dict[str, Any] = {
            "status": "pending" if task_status == "accepted" else task_status,
            "stage": f"compile: {task.get('stage') or task_status}",
            "error": task.get("error"),
            "meta": task.get("meta") or {},
        }
        if task.get("result") is not None:
            response["result"] = task["result"]
        return response

    @router.post("/runtime/v1/tasks/status")
    async def get_compile_status(
        body: CompileSessionRequest,
        http_request: Request,
        auth: Any = Depends(verify_gateway_request),
    ) -> dict[str, Any]:
        return await load_session(body, http_request, auth, cancel=False)

    @router.post("/runtime/v1/tasks/cancel")
    async def cancel_compile_session(
        body: CompileSessionRequest,
        http_request: Request,
        auth: Any = Depends(verify_gateway_request),
    ) -> dict[str, Any]:
        return await load_session(body, http_request, auth, cancel=True)

    @router.post("/runtime/v1/tasks/archive")
    async def archive_compile_session(
        body: CompileSessionRequest,
        http_request: Request,
        auth: Any = Depends(verify_gateway_request),
    ) -> dict[str, Any]:
        """Validate access to the session and acknowledge archival without modifying it."""
        await load_session(body, http_request, auth, cancel=False)
        return {}

    @router.get("/runtime/v1/capabilities")
    async def compile_capabilities(
        http_request: Request,
        auth: Any = Depends(verify_gateway_request),
    ) -> dict[str, Any]:
        """Say whether this executor can run a Skill's scripts.

        The kernel asks before it splits a compile into nodes: a node runs scripts, so an
        executor without a shell gets the whole compile as one session instead.
        """
        return {"task_type": "compile", "exec_enabled": service._compile_capabilities().exec_enabled}


__all__ = ["register_compile_routes", "register_runtime_task_routes"]
