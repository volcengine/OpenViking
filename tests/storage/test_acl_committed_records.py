"""ACL 权限判定必须读已提交记录，不能由异步索引的旧快照放大权限。"""

from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from openviking.server.identity import RequestContext, Role
from openviking.storage.acl import AclAction, AclManager, acl_allows
from openviking.storage.vector_ids import vector_record_id
from openviking_cli.session.user_id import UserIdentifier


@pytest.mark.asyncio
@pytest.mark.parametrize("indexed", [False, True])
async def test_acl_resolve_reads_committed_permission_after_revoke(indexed):
    uri = "viking://resources/team/file.md"
    ctx = RequestContext(
        user=UserIdentifier(account_id="account", user_id="reader"), role=Role.USER
    )
    record_id = vector_record_id(ctx.account_id, uri, 2)
    committed = {
        "id": record_id,
        "uri": uri,
        "account_id": ctx.account_id,
        "acl_mode": "restricted",
        "acl_direct_grants": ["1:user:reader"],
        "acl_inherited_grants": ["none"],
    }
    stale = {**committed, "acl_direct_grants": ["7:user:reader"]}
    store = SimpleNamespace(
        scroll=AsyncMock(return_value=([stale] if indexed else [], None)),
        get_strict=AsyncMock(return_value=[committed]),
    )
    manager = AclManager(store)
    acl = await manager.resolve(uri, ctx)
    assert acl_allows(acl, ctx, AclAction.READ)
    assert not acl_allows(acl, ctx, AclAction.WRITE)
    assert not acl_allows(acl, ctx, AclAction.MANAGE)
    args, kwargs = store.get_strict.call_args
    assert {vector_record_id(ctx.account_id, uri, level) for level in (0, 1, 2)} <= set(args[0])
    assert kwargs["ctx"].account_id == ctx.account_id
    assert kwargs["ctx"].bypass_acl and kwargs["ctx"].data_access is None
    assert store.scroll.await_args.kwargs["output_fields"] == ["id", "uri"]


@pytest.mark.asyncio
async def test_acl_resolve_does_not_hide_committed_read_failure():
    ctx = RequestContext(
        user=UserIdentifier(account_id="account", user_id="reader"), role=Role.USER
    )
    store = SimpleNamespace(
        scroll=AsyncMock(return_value=([], None)),
        get_strict=AsyncMock(side_effect=OSError("backend unavailable")),
    )
    with pytest.raises(OSError, match="backend unavailable"):
        await AclManager(store).resolve("viking://resources/team", ctx)
    assert store.scroll.await_args.kwargs["output_fields"] == ["id", "uri"]


@pytest.mark.asyncio
async def test_acl_resolve_preserves_explicit_record_ids():
    uri = "viking://resources/team/file.md"
    ctx = RequestContext(
        user=UserIdentifier(account_id="account", user_id="reader"), role=Role.USER
    )
    row = {
        "id": "explicit-id",
        "uri": uri,
        "acl_mode": "restricted",
        "acl_direct_grants": ["1:user:reader"],
        "acl_inherited_grants": ["none"],
    }
    store = SimpleNamespace(
        scroll=AsyncMock(return_value=([{"id": row["id"], "uri": uri}], None)),
        get_strict=AsyncMock(return_value=[row, {**row, "uri": "viking://resources/other"}]),
    )
    acl = await AclManager(store).resolve(uri, ctx)
    assert acl_allows(acl, ctx, AclAction.READ)
    assert not acl_allows(acl, ctx, AclAction.WRITE)
    assert "explicit-id" in store.get_strict.await_args.args[0]


@pytest.mark.asyncio
async def test_acl_initial_record_inherits_authoritative_resource_root():
    uri = "viking://resources/new.md"
    ctx = RequestContext(
        user=UserIdentifier(account_id="account", user_id="reader"), role=Role.USER
    )
    provisional = {
        "id": vector_record_id(ctx.account_id, uri, 2),
        "uri": uri,
        "acl_mode": "inherit",
        "acl_direct_grants": ["none"],
        "acl_inherited_grants": ["none"],
    }
    store = SimpleNamespace(
        scroll=AsyncMock(return_value=([], None)),
        get_strict=AsyncMock(return_value=[provisional]),
    )
    acl = await AclManager(store).resolve(uri, ctx)
    assert acl_allows(acl, ctx, AclAction.MANAGE)


@pytest.mark.asyncio
async def test_acl_recomputes_inheritance_after_parent_revoke():
    parent = "viking://resources/team"
    child = parent + "/file.md"
    ctx = RequestContext(
        user=UserIdentifier(account_id="account", user_id="reader"), role=Role.USER
    )
    rows = [
        {
            "id": vector_record_id(ctx.account_id, parent, 0),
            "uri": parent,
            "acl_mode": "restricted",
            "acl_direct_grants": ["none"],
            "acl_inherited_grants": ["none"],
        },
        {
            "id": vector_record_id(ctx.account_id, child, 2),
            "uri": child,
            "acl_mode": "inherit",
            "acl_direct_grants": ["none"],
            "acl_inherited_grants": ["7:user:reader"],
        },
    ]
    store = SimpleNamespace(
        scroll=AsyncMock(return_value=([], None)),
        get_strict=AsyncMock(return_value=rows),
    )
    acl = await AclManager(store).resolve(child, ctx)
    assert not acl_allows(acl, ctx, AclAction.READ)
