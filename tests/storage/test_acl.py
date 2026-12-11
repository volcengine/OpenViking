from typing import TYPE_CHECKING, cast

import pytest

from openviking.server.identity import RequestContext, Role
from openviking.storage.acl import AclAction, AclLevel, AclManager, AclMode, DirectAcl, acl_allows
from openviking.storage.vector_ids import vector_record_id
from openviking_cli.session.user_id import UserIdentifier

if TYPE_CHECKING:
    from openviking.storage.viking_vector_index_backend import VikingVectorIndexBackend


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


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "source,level,expected",
    [
        ("primary_key", 0, AclMode.RESTRICTED),
        ("primary_key", 1, AclMode.RESTRICTED),
        ("scalar", 0, AclMode.RESTRICTED),
        ("missing", 0, AclMode.INHERIT),
        ("unavailable", 0, AclMode.INHERIT),
        ("wrong_uri", 0, AclMode.INHERIT),
        ("wrong_id", 0, AclMode.INHERIT),
    ],
)
async def test_resolve_directory_acl_when_scalar_index_lags(source, level, expected):
    """An index miss must not hide an available restricted directory ACL."""
    account = "acl-visibility-test"
    uri = "viking://resources/directory"
    ctx = RequestContext(user=UserIdentifier(account, "alice"), role=Role.USER)
    record = {
        "id": vector_record_id(account, uri, level),
        "uri": uri,
        "level": level,
        "account_id": account,
        "acl_mode": "restricted",
        "acl_direct_grants": ["7:user:alice", "1:user:bob"],
        "acl_inherited_grants": ["7:user:*"],
    }

    class VisibilityStore:
        primary_key_read = False

        async def scroll(self, **kwargs):
            return ([dict(record)] if source == "scalar" else []), None

        async def get_strict(self, ids, *, ctx):
            self.primary_key_read = True
            assert ctx.account_id == account and ctx.bypass_acl and ctx.data_access is None
            if source == "unavailable":
                raise RuntimeError("read unavailable")
            if source == "missing" or record["id"] not in ids:
                return []
            row = dict(record)
            if source == "wrong_uri":
                row["uri"] = "viking://resources/other"
            elif source == "wrong_id":
                row["id"] = "unrelated-id"
            return [row]

    store = VisibilityStore()
    effective = await AclManager(cast("VikingVectorIndexBackend", store)).resolve(uri, ctx)

    assert effective.mode is expected
    assert not ctx.bypass_acl
    if source == "scalar":
        assert not store.primary_key_read
    if expected is AclMode.RESTRICTED:
        reader = RequestContext(user=UserIdentifier(account, "bob"), role=Role.USER)
        outsider = RequestContext(user=UserIdentifier(account, "carol"), role=Role.USER)
        assert acl_allows(effective, ctx, AclAction.MANAGE)
        assert acl_allows(effective, reader, AclAction.READ)
        assert not acl_allows(effective, reader, AclAction.MANAGE)
        assert not acl_allows(effective, outsider, AclAction.READ)
