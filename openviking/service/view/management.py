# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
from __future__ import annotations

import asyncio
from pathlib import Path

from openviking.server.api_keys.key_mgr import parse_api_key
from openviking.server.identity import RequestContext, Role
from openviking.service.view.model import (
    ROOT,
    Grant,
    Mount,
    MountSpec,
    MountTable,
    RequestView,
    ViewDefinition,
    view_name,
    visible_uri,
)
from openviking.service.view.store import ViewStore
from openviking_cli.exceptions import (
    InvalidArgumentError,
    NotFoundError,
    PermissionDeniedError,
    UnauthenticatedError,
)
from openviking_cli.session.user_id import UserIdentifier
from openviking_cli.utils.uri import VikingURI


def view_request(request):
    path = request.url.path.rstrip("/")
    return (
        "x-openviking-view" in request.headers
        or path == "/api/v1/views"
        or path.startswith("/api/v1/views/")
    )


async def capture_owner(request, identity):
    if identity.view_owner is None and view_request(request):
        store = repository(request)
        identity.view_owner = await asyncio.to_thread(
            store.owner, identity.account_id or "default", identity.user_id or "default"
        )


def repository(request) -> ViewStore:
    state = request.app.state
    config = state.config.account_store
    if config.provider != "sqlite":
        raise InvalidArgumentError("Views require the SQLite account store")
    if not hasattr(state, "view_store"):
        from openviking_cli.utils.config import get_openviking_config

        database = config.params.get("path")
        path = (
            Path(database).expanduser()
            if database
            else Path(get_openviking_config().storage.workspace).expanduser()
            / "_system"
            / "accounts.db"
        )
        state.view_store = ViewStore(path, state.service_name)
    return state.view_store


async def select_view(
    request, ctx: RequestContext, bound_name: str | None = None
) -> RequestContext:
    if not bound_name and "x-openviking-view" not in request.headers:
        return ctx
    names = request.headers.getlist("x-openviking-view")
    if len(names) > 1 or (names and bound_name and names[0] != bound_name):
        raise InvalidArgumentError("Specify one view")
    if names or bound_name:
        name = view_name(names[0] if names else bound_name)
        store = repository(request)
        try:
            if ctx.view_owner is None:
                ctx.view_owner = await asyncio.to_thread(
                    store.owner, ctx.account_id, ctx.user.user_id
                )
            table = await asyncio.to_thread(store.select, (ctx.view_owner, name))
        except NotFoundError:
            raise InvalidArgumentError("Unknown view") from None
        ctx.view = RequestView(table, getattr(request.app.state, "api_key_manager", None))
    return ctx


async def _credentials(keys, manager):
    source_users = {}
    for key in keys:
        try:
            account, user, _ = parse_api_key(key)
            before = await manager.view_source(account, user)
            identity = await manager.resolve_identity(key)
            after = await manager.view_source(account, user)
        except (ValueError, UnicodeError, UnauthenticatedError):
            raise PermissionDeniedError("Invalid source authorization") from None
        if (
            not before
            or before != after
            or (identity.account_id, identity.user_id) != (account, user)
        ):
            raise PermissionDeniedError("Invalid source authorization")
        source_users[account, user] = (identity, after[2])
    return source_users


async def _model(service, account):
    return (await service.vector_config_resolver.resolve(account)).embedding_profile


async def create_view(request, service, ctx, definition: ViewDefinition, keys):
    store = repository(request)
    name = view_name(definition.name)
    manager = getattr(request.app.state, "api_key_manager", None)
    if keys and manager is None:
        raise PermissionDeniedError("Source authorization requires an account registry")
    source_users = await _credentials(keys, manager)
    mounts = []
    foreign = set()
    normalized = []
    for spec in definition.mounts:
        if any(getattr(spec, k) is None for k in spec.model_fields_set):
            raise InvalidArgumentError("Mount values cannot be null")
        source = visible_uri(spec.source, ctx, source=True)
        target = visible_uri(spec.target or source, ctx)
        if ROOT in (source, target):
            raise InvalidArgumentError("Mount individual roots instead of viking://")
        account = spec.account or ctx.account_id
        parts = source[len(ROOT) :].split("/")
        grant = None
        if account != ctx.account_id:
            if parts[0] != "resources":
                raise PermissionDeniedError("Cross-account mounts require public resources")
            user = next(
                (
                    u
                    for (a, u), (i, _) in source_users.items()
                    if a == account and i.role == Role.ADMIN
                ),
                None,
            )
            foreign.add(account)
        elif parts[0] == "user" and len(parts) > 1:
            user = parts[1]
        else:
            user = ctx.user.user_id
        if (account, user) != (ctx.account_id, ctx.user.user_id):
            if (account, user) not in source_users:
                raise PermissionDeniedError("Source authorization required")
            if spec.access == "rw":
                raise PermissionDeniedError("External mounts are read-only")
            if spec.access == "inherit" and "access" in spec.model_fields_set:
                raise InvalidArgumentError("Use Access: ro for external mounts")
            grant = Grant(account, user, source_users[account, user][1], account != ctx.account_id)

        access = "ro" if grant else spec.access
        mounts.append(Mount(source, target, access, grant))
        normalized.append(MountSpec(From=source, To=target, Account=account, Access=access))
    table = MountTable.compile(name, mounts)
    if foreign:
        expected = await _model(service, ctx.account_id)
        for account in foreign:
            if await _model(service, account) != expected:
                raise InvalidArgumentError("Incompatible embedding models")
    checked = set()
    for mount in mounts:
        check = (mount.source, mount.grant, mount.access == "rw")
        if check in checked:
            continue
        source_ctx = ctx
        if mount.grant:
            identity, _ = source_users[mount.grant.source_user]
            source_ctx = RequestContext(
                UserIdentifier(*mount.grant.source_user),
                identity.role,
                group_ids=identity.group_ids or (),
                actor_peer_id=ctx.actor_peer_id,
            )
        if mount.source[len(ROOT) :] not in VikingURI.PUBLIC_SCOPES:
            stat = await service.fs.stat(mount.source, source_ctx)
            if not stat["isDir"]:
                raise InvalidArgumentError("Mount source must be a directory")
        if mount.access == "rw":
            await service.fs.ensure_write_access(mount.source, source_ctx)
        checked.add(check)
    definition = definition.model_copy(update={"mounts": normalized})
    await asyncio.to_thread(store.save, (ctx.view_owner, name), definition, table)
    return definition
