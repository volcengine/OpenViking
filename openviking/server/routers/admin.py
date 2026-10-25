# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Admin endpoints for OpenViking multi-tenant HTTP Server."""

import asyncio
from collections.abc import Mapping
from dataclasses import asdict
from typing import Annotated, Any, Literal, Optional

from fastapi import APIRouter, BackgroundTasks, Body, Depends, Path, Query, Request
from fastapi import Response as HTTPResponse
from pydantic import BaseModel, Field

from openviking.config.scope import ConfigScope
from openviking.config.validate import ConfigPatchError
from openviking.server.account_stores.models import frozen_file_uri
from openviking.server.api_keys.models import validate_account_user_creation_role
from openviking.server.auth import (
    get_api_key_manager_or_raise,
    get_request_context,
    is_personal_api_key_auth,
    require_auth_role,
    require_auth_root,
    require_auth_root_or_admin,
    should_expose_user_key,
)
from openviking.server.config import (
    ServerConfig,
    UserConfig,
    UserSettingsPatch,
    validate_config_input,
)
from openviking.server.dependencies import get_service
from openviking.server.identity import (
    ACCOUNT_USER_ASSIGNABLE_ROLES,
    RequestContext,
    Role,
)
from openviking.server.models import Response
from openviking.server.user_config import (
    read_user_config,
    resolve_add_targets,
    resolve_user_add_targets,
    resolve_user_privacy,
    write_user_config,
)
from openviking.session.memory.account_templates import (
    EDITABLE_MEMORY_TEMPLATE_FIELDS,
    default_memory_template,
    memory_template_result,
    read_account_memory_template,
    update_account_memory_template,
)
from openviking.session.memory.memory_type_registry import get_default_registry
from openviking.session.memory_policy import MemoryPolicy
from openviking_cli.exceptions import (
    FailedPreconditionError,
    InvalidArgumentError,
    NotFoundError,
    PermissionDeniedError,
)
from openviking_cli.session.user_id import UserIdentifier
from openviking_cli.utils.config import get_openviking_config
from openviking_cli.utils.logger import get_logger

logger = get_logger(__name__)

router = APIRouter(prefix="/api/v1/admin", tags=["admin"])


class CreateAccountRequest(BaseModel):
    account_id: str
    admin_user_id: str
    seed: str | None = None
    user_config: UserConfig | None = None
    # Optional initial AccountConfig override, validated against the active
    # account-level runtime field surface before the account is created.
    settings: dict[str, Any] | None = None


class RegisterUserRequest(BaseModel):
    user_id: str
    role: str = "user"
    seed: str | None = None
    user_config: UserConfig | None = None


class SetRoleRequest(BaseModel):
    role: str


class FrozenFileRequest(BaseModel):
    model_config = {"extra": "forbid", "strict": True}

    path: str
    frozen: bool


class RegenerateKeyRequest(BaseModel):
    seed: str | None = None


class CreateGroupRequest(BaseModel):
    model_config = {"extra": "forbid"}

    group_id: str


class GroupMembersRequest(BaseModel):
    model_config = {"extra": "forbid"}

    user_ids: list[Annotated[str, Field(min_length=1)]] = Field(min_length=1, max_length=1000)


class SetAgentEvolutionRequest(BaseModel):
    enabled: bool


class LegacyAccountAgentEvolutionSettings(BaseModel):
    """Legacy Agent Evolution request shape; enabled was required."""

    enabled: bool

    model_config = {"extra": "forbid"}


class LegacyAccountAclSettings(BaseModel):
    """Legacy ACL request shape; an empty object meant disabled."""

    enabled: bool = False

    model_config = {"extra": "forbid"}


class LegacyAccountSettingsPatch(BaseModel):
    """Compatibility parser for the original account settings endpoint."""

    agent_evolution: Optional[LegacyAccountAgentEvolutionSettings] = None
    acl: Optional[LegacyAccountAclSettings] = None

    model_config = {"extra": "forbid"}


class ConfigPatchRequest(BaseModel):
    """A three-state sparse PATCH over a config scope's ``RuntimeField`` surface.

    The body is an arbitrary nested object; structural validity (which paths may
    be touched, create-only gating) is enforced by the runtime config manager's
    ``validate_request`` hook, and semantic validity by re-parsing the merged
    config. ``extra`` is intentionally permissive here because the allowlist is
    the model surface, not this envelope.
    """

    settings: dict[str, Any] = Field(default_factory=dict)
    revision: str | None = None
    content: str | None = None


_ROOT_ONLY_ACCOUNT_CONFIG_SECTIONS = frozenset(
    {"vlm", "query_planner", "embedding", "vectordb", "parser_api"}
)


def _authorize_account_config_patch(
    ctx: RequestContext,
    settings: Mapping[str, object],
) -> None:
    restricted = _ROOT_ONLY_ACCOUNT_CONFIG_SECTIONS.intersection(settings)
    if restricted and ctx.role != Role.ROOT:
        fields = ", ".join(sorted(restricted))
        raise PermissionDeniedError(f"Only ROOT can modify account configuration fields: {fields}")


async def _account_configuration_settings(
    ctx: RequestContext,
    account_id: str,
) -> dict[str, object]:
    settings = await _get_runtime_config_manager().get_settings(ConfigScope.account(account_id))
    settings["agent_evolution"] = {
        "enabled": await get_service().sessions.get_agent_evolution_enabled(account_id)
    }
    if ctx.role == Role.ROOT:
        return settings
    return {
        key: value
        for key, value in settings.items()
        if key not in _ROOT_ONLY_ACCOUNT_CONFIG_SECTIONS
    }


def _agent_evolution_account_id(ctx: RequestContext) -> str:
    if ctx.role == Role.ROOT:
        return get_openviking_config().default_account
    return ctx.account_id


@router.get("/agent-evolution", deprecated=True)
@require_auth_root_or_admin
async def get_agent_evolution_status(
    request: Request,
    ctx: RequestContext = Depends(get_request_context),
):
    """Return the effective Agent Evolution switch for the caller's account."""
    account_id = _agent_evolution_account_id(ctx)
    await _check_account_exists(request, account_id)
    enabled = await get_service().sessions.get_agent_evolution_enabled(account_id)
    return Response(
        status="ok",
        result={"enabled": enabled, "account_id": account_id},
    )


@router.put("/agent-evolution", deprecated=True)
@require_auth_root_or_admin
async def set_agent_evolution_status(
    body: SetAgentEvolutionRequest,
    request: Request,
    ctx: RequestContext = Depends(get_request_context),
):
    """Persist and hot-reload Agent Evolution for the caller's account."""
    account_id = _agent_evolution_account_id(ctx)
    await _check_account_exists(request, account_id)
    service = get_service()
    if service.viking_fs is None:
        raise FailedPreconditionError("OpenViking service is not initialized.")
    runtime_config = _get_runtime_config_manager()
    try:
        await runtime_config.patch_account(
            account_id, {"agent_evolution": {"enabled": body.enabled}}
        )
    except (ConfigPatchError, ValueError) as exc:
        raise InvalidArgumentError(str(exc)) from exc
    enabled = await service.sessions.get_agent_evolution_enabled(account_id)
    return Response(
        status="ok",
        result={"enabled": enabled, "account_id": account_id},
    )


def _get_api_key_manager(request: Request, *, for_write: bool = False):
    """Return API key management operations for compatibility callers."""
    manager = get_api_key_manager_or_raise(request)
    if for_write:
        manager.require_writable()
    return manager


def _get_runtime_config_manager():
    """Return the live runtime config manager, or fail with a clear precondition."""
    service = get_service()
    manager = service.runtime_config_manager
    if manager is None:
        raise FailedPreconditionError("Runtime config manager is not initialized.")
    return manager


def _check_account_access(ctx: RequestContext, account_id: str) -> None:
    """Non-ROOT callers can only operate on their own account."""
    if ctx.role != Role.ROOT and ctx.account_id != account_id:
        raise PermissionDeniedError(f"{ctx.role} can only access account: {ctx.account_id}")


async def _reject_non_root_global_target(
    request: Request,
    ctx: RequestContext,
    account_id: str,
    user_id: str,
) -> None:
    """Only ROOT may manage a GLOBAL identity; other roles may only observe it."""
    if ctx.role == Role.ROOT:
        return
    manager = getattr(request.app.state, "api_key_manager", None)
    if manager is None:
        return
    user = await manager.get_user_membership(account_id, user_id)
    if user is not None and user["role"] == Role.GLOBAL:
        raise PermissionDeniedError("Only ROOT can manage GLOBAL identities")


async def _reject_global_role_change_target(
    request: Request,
    account_id: str,
    user_id: str,
) -> None:
    """GLOBAL identities are creation-only and cannot be promoted or demoted."""
    manager = getattr(request.app.state, "api_key_manager", None)
    if manager is None:
        return
    user = await manager.get_user_membership(account_id, user_id)
    if user is not None and user["role"] == Role.GLOBAL:
        raise InvalidArgumentError(
            "GLOBAL identities cannot change roles; delete and recreate instead."
        )


async def _check_account_exists(request: Request, account_id: str):
    manager = getattr(request.app.state, "api_key_manager", None)
    if manager is None:
        return None
    account = await manager.get_account(account_id)
    if account is None:
        raise NotFoundError(account_id, "account")
    if account["status"] != "active":
        raise FailedPreconditionError(
            "Account is not active",
            details={"task_id": account.get("task_id")},
        )
    return manager


async def _account_settings_result(
    account_id: str,
    acl_setting: Any,
    overrides: dict,
) -> dict:
    """Build the account settings response.

    ``settings`` is the effective view of the two legacy switches; ``overrides``
    projects only their explicit account values to preserve the original response.
    """
    enabled = await get_service().sessions.get_agent_evolution_enabled(account_id)
    legacy_overrides = {
        key: overrides[key] for key in ("agent_evolution", "acl") if key in overrides
    }
    return {
        "account_id": account_id,
        "settings": {
            "agent_evolution": {
                "enabled": enabled,
            },
            "acl": {
                "enabled": acl_setting.enabled if acl_setting is not None else False,
            },
        },
        "overrides": legacy_overrides,
    }


def _has_initial_user_config(user_config: UserConfig | None) -> bool:
    return bool(
        user_config
        and (
            user_config.add_targets.resource_uri
            or user_config.add_targets.skill_uri
            or user_config.memory_policy
            or user_config.ttl is not None
            or user_config.privacy.model_dump(exclude_none=True)
            or "team_compile_status" in user_config.model_fields_set
        )
    )


async def _write_initial_user_config(
    service,
    user_ctx: RequestContext,
    user_config: UserConfig | None,
    *,
    lease_ref: object | None = None,
) -> None:
    if not _has_initial_user_config(user_config):
        return
    await write_user_config(
        service.viking_fs,
        user_ctx,
        user_config,
        lease_ref=lease_ref,
    )


async def _rollback_account_creation(
    service,
    manager,
    account_id: str,
    runtime_config,
    deletion_service=None,
    actor: RequestContext | None = None,
) -> None:
    """Compensate resources created after the account registry entry.

    Account creation and its initial API key are committed atomically by the
    AccountStore. This covers the later workspace, user-config and runtime-config
    steps when one of them fails.
    """
    if deletion_service is not None and actor is not None:
        try:
            await deletion_service.delete_now(account_id, actor=actor)
            return
        except Exception as exc:
            logger.info(
                "Synchronous account cleanup failed; durable deletion remains queued",
                extra={"account_id": account_id, "error_type": type(exc).__name__},
            )
            return

    rollback_errors: list[Exception] = []
    try:
        await service.release_account_vector_resources(account_id)
    except Exception as exc:
        rollback_errors.append(exc)
        logger.debug(
            "Account rollback vector resource release failed",
            extra={"account_id": account_id, "error_type": type(exc).__name__},
        )
    if runtime_config is not None:
        try:
            await runtime_config.delete_account(account_id)
        except Exception as exc:
            rollback_errors.append(exc)
            logger.debug(
                "Account rollback runtime config cleanup failed",
                extra={"account_id": account_id, "error_type": type(exc).__name__},
            )

    viking_fs = getattr(service, "viking_fs", None)
    agfs = getattr(viking_fs, "_async_agfs", None)
    if agfs is not None:
        try:
            await agfs.rm(f"/local/{account_id}", recursive=True)
        except Exception as exc:
            rollback_errors.append(exc)
            logger.debug(
                "Account rollback workspace cleanup failed",
                extra={"account_id": account_id, "error_type": type(exc).__name__},
            )

    try:
        await manager.delete_account(account_id)
    except Exception as exc:
        rollback_errors.append(exc)
        logger.debug(
            "Account rollback registry cleanup failed",
            extra={"account_id": account_id, "error_type": type(exc).__name__},
        )

    if rollback_errors:
        logger.error(
            "Account creation rollback incomplete",
            extra={
                "account_id": account_id,
                "failed": len(rollback_errors),
                "error_type": type(rollback_errors[0]).__name__,
            },
        )


async def _rollback_user_creation(
    request: Request,
    account_id: str,
    user_id: str,
    actor: RequestContext,
) -> None:
    """Compensate a partially registered user.

    The identity and its API key are committed atomically by the AccountStore
    (``register_user``). This covers the workspace and user-config steps that
    follow, mirroring the account-creation rollback above: the deletion service
    revokes the identity immediately and ensures the durable cleanup task
    exists, so a failed registration cannot leave a half-initialized user
    that neither works nor can be re-registered.
    """
    deletion_service = getattr(request.app.state, "deletion_service", None)
    if deletion_service is None:
        logger.error("User registration rollback unavailable: no deletion service")
        return
    try:
        await deletion_service.delete(account_id, user_id, actor=actor)
    except Exception as exc:
        logger.error(
            "User registration rollback failed; manual cleanup may be required",
            extra={"error_type": type(exc).__name__},
        )


async def _check_user_exists(request: Request, account_id: str, user_id: str, manager=None) -> None:
    manager = manager or _get_api_key_manager(request)
    if await manager.get_user_for_management(account_id, user_id) is None:
        raise NotFoundError(user_id, "user")


def _user_settings_result(
    ctx: RequestContext,
    user_config: UserConfig,
    server_config: ServerConfig,
) -> dict:
    memory_policy_config = (
        user_config.memory_policy
        if user_config.memory_policy is not None
        else server_config.user_config_defaults.memory_policy
    )
    memory_policy = MemoryPolicy.default().to_dict()
    memory_policy.update(memory_policy_config or {})
    if memory_policy.get("memory_types") is None:
        memory_policy["memory_types"] = sorted(
            get_default_registry().list_names(include_disabled=False)
        )
    add_targets = resolve_add_targets(resolve_user_add_targets(user_config, server_config), ctx=ctx)
    return {
        "account_id": ctx.account_id,
        "user_id": ctx.user.user_id,
        "team_compile_status": user_config.team_compile_status,
        "add_targets": {
            "resource_uri": add_targets.resource_uri,
            "skill_uri": add_targets.skill_uri,
        },
        "memory_policy": memory_policy,
        "ttl": user_config.ttl.model_dump(by_alias=True, exclude_none=True)
        if user_config.ttl is not None
        else None,
        "privacy": asdict(
            resolve_user_privacy(user_config.privacy, server_config.user_config_defaults.privacy)
        ),
    }


# ---- Account endpoints ----


@router.post("/accounts")
@require_auth_root
async def create_account(
    body: CreateAccountRequest,
    request: Request,
    ctx: RequestContext = Depends(get_request_context),
):
    """Create a new account (workspace) with its first admin user."""
    validate_config_input(body.settings)
    service = get_service()
    account_ctx = RequestContext(
        user=UserIdentifier(body.account_id, body.admin_user_id),
        role=Role.ADMIN,
    )
    validate_config_input(body.user_config)
    # Reject bad initial config before any storage is created, so a failed
    # create leaves nothing behind. This validates the active account runtime
    # field surface and inherited vector configuration without persisting.
    runtime_config = _get_runtime_config_manager()
    try:
        runtime_config.validate_initial_settings(body.account_id, body.settings or {})
    except (ConfigPatchError, ValueError) as exc:
        raise InvalidArgumentError(str(exc)) from exc
    manager = _get_api_key_manager(request, for_write=True)
    user_key = None
    account_created = False
    try:
        async with service.account_workspace_lock(account_ctx) as lease:
            user_key = await manager.create_account(
                body.account_id,
                body.admin_user_id,
                seed=body.seed,
                lease_ref=lease,
            )
            account_created = True
            if body.settings and runtime_config is not None:
                # Persist the pre-validated override.
                await runtime_config.patch_account(
                    body.account_id,
                    body.settings,
                    creating=True,
                    lease_ref=lease,
                )
            await service.initialize_account_workspace(account_ctx, lease_ref=lease)
            await _write_initial_user_config(
                service,
                account_ctx,
                body.user_config,
                lease_ref=lease,
            )
    except BaseException:
        if account_created:
            await _rollback_account_creation(
                service,
                manager,
                body.account_id,
                runtime_config,
                deletion_service=getattr(request.app.state, "deletion_service", None),
                actor=ctx,
            )
        raise
    result = {
        "account_id": body.account_id,
        "admin_user_id": body.admin_user_id,
    }
    if should_expose_user_key(request):
        result["user_key"] = user_key
    return Response(status="ok", result=result)


@router.get("/accounts")
@require_auth_root
async def list_accounts(
    request: Request,
    name: str | None = None,
    limit: int | None = Query(None, ge=1, description="Page size; omit to return all"),
    page: int = Query(1, ge=1, description="1-based page number (requires limit)"),
    query: str | None = Query(None, description="Case-insensitive account id substring"),
    ctx: RequestContext = Depends(get_request_context),
):
    """List accounts in creation order. `name` supports wildcard (* and ?) matching."""
    accounts = await _get_api_key_manager(request).list_accounts(
        name_filter=name, limit=limit, page=page, query_filter=query
    )
    return Response(status="ok", result=accounts)


@router.get("/metric-inventory")
@require_auth_root
async def metric_inventory(
    request: Request,
    account_id: str | None = None,
    page_size: int = Query(500, ge=1, le=1000),
    ctx: RequestContext = Depends(get_request_context),
):
    """Stream metadata only for an offline scan; requires the existing ROOT authentication."""
    from fastapi.responses import StreamingResponse

    from openviking.observability.reporting.inventory import inventory_lines

    manager = _get_api_key_manager(request)
    return StreamingResponse(
        inventory_lines(get_service(), manager, account_id=account_id, page_size=page_size),
        media_type="application/x-ndjson",
    )


@router.get("/accounts/{account_id}")
@require_auth_root
async def get_account(
    request: Request,
    account_id: str,
    ctx: RequestContext = Depends(get_request_context),
):
    """Return credential-free metadata for one account, or 404 if absent."""
    account = await _get_api_key_manager(request).get_account(account_id)
    if account is None:
        raise NotFoundError(account_id, "account")
    return Response(status="ok", result=account)


@router.post("/migrate", status_code=400)
@require_auth_root
async def migrate_data(
    request: Request,
    ctx: RequestContext = Depends(get_request_context),
):
    """Reserve the ROOT migration endpoint without running a migration."""
    raise InvalidArgumentError("Data migration is not currently supported.")


@router.delete("/accounts/{account_id}", status_code=202)
@require_auth_root
async def delete_account(
    request: Request,
    account_id: str = Path(..., description="Account ID"),
    ctx: RequestContext = Depends(get_request_context),
):
    """Revoke an account and submit durable cleanup of its data."""
    _get_api_key_manager(request, for_write=True)
    deletion_service = request.app.state.deletion_service
    if deletion_service is None:
        raise FailedPreconditionError("Deletion service is not initialized.")
    result = await deletion_service.delete(account_id, actor=ctx)
    return Response(status="ok", result=result)


@router.get("/accounts/{account_id}/settings", deprecated=True)
@require_auth_root_or_admin
async def get_account_settings(
    request: Request,
    account_id: str = Path(..., description="Account ID"),
    ctx: RequestContext = Depends(get_request_context),
):
    """Return the original effective-switch and override response shape."""
    _check_account_access(ctx, account_id)
    await _check_account_exists(request, account_id)
    runtime_config = _get_runtime_config_manager()
    acl_setting = await runtime_config.get_account(account_id, "acl")
    overrides = await runtime_config.get_settings(ConfigScope.account(account_id))
    return Response(
        status="ok",
        result=await _account_settings_result(account_id, acl_setting, overrides),
    )


@router.patch("/accounts/{account_id}/settings", deprecated=True)
@require_auth_root_or_admin
async def patch_account_settings(
    request: Request,
    body: LegacyAccountSettingsPatch,
    account_id: str = Path(..., description="Account ID"),
    ctx: RequestContext = Depends(get_request_context),
):
    """Apply the original account settings semantics through the new manager.

    Missing and null fields are both no-ops. Present objects replace the legacy
    section after model validation; notably an empty ACL object means disabled.
    """
    _check_account_access(ctx, account_id)
    await _check_account_exists(request, account_id)
    service = get_service()
    if service.viking_fs is None:
        raise FailedPreconditionError("OpenViking service is not initialized.")
    runtime_config = _get_runtime_config_manager()
    patch = body.model_dump(exclude_none=True)
    try:
        if patch:
            await runtime_config.patch_account(account_id, patch)
    except (ConfigPatchError, ValueError) as exc:
        raise InvalidArgumentError(str(exc)) from exc
    acl_setting = await runtime_config.get_account(account_id, "acl")
    overrides = await runtime_config.get_settings(ConfigScope.account(account_id))
    return Response(
        status="ok",
        result=await _account_settings_result(account_id, acl_setting, overrides),
    )


# ---- Runtime configuration -------------------------------------------------


@router.get("/accounts/{account_id}/configuration")
@require_auth_root_or_admin
async def get_account_configuration(
    request: Request,
    account_id: str = Path(..., description="Account ID"),
    path: Optional[str] = Query(None),
    ctx: RequestContext = Depends(get_request_context),
):
    """Return account settings with the effective Agent Evolution switch."""
    _check_account_access(ctx, account_id)
    manager = await _check_account_exists(request, account_id)
    result = {
        "account_id": account_id,
        "settings": await _account_configuration_settings(ctx, account_id),
    }
    if path is not None:
        from openviking.config.ttl import resolve_effective_ttl, validate_ttl_root
        from openviking.core.namespace import uri_parts

        try:
            validate_ttl_root(path, allow_peer_scope=True)
        except ValueError as exc:
            raise InvalidArgumentError(str(exc)) from exc
        user_id = uri_parts(path)[1]
        await _reject_non_root_global_target(request, ctx, account_id, user_id)
        await _check_user_exists(request, account_id, user_id, manager)
        user_ctx = RequestContext(user=UserIdentifier(account_id, user_id), role=Role.USER)
        config = await read_user_config(get_service().viking_fs, user_ctx)
        policy = await _get_runtime_config_manager().resolve_account(
            account_id,
            lambda v: resolve_effective_ttl(v.cluster.ttl, v.account.ttl, path, config.ttl),
        )
        result["user_ttl"] = (
            config.ttl.model_dump(by_alias=True, exclude_none=True) if config.ttl else None
        )
        result["path"] = path
        result["effective_policy"] = policy.days if policy.enabled else "disabled"
    return Response(
        status="ok",
        result=result,
    )


# ---- Account memory templates ----


async def _memory_template_service(request: Request, ctx: RequestContext, account_id: str):
    _check_account_access(ctx, account_id)
    await _check_account_exists(request, account_id)
    service = get_service()
    if service.viking_fs is None:
        raise FailedPreconditionError("OpenViking service is not initialized.")
    return service


@router.get("/accounts/{account_id}/memory-templates")
@require_auth_root_or_admin
async def list_memory_templates(
    request: Request,
    account_id: str,
    ctx: RequestContext = Depends(get_request_context),
):
    """List full defaults and account overrides for the six editable memory templates."""
    service = await _memory_template_service(request, ctx, account_id)
    registry = get_default_registry()
    names = list(EDITABLE_MEMORY_TEMPLATE_FIELDS)
    templates = await asyncio.gather(
        *(read_account_memory_template(service.viking_fs, account_id, name) for name in names)
    )
    return Response(
        status="ok",
        result={
            "account_id": account_id,
            "templates": [
                memory_template_result(registry, template, name)
                for name, template in zip(names, templates, strict=True)
            ],
        },
    )


@router.get("/accounts/{account_id}/memory-templates/{memory_type}")
@require_auth_root_or_admin
async def get_memory_template(
    request: Request,
    account_id: str,
    memory_type: str,
    ctx: RequestContext = Depends(get_request_context),
):
    """Read one template's full defaults and effective account configuration."""
    service = await _memory_template_service(request, ctx, account_id)
    registry = get_default_registry()
    default_memory_template(registry, memory_type)
    config = await read_account_memory_template(service.viking_fs, account_id, memory_type)
    return Response(
        status="ok",
        result={
            "account_id": account_id,
            **memory_template_result(registry, config, memory_type),
        },
    )


@router.put("/accounts/{account_id}/memory-templates/{memory_type}")
@require_auth_root_or_admin
async def put_memory_template(
    request: Request,
    account_id: str,
    memory_type: str,
    body: dict = Body(...),
    ctx: RequestContext = Depends(get_request_context),
):
    """Fill omitted values from deployment defaults and publish a complete YAML template."""
    service = await _memory_template_service(request, ctx, account_id)
    registry = get_default_registry()
    config = await update_account_memory_template(
        service.viking_fs, account_id, memory_type, body, registry
    )
    return Response(
        status="ok",
        result={
            "account_id": account_id,
            **memory_template_result(registry, config, memory_type),
        },
    )


@router.delete("/accounts/{account_id}/memory-templates/{memory_type}")
@require_auth_root_or_admin
async def reset_memory_template(
    request: Request,
    account_id: str,
    memory_type: str,
    ctx: RequestContext = Depends(get_request_context),
):
    """Remove one template override without rewriting existing memories."""
    service = await _memory_template_service(request, ctx, account_id)
    registry = get_default_registry()
    config = await update_account_memory_template(
        service.viking_fs, account_id, memory_type, None, registry
    )
    return Response(
        status="ok",
        result={
            "account_id": account_id,
            **memory_template_result(registry, config, memory_type),
        },
    )


@router.patch("/accounts/{account_id}/configuration")
@require_auth_root_or_admin
async def patch_account_configuration(
    body: ConfigPatchRequest,
    request: Request,
    account_id: str = Path(..., description="Account ID"),
    ctx: RequestContext = Depends(get_request_context),
):
    """Apply a three-state PATCH to the account configuration layer."""
    _check_account_access(ctx, account_id)
    await _check_account_exists(request, account_id)
    _authorize_account_config_patch(ctx, body.settings)
    validate_config_input(body.settings)
    try:
        if "ttl" in body.settings:
            from openviking.ttl.wiring import get_ttl_adapter

            await get_ttl_adapter().patch_configuration(body.settings, account_id)
        else:
            await _get_runtime_config_manager().patch_account(account_id, body.settings)
    except (ConfigPatchError, ValueError) as exc:
        raise InvalidArgumentError(str(exc)) from exc
    return Response(
        status="ok",
        result={
            "account_id": account_id,
            "settings": await _account_configuration_settings(ctx, account_id),
        },
    )


class ModelConnectionTestRequest(BaseModel):
    kind: Literal["vlm", "embedding"]
    config: dict[str, Any]
    fallback: dict[str, Any] = Field(default_factory=dict)
    thinking: bool | None = None
    mode: Literal["dense", "sparse", "hybrid"] = "dense"


@router.post("/configuration/test-model", include_in_schema=False)
@require_auth_root
async def test_model_configuration(
    body: ModelConnectionTestRequest,
    request: Request,
    response: HTTPResponse,
    ctx: RequestContext = Depends(get_request_context),
):
    """Private Studio operation; drafts are never saved or installed at runtime."""
    from openviking.server.model_connection_test import probe_model

    response.headers["Cache-Control"] = "no-store"
    result = await probe_model(body.kind, body.config, body.fallback, body.thinking, body.mode)
    return Response(status="ok", result=result)


@router.get("/configuration")
@require_auth_root
async def get_cluster_configuration(
    request: Request,
    response: HTTPResponse,
    source: str = Query("runtime", pattern="^(runtime|file)$"),
    account_id: str | None = Query(None),
    ctx: RequestContext = Depends(get_request_context),
):
    """Return the cluster layer's explicit runtime configuration."""
    runtime_config = _get_runtime_config_manager()
    if source == "file":
        from openviking.config.config_file import read_config_file

        response.headers["Cache-Control"] = "no-store"
        try:
            result = await asyncio.to_thread(
                read_config_file, getattr(request.app.state, "server_config_overrides", None)
            )
        except (ValueError, OSError) as exc:
            raise FailedPreconditionError(
                "Cannot read the server startup configuration file"
            ) from exc
        cluster = await runtime_config.get_settings(ConfigScope.cluster())
        account = (
            await runtime_config.get_settings(ConfigScope.account(account_id)) if account_id else {}
        )
        model_kinds = ("vlm", "embedding", "query_planner", "rerank")
        result["overrides"] = {
            "cluster": [key for key in model_kinds if (cluster or {}).get(key) is not None],
            "account": [key for key in model_kinds if (account or {}).get(key) is not None],
        }
        result["restart"] = request.app.state.restart_controller.status()
        return Response(status="ok", result=result)
    settings = await runtime_config.get_settings(ConfigScope.cluster())
    return Response(status="ok", result={"settings": settings})


class RestartRequest(BaseModel):
    revision: str = Field(min_length=1)


@router.post("/restart", status_code=202)
@require_auth_root
async def restart_server(
    body: RestartRequest,
    request: Request,
    background_tasks: BackgroundTasks,
    response: HTTPResponse,
    ctx: RequestContext = Depends(get_request_context),
):
    from openviking.config.config_file import preview_config_file, read_config_file

    controller = request.app.state.restart_controller
    server_overrides = getattr(request.app.state, "server_config_overrides", None)
    if controller.shutdown is None:
        raise FailedPreconditionError(
            "Remote restart requires the single-worker openviking-server CLI"
        )
    async with controller.lock:
        try:
            config = await asyncio.to_thread(read_config_file, server_overrides)
            if config["revision"] != body.revision:
                raise ValueError("ov.conf changed; reload before restarting")
            await asyncio.to_thread(preview_config_file, config["content"], {}, server_overrides)
            if controller.recovery is not None and not controller.requested:
                await asyncio.to_thread(controller.recovery.prepare, body.revision)
        except ValueError as exc:
            raise InvalidArgumentError(str(exc)) from exc
        except OSError as exc:
            raise FailedPreconditionError(
                "Cannot read the server startup configuration file"
            ) from exc
        # Runs after the accepted response has been sent. Uvicorn drains active
        # requests and the CLI cleans up its managed Bot before replacing itself.
        result = controller.request()
        background_tasks.add_task(controller.stop)
        response.headers["Cache-Control"] = "no-store"
        return Response(status="ok", result=result)


@router.patch("/configuration")
@require_auth_root
async def patch_cluster_configuration(
    body: ConfigPatchRequest,
    request: Request,
    response: HTTPResponse,
    source: str = Query("runtime", pattern="^(runtime|file)$"),
    dry_run: bool = Query(False),
    ctx: RequestContext = Depends(get_request_context),
):
    """Apply a three-state PATCH to the cluster configuration layer."""
    validate_config_input(body.settings, body.content)
    if dry_run and (source != "file" or body.content is None):
        raise InvalidArgumentError("dry_run requires source=file and full file content")
    if source == "file":
        from openviking.config.config_file import preview_config_file, save_config_file

        server_overrides = getattr(request.app.state, "server_config_overrides", None)
        async with request.app.state.restart_controller.lock:
            if request.app.state.restart_controller.requested:
                raise FailedPreconditionError("Server restart is already in progress")
            response.headers["Cache-Control"] = "no-store"
            try:
                if dry_run:
                    result = await asyncio.to_thread(
                        preview_config_file, body.content, body.settings, server_overrides
                    )
                else:
                    if body.content is None or body.settings:
                        raise ValueError("File saves require full content and no model settings")
                    result = await asyncio.to_thread(
                        save_config_file, body.content, body.revision or "", server_overrides
                    )
            except ValueError as exc:
                raise InvalidArgumentError(str(exc)) from exc
            except OSError as exc:
                raise FailedPreconditionError(
                    "Cannot write ov.conf; check file and directory permissions"
                ) from exc
            return Response(status="ok", result=result)
    if body.content is not None:
        raise InvalidArgumentError("Full file content requires source=file")
    runtime_config = _get_runtime_config_manager()
    try:
        if "ttl" in body.settings:
            from openviking.ttl.wiring import get_ttl_adapter

            await get_ttl_adapter().patch_configuration(body.settings)
        else:
            await runtime_config.patch_cluster(body.settings)
    except (ConfigPatchError, ValueError) as exc:
        raise InvalidArgumentError(str(exc)) from exc
    settings = await runtime_config.get_settings(ConfigScope.cluster())
    return Response(status="ok", result={"settings": settings})


# ---- User endpoints ----


@router.post("/accounts/{account_id}/users")
@require_auth_root_or_admin
async def register_user(
    body: RegisterUserRequest,
    request: Request,
    account_id: str = Path(..., description="Account ID"),
    ctx: RequestContext = Depends(get_request_context),
):
    """Register a new user in an account."""
    _check_account_access(ctx, account_id)
    resolved_role = validate_account_user_creation_role(body.role)
    if resolved_role == Role.GLOBAL and ctx.role != Role.ROOT:
        raise PermissionDeniedError("Only ROOT can create GLOBAL identities")
    service = get_service()
    user_ctx = RequestContext(
        user=UserIdentifier(account_id, body.user_id),
        role=resolved_role,
    )
    validate_config_input(body.user_config)
    manager = _get_api_key_manager(request, for_write=True)
    user_key = await manager.register_user(
        account_id,
        body.user_id,
        str(resolved_role),
        seed=body.seed,
    )
    try:
        await service.initialize_user_directories(user_ctx)
        await _write_initial_user_config(service, user_ctx, body.user_config)
    except BaseException:
        # Same compensation contract as create_account: the identity above is
        # already committed, so a failure in the workspace/config steps must
        # revoke it instead of leaving a half-initialized user behind.
        await _rollback_user_creation(request, account_id, body.user_id, ctx)
        raise
    result = {
        "account_id": account_id,
        "user_id": body.user_id,
    }
    if should_expose_user_key(request):
        result["user_key"] = user_key
    return Response(status="ok", result=result)


@router.get("/accounts/{account_id}/users")
@require_auth_role(Role.ROOT, Role.ADMIN, Role.USER)
async def list_users(
    request: Request,
    account_id: str = Path(..., description="Account ID"),
    limit: int | None = Query(None, ge=1, description="Page size; omit to return all"),
    include_credentials: bool = Query(
        True,
        description=(
            "Include credentials: ROOT receives all plaintext keys; ADMIN receives its own "
            "key and masked prefixes for others; USER receives only its own key; "
            "false returns only availability"
        ),
    ),
    name: str | None = None,
    role: str | None = None,
    page: int = Query(1, ge=1, description="1-based page number (requires limit)"),
    query: str | None = Query(None, description="Case-insensitive username substring"),
    include_summary: bool = Query(
        False, description="Return users, matching total and account statistics"
    ),
    ctx: RequestContext = Depends(get_request_context),
):
    """List users in an account, in creation order. `name` supports wildcard (* and ?) matching."""
    _check_account_access(ctx, account_id)
    manager = _get_api_key_manager(request)
    expose_key = should_expose_user_key(request) or not include_credentials
    if ctx.role == Role.USER:
        expose_key = expose_key and is_personal_api_key_auth(request, ctx)
    users = await manager.list_users_page(
        account_id,
        limit=limit,
        name_filter=name,
        role_filter=role,
        expose_key=expose_key,
        mask_keys=include_credentials and ctx.role != Role.ROOT,
        hide_other_keys=ctx.role == Role.USER,
        viewer_account_id=ctx.account_id,
        viewer_user_id=ctx.user.user_id,
        page=page,
        query_filter=query,
    )
    if not include_credentials:
        users["users"] = [
            {
                "user_id": user["user_id"],
                "role": user["role"],
                # A key prefix identifies a hash-only credential, which cannot
                # be supplied to server-side Gateway or Bot Studio bindings.
                **(
                    {"api_key_available": bool(user.get("api_key"))}
                    if ctx.role != Role.USER or user["user_id"] == ctx.user.user_id
                    else {}
                ),
            }
            for user in users["users"]
        ]
    if ctx.role == Role.USER:
        users.pop("key_count", None)
    return Response(status="ok", result=users if include_summary else users["users"])


@router.get("/accounts/{account_id}/users/{user_id}")
@require_auth_root_or_admin
async def get_user(
    request: Request,
    account_id: str = Path(..., description="Account ID"),
    user_id: str = Path(..., description="User ID"),
    ctx: RequestContext = Depends(get_request_context),
):
    """Return one user's credential-free membership info, or 404 if absent.

    Deliberately returns only ``user_id`` and ``role``; it never exposes
    ``api_key`` or ``key_prefix``.
    """
    _check_account_access(ctx, account_id)
    user = await _get_api_key_manager(request).get_user_membership(account_id, user_id)
    if user is None:
        raise NotFoundError(user_id, "user")
    return Response(status="ok", result={"user_id": user_id, "role": user["role"]})


@router.get("/accounts/{account_id}/users/{user_id}/settings")
@require_auth_role(Role.ROOT, Role.ADMIN, Role.USER)
async def get_user_settings(
    request: Request,
    account_id: str = Path(..., description="Account ID"),
    user_id: str = Path(..., description="User ID"),
    ctx: RequestContext = Depends(get_request_context),
):
    """Return effective User settings and explicit TTL."""
    _check_account_access(ctx, account_id)
    if ctx.role == Role.USER and user_id != ctx.user.user_id:
        raise PermissionDeniedError("USER can only access their own settings")
    await _reject_non_root_global_target(request, ctx, account_id, user_id)
    manager = await _check_account_exists(request, account_id)
    await _check_user_exists(request, account_id, user_id, manager)
    service = get_service()
    if service.viking_fs is None:
        raise FailedPreconditionError("OpenViking service is not initialized.")
    user_ctx = RequestContext(
        user=UserIdentifier(account_id, user_id),
        role=Role.USER,
    )
    user_config = await read_user_config(service.viking_fs, user_ctx)
    return Response(
        status="ok",
        result=_user_settings_result(
            user_ctx,
            user_config,
            request.app.state.config,
        ),
    )


@router.patch("/accounts/{account_id}/users/{user_id}/settings")
@require_auth_role(Role.ROOT, Role.ADMIN, Role.USER)
async def patch_user_settings(
    body: UserSettingsPatch,
    request: Request,
    account_id: str = Path(..., description="Account ID"),
    user_id: str = Path(..., description="User ID"),
    ctx: RequestContext = Depends(get_request_context),
):
    """Patch User settings without restarting."""
    _check_account_access(ctx, account_id)
    if ctx.role == Role.USER and user_id != ctx.user.user_id:
        raise PermissionDeniedError("USER can only access their own settings")
    await _reject_non_root_global_target(request, ctx, account_id, user_id)
    manager = await _check_account_exists(request, account_id)
    await _check_user_exists(request, account_id, user_id, manager)
    service = get_service()
    if service.viking_fs is None:
        raise FailedPreconditionError("OpenViking service is not initialized.")
    user_ctx = RequestContext(
        user=UserIdentifier(account_id, user_id),
        role=Role.USER,
    )
    from openviking.server.user_config import patch_user_config

    validate_config_input(body)
    user_config = await patch_user_config(service.viking_fs, user_ctx, body)
    return Response(
        status="ok",
        result=_user_settings_result(
            user_ctx,
            user_config,
            request.app.state.config,
        ),
    )


@router.delete("/accounts/{account_id}/users/{user_id}", status_code=202)
@require_auth_root_or_admin
async def remove_user(
    request: Request,
    account_id: str = Path(..., description="Account ID"),
    user_id: str = Path(..., description="User ID"),
    ctx: RequestContext = Depends(get_request_context),
):
    """Revoke a user and start durable cleanup of their owned data."""
    _check_account_access(ctx, account_id)
    await _reject_non_root_global_target(request, ctx, account_id, user_id)
    _get_api_key_manager(request, for_write=True)
    deletion_service = request.app.state.deletion_service
    if deletion_service is None:
        raise FailedPreconditionError("Deletion service is not initialized.")
    result = await deletion_service.delete(account_id, user_id, actor=ctx)
    return Response(status="ok", result=result)


@router.put("/accounts/{account_id}/users/{user_id}/role")
@require_auth_root_or_admin
async def set_user_role(
    body: SetRoleRequest,
    request: Request,
    account_id: str = Path(..., description="Account ID"),
    user_id: str = Path(..., description="User ID"),
    ctx: RequestContext = Depends(get_request_context),
):
    """Change an account user's role for identity management operations only.

    ROOT may manage any account; ADMIN may manage only its own account.
    Supports USER <-> ADMIN changes, including promotion and demotion.
    GLOBAL identities are creation-only and cannot participate in role changes
    in either direction.
    Role input is case-insensitive; stored and returned roles are lowercase.
    """
    _check_account_access(ctx, account_id)
    await _reject_non_root_global_target(request, ctx, account_id, user_id)
    await _reject_global_role_change_target(request, account_id, user_id)
    role = body.role.lower()
    if role not in ACCOUNT_USER_ASSIGNABLE_ROLES:
        raise InvalidArgumentError("set_user_role only supports user and admin roles.")
    await _get_api_key_manager(request, for_write=True).set_role(account_id, user_id, role)
    return Response(
        status="ok",
        result={
            "account_id": account_id,
            "user_id": user_id,
            "role": role,
        },
    )


@router.post("/accounts/{account_id}/users/{user_id}/key")
@require_auth_role(Role.ROOT, Role.ADMIN, Role.USER)
async def regenerate_key(
    request: Request,
    body: RegenerateKeyRequest | None = Body(default=None),
    account_id: str = Path(..., description="Account ID"),
    user_id: str = Path(..., description="User ID"),
    ctx: RequestContext = Depends(get_request_context),
):
    """Regenerate a user's API key. Old key is immediately invalidated."""
    _check_account_access(ctx, account_id)
    await _reject_non_root_global_target(request, ctx, account_id, user_id)
    if ctx.role == Role.USER:
        if user_id != ctx.user.user_id:
            raise PermissionDeniedError("USER can only regenerate their own API key")
        if not is_personal_api_key_auth(request, ctx):
            raise PermissionDeniedError("Self-service key rotation requires a personal API key")
    manager = _get_api_key_manager(request, for_write=True)
    new_key = await manager.regenerate_key(
        account_id,
        user_id,
        seed=body.seed if body is not None else None,
        expected_api_key=ctx.api_key if ctx.role == Role.USER else None,
    )
    return Response(status="ok", result={"user_key": new_key})


# ---- Group endpoints ----


@router.get("/accounts/{account_id}/users/{user_id}/frozen-file")
@require_auth_root_or_admin
async def get_frozen_file(
    request: Request,
    account_id: str,
    user_id: str,
    path: str = Query(..., description="Literal path relative to the user root"),
    ctx: RequestContext = Depends(get_request_context),
):
    """Inspect only account authorization metadata, never the target file."""
    _check_account_access(ctx, account_id)
    await _reject_non_root_global_target(request, ctx, account_id, user_id)
    uri = frozen_file_uri(user_id, path)
    manager = _get_api_key_manager(request)
    await _check_account_exists(request, account_id)
    paths = await manager.get_frozen_files(account_id, user_id)
    return Response(
        status="ok",
        result={
            "account_id": account_id,
            "user_id": user_id,
            "path": path,
            "frozen": uri in paths,
        },
    )


@router.put("/accounts/{account_id}/users/{user_id}/frozen-file")
@require_auth_root_or_admin
async def set_frozen_file(
    request: Request,
    body: FrozenFileRequest,
    account_id: str,
    user_id: str,
    ctx: RequestContext = Depends(get_request_context),
):
    """Set persistent write protection without obtaining the user's data identity."""
    _check_account_access(ctx, account_id)
    await _reject_non_root_global_target(request, ctx, account_id, user_id)
    manager = _get_api_key_manager(request, for_write=True)
    await manager.set_frozen_file(account_id, user_id, body.path, body.frozen)
    logger.info(
        "Admin frozen file changed account=%s user=%s path=%s frozen=%s actor=%s",
        account_id,
        user_id,
        body.path,
        body.frozen,
        ctx.user.user_id,
    )
    return Response(
        status="ok",
        result={
            "account_id": account_id,
            "user_id": user_id,
            "path": body.path,
            "frozen": body.frozen,
        },
    )


@router.post("/accounts/{account_id}/groups")
@require_auth_root_or_admin
async def create_group(
    body: CreateGroupRequest,
    request: Request,
    account_id: str = Path(..., description="Account ID"),
    ctx: RequestContext = Depends(get_request_context),
):
    _check_account_access(ctx, account_id)
    result = await _get_api_key_manager(request, for_write=True).create_group(
        account_id, body.group_id
    )
    return Response(status="ok", result=result)


@router.get("/accounts/{account_id}/groups")
@require_auth_root_or_admin
async def list_groups(
    request: Request,
    account_id: str = Path(..., description="Account ID"),
    ctx: RequestContext = Depends(get_request_context),
):
    _check_account_access(ctx, account_id)
    result = await _get_api_key_manager(request).get_groups(account_id)
    return Response(status="ok", result=result)


@router.delete("/accounts/{account_id}/groups/{group_id}")
@require_auth_root_or_admin
async def delete_group(
    request: Request,
    account_id: str = Path(..., description="Account ID"),
    group_id: str = Path(..., description="Group ID"),
    ctx: RequestContext = Depends(get_request_context),
):
    _check_account_access(ctx, account_id)
    manager = _get_api_key_manager(request, for_write=True)
    for member_id in await manager.get_group_members(account_id, group_id):
        await _reject_non_root_global_target(request, ctx, account_id, member_id)
    await manager.delete_group(account_id, group_id)
    return Response(status="ok", result={"deleted": True})


@router.get("/accounts/{account_id}/groups/{group_id}/members")
@require_auth_root_or_admin
async def list_group_members(
    request: Request,
    account_id: str = Path(..., description="Account ID"),
    group_id: str = Path(..., description="Group ID"),
    ctx: RequestContext = Depends(get_request_context),
):
    _check_account_access(ctx, account_id)
    members = await _get_api_key_manager(request).get_group_members(account_id, group_id)
    return Response(status="ok", result={"group_id": group_id, "members": members})


@router.put("/accounts/{account_id}/groups/{group_id}/members")
@require_auth_root_or_admin
async def add_group_members(
    body: GroupMembersRequest,
    request: Request,
    account_id: str = Path(..., description="Account ID"),
    group_id: str = Path(..., description="Group ID"),
    ctx: RequestContext = Depends(get_request_context),
):
    """Add one or more users atomically; existing memberships are a no-op."""
    _check_account_access(ctx, account_id)
    for member_id in body.user_ids:
        await _reject_non_root_global_target(request, ctx, account_id, member_id)
    added = await _get_api_key_manager(request, for_write=True).add_group_members(
        account_id, group_id, body.user_ids
    )
    return Response(status="ok", result={"added": added})


@router.delete("/accounts/{account_id}/groups/{group_id}/members")
@require_auth_root_or_admin
async def remove_group_members(
    body: GroupMembersRequest,
    request: Request,
    account_id: str = Path(..., description="Account ID"),
    group_id: str = Path(..., description="Group ID"),
    ctx: RequestContext = Depends(get_request_context),
):
    """Remove users atomically; return whether any membership was removed."""
    _check_account_access(ctx, account_id)
    for member_id in body.user_ids:
        await _reject_non_root_global_target(request, ctx, account_id, member_id)
    removed = await _get_api_key_manager(request, for_write=True).remove_group_members(
        account_id, group_id, body.user_ids
    )
    return Response(status="ok", result={"removed": removed})
