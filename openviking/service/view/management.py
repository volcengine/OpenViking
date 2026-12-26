# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
from __future__ import annotations

import asyncio
from dataclasses import replace
from pathlib import Path

from openviking.core.namespace import uri_parts
from openviking.server.api_keys.key_mgr import parse_api_key
from openviking.server.error_mapping import is_not_found_error
from openviking.server.identity import RequestContext, Role
from openviking.service.view.interfaces import check_interface, endpoint_name
from openviking.service.view.model import (
    MountTable,
    RequestView,
    ViewDefinition,
    at_mount,
    expand,
    may_be_missing,
    mount_error,
    mount_errors,
    normalize_mount,
    source_user,
    view_name,
)
from openviking.service.view.store import ViewStore
from openviking_cli.exceptions import (
    InvalidArgumentError,
    NotFoundError,
    PermissionDeniedError,
    UnauthenticatedError,
)
from openviking_cli.session.user_id import UserIdentifier


def view_request(request):
    path = request.url.path.rstrip("/")
    return (
        "x-openviking-view" in request.headers
        or path == "/api/v1/views"
        or path.startswith("/api/v1/views/")
    )


async def capture_owner(request, identity):
    if identity.view_owner is None and view_request(request):
        repository(request)
        identity.view_owner = await _owner(
            request, identity.account_id or "default", identity.user_id or "default"
        )


async def _owner(request, account, user) -> int:
    source = account, user
    snapshot = (await request.app.state.api_key_manager.view_sources([source]))[source]
    if not snapshot:
        if getattr(request.state, "registration_pending", False):
            raise PermissionDeniedError("This user is not registered yet. Retry in a few minutes")
        raise PermissionDeniedError("View owner unavailable")
    return snapshot[2]


def repository(request) -> ViewStore:
    state = request.app.state
    config = state.config.account_store
    if config.provider != "sqlite":
        raise InvalidArgumentError("Views require the SQLite account store")
    if getattr(state, "api_key_manager", None) is None:
        raise InvalidArgumentError("Views require authentication. Use api_key or trusted mode")
    if not hasattr(state, "view_store"):
        from openviking_cli.utils.config import get_openviking_config

        path = config.params.get("path") or (
            Path(get_openviking_config().storage.workspace) / "_system" / "accounts.db"
        )
        state.view_store = ViewStore(Path(path).expanduser(), state.service_name)
    return state.view_store


async def select_view(
    request, ctx: RequestContext, bound_name: str | None = None
) -> RequestContext:
    # Like other identity headers, a repeated header uses its first value.
    header = request.headers.get("x-openviking-view")
    if header is None and not bound_name:
        return ctx
    if header is not None and bound_name and header != bound_name:
        raise InvalidArgumentError("Specify one view")
    name = view_name(bound_name if header is None else header)
    store = repository(request)
    if ctx.view_owner is None:
        ctx.view_owner = await _owner(request, ctx.account_id, ctx.user.user_id)
    table = await asyncio.to_thread(
        store.select, (ctx.view_owner, name), ctx.account_id, ctx.user.user_id
    )
    ctx.view = RequestView(table, request.app.state.api_key_manager)
    check_interface(ctx, endpoint_name(request.scope.get("endpoint")))
    return ctx


async def _credentials(keys, manager):
    source_users = {}
    for key in keys:
        try:
            # Only keys that name their user, so not the root key or a legacy one.
            source = parse_api_key(key)[:2]
            identity = await manager.resolve_identity(key)
        except (ValueError, UnicodeError, UnauthenticatedError):
            raise PermissionDeniedError("Invalid source authorization") from None
        if identity.view_owner is None or (identity.account_id, identity.user_id) != source:
            raise PermissionDeniedError("Invalid source authorization")
        source_users[source] = identity
    return source_users


async def _model(service, account):
    return (await service.vector_config_resolver.resolve(account)).embedding_profile


async def _check_name(viking_fs, target, ctx):
    """A mounted directory must not hide one the owner already has, even an unreadable one."""
    path = viking_fs._uri_to_path(target, ctx=ctx)
    top = path[: -len(target.partition("//")[2])]
    while len(path) > len(top):
        try:
            stat = await viking_fs._async_agfs.stat(path)
        except Exception as exc:
            if not is_not_found_error(exc):
                raise
            path = path.rpartition("/")[0]
            continue
        if path == viking_fs._uri_to_path(target, ctx=ctx):
            raise InvalidArgumentError(f"{target} already exists. Choose another name")
        if not stat.get("isDir", stat.get("is_dir")):
            raise InvalidArgumentError(f"A parent of {target} is a file")
        return


async def create_view(request, service, ctx, definition: ViewDefinition, keys) -> dict:
    store = repository(request)
    name = view_name(definition.name)
    manager = request.app.state.api_key_manager
    source_users = await _credentials(keys, manager)
    owner = ctx.account_id, ctx.user.user_id
    native = replace(ctx, view=None)
    mounts = [normalize_mount(spec, ctx, i) for i, spec in enumerate(definition.mounts)]
    grantors = {}
    for index, spec in enumerate(mounts):
        subscribed = source_user(spec, *owner)
        if subscribed is None or subscribed in grantors:
            continue
        account, user = subscribed
        for pair, identity in source_users.items():
            if pair == subscribed or (
                user is None and pair[0] == account and identity.role == Role.ADMIN
            ):
                grantors[subscribed] = {
                    "account": pair[0],
                    "user": pair[1],
                    "user_pk": identity.view_owner,
                }
                break
        else:
            needed = f"user {user}" if user else f"an administrator of account {account}"
            error = PermissionDeniedError(f"Source authorization required: add a key of {needed}")
            raise at_mount(index, "From", error)
    result = definition.model_copy(update={"mounts": mounts}).model_dump(by_alias=True)
    table = MountTable.load(result, list(grantors.values()), *owner)
    model = None
    checked = set()
    places = [(i, spec) for i, spec in enumerate(mounts) for _ in expand(spec.source)]
    for (index, spec), mount in zip(places, table.mounts.values(), strict=True):
        if not mount.in_place:
            with mount_errors(index, "To"):
                await _check_name(service.viking_fs, mount.target, native)
        if mount.grant and mount.grant.admin and spec.account not in checked:
            checked.add(spec.account)
            model = model or await _model(service, ctx.account_id)
            if await _model(service, spec.account) != model:
                raise mount_error(index, "Account", "Incompatible embedding models")
        check = (mount.source, mount.grant, mount.access == "rw")
        if check in checked:
            continue
        checked.add(check)
        source_ctx = native
        if mount.grant:
            identity = source_users[mount.grant.source_user]
            source_ctx = RequestContext(
                UserIdentifier(*mount.grant.source_user),
                identity.role,
                group_ids=identity.group_ids or (),
                actor_peer_id=ctx.actor_peer_id,
            )
        # The owner's top-level directories need no check. GLOBAL may not stat viking://user.
        if not (mount.in_place and len(uri_parts(mount.source)) == 1):
            with mount_errors(index, "From"):
                try:
                    stat = await service.fs.stat(mount.source, source_ctx)
                except NotFoundError:
                    if mount.grant or not may_be_missing(mount.source):
                        raise
                else:
                    if not stat["isDir"]:
                        raise InvalidArgumentError("Mount source must be a directory")
        if mount.access == "rw":
            with mount_errors(index, "Access"):
                await service.fs.ensure_write_access(mount.source, source_ctx)
    await asyncio.to_thread(
        store.save, (ctx.view_owner, name), result, list(grantors.values()), table
    )
    return result
