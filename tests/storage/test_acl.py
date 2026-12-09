from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from openviking.server.identity import RequestContext, Role
from openviking.storage.acl import AclLevel, AclManager, DirectAcl
from openviking.storage.vector_ids import vector_record_id
from openviking_cli.session.user_id import UserIdentifier


@pytest.mark.asyncio
async def test_acl_uses_primary_records_even_before_index_refresh():
    parent = "viking://resources/parent"
    ctx = RequestContext(user=UserIdentifier("test", "alice"), role=Role.USER)
    current = {
        "id": vector_record_id("test", parent, 0),
        "uri": parent,
        "acl_mode": "restricted",
        "acl_direct_grants": ["7:user:alice", "1:user:bob"],
        "acl_inherited_grants": ["none"],
    }

    async def primary_records(ids, *, ctx):
        assert ctx.bypass_acl and ctx.data_access is None
        return [current] if current["id"] in ids else []

    store = SimpleNamespace(
        scroll=AsyncMock(return_value=([], None)),
        get_strict=AsyncMock(side_effect=primary_records),
    )
    manager = AclManager(store)
    effective = await manager.resolve(parent + "/child.md", ctx)
    assert {(e.principal, e.level) for e in effective.inherited.entries} == {
        ("user:alice", AclLevel.MANAGE),
        ("user:bob", AclLevel.READ),
    }
    assert await manager._subtree_records(parent, ctx) == [current]


@pytest.mark.parametrize(
    "record",
    [
        {},
        {"acl_direct_grants": ["none"]},
        {"acl_direct_grants": ("", "")},
    ],
)
def test_context_fields_roundtrip_empty_grants(record):
    acl = DirectAcl.from_context_fields(record, "acl_direct")

    assert acl.empty
    assert acl.context_fields("acl_direct") == {"acl_direct_grants": ["none"]}


@pytest.mark.parametrize("prefix", ["acl_direct", "acl_inherited"])
@pytest.mark.parametrize(
    "raw_grants",
    [
        ["3:user:alice", "1:group:readers"],
        ("", "3:user:alice", "1:group:readers", ""),
    ],
)
def test_context_fields_preserve_valid_grants(prefix, raw_grants):
    acl = DirectAcl.from_context_fields(
        {f"{prefix}_grants": raw_grants},
        prefix,
    )

    assert {(entry.principal, entry.level) for entry in acl.entries} == {
        ("user:alice", AclLevel.WRITE),
        ("group:readers", AclLevel.READ),
    }
    assert set(acl.context_fields(prefix)[f"{prefix}_grants"]) == {
        "3:user:alice",
        "1:group:readers",
    }


@pytest.mark.parametrize(
    "raw_grants",
    [
        [" "],
        ["", 1],
        ["", "none"],
        ["none", "3:user:alice"],
    ],
)
def test_context_fields_reject_invalid_grants(raw_grants):
    with pytest.raises(RuntimeError, match="Invalid ACL grant token"):
        DirectAcl.from_context_fields(
            {"acl_direct_grants": raw_grants},
            "acl_direct",
        )


def test_context_fields_reject_nonlist_grants():
    with pytest.raises(RuntimeError, match="expected a list"):
        DirectAcl.from_context_fields(
            {"acl_direct_grants": "none"},
            "acl_direct",
        )
