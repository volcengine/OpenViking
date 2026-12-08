# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
from dataclasses import replace

import pytest

from openviking.server.identity import Role
from openviking.storage.acl import AclEntry, AclLevel, AclMode
from openviking_cli.session.user_id import UserIdentifier


async def post(client, path, **body):
    response = await client.post("/api/v1/" + path, json=body)
    assert response.status_code == 200, response.text
    return response.json()["result"]


async def test_directory_items_group_then_move(client, service):
    parent = "viking://resources/items"
    child = parent + "/child"
    outer = await post(client, "fs/mkdir", uri=parent, as_item=True, item_attrs={"group": "outer"})
    inner = await post(client, "fs/mkdir", uri=child, as_item=True, item_attrs={"group": "inner"})
    assert await post(client, "fs/mkdir", uri=child, as_item=True) == inner
    for name in ("a.md", "clip;cut.md"):
        await post(
            client,
            "content/write",
            uri=f"{child}/{name}",
            content="evidence",
            tags=["kind=member"],
            wait=True,
            processing_mode="vectors_only",
        )
    query = {"query": "evidence", "target_uri": parent, "level": [2]}
    normal = (await post(client, "search/find", **query))["resources"]
    assert len(normal) == 2
    hits = (
        await post(client, "search/find", **query, args={"aggregation": "sum"}, search_as_item=True)
    )["resources"]
    assert {r["item_uuid"] for r in hits} == {outer["item_uuid"], inner["item_uuid"]}
    for hit in hits:
        assert hit["score"] == pytest.approx(sum(r["score"] for r in normal))
        assert set(hit["item_extra_info"]["candidate_members_uri"]) == {r["uri"] for r in normal}
    hits = (
        await post(
            client, "search/find", **query, tags=["group=inner", "kind=member"], search_as_item=True
        )
    )["resources"]
    assert [r["item_uuid"] for r in hits] == [inner["item_uuid"]]
    scoped = (
        await post(client, "search/find", **{**query, "target_uri": child}, search_as_item=True)
    )["resources"]
    assert {r["item_uuid"] for r in scoped} == {outer["item_uuid"], inner["item_uuid"]}
    target = "viking://resources/moved"
    await post(client, "fs/mv", from_uri=child, to_uri=target)
    service.viking_fs._get_vector_store()._shared_adapter.close()
    result = await post(
        client, "search/find", query="evidence", target_uri=target, level=[2], search_as_item=True
    )
    assert [(r["item_uuid"], r["item_attrs"]) for r in result["resources"]] == [
        (inner["item_uuid"], {"group": "inner"})
    ]
    assert (await post(client, "search/find", **query, search_as_item=True))["resources"] == []


async def test_readable_member_does_not_expose_restricted_item(client, service, monkeypatch):
    fs = service.viking_fs
    admin = replace(fs._ctx_or_default(None), role=Role.ADMIN)
    reader = replace(admin, role=Role.USER, user=UserIdentifier(admin.account_id, "reader"))

    async def enabled(_account_id):
        return True

    monkeypatch.setattr(fs.acl_manager, "is_enabled", enabled)
    root = "viking://resources/restricted"
    member = root + "/member.md"
    item = await post(client, "fs/mkdir", uri=root, as_item=True, item_attrs={"kind": "root"})
    await post(
        client,
        "content/write",
        uri=member,
        content="evidence",
        wait=True,
        processing_mode="vectors_only",
    )
    await fs.acl_manager.set_acl(root, [], admin, acl_mode=AclMode.RESTRICTED)
    grant = [AclEntry("user:*", AclLevel.READ)]
    await fs.acl_manager.set_acl(member, grant, admin, acl_mode=AclMode.RESTRICTED)
    query = {"query": "evidence", "target_uri": root, "level": [2], "ctx": reader}
    assert [hit.uri for hit in (await fs.find(**query)).resources] == [member]
    assert (await fs.find(**query, search_as_item=True)).resources == []
    await fs.acl_manager.set_acl(root, grant, admin, acl_mode=AclMode.RESTRICTED)
    assert [hit.item_uuid for hit in (await fs.find(**query, search_as_item=True)).resources] == [
        item["item_uuid"]
    ]


@pytest.mark.parametrize("mode", ["require", "recompute"])
async def test_item_identity_and_tags_round_trip(client, service, tmp_path, mode):
    ctx = replace(service.viking_fs._ctx_or_default(None), role=Role.ROOT)
    root = "viking://resources/source"
    item = await post(client, "fs/mkdir", uri=root, as_item=True, item_attrs={"kind": "root"})
    empty = await post(client, "fs/mkdir", uri=root + "/empty", as_item=True)
    await post(
        client,
        "content/write",
        uri=root + "/member.md",
        content="evidence",
        tags=["kind=member"],
        wait=True,
        processing_mode="vectors_only",
    )
    await service.resources.wait_processed()
    path = await service.pack.export_ovpack(
        root, str(tmp_path / "items.ovpack"), ctx, include_vectors=mode == "require"
    )
    await service.viking_fs.rm(root, recursive=True, ctx=ctx)
    dest = await service.pack.import_ovpack(path, "viking://resources", ctx, vector_mode=mode)
    await service.resources.wait_processed()
    service.viking_fs._get_vector_store()._shared_adapter.close()
    assert await post(client, "fs/mkdir", uri=dest, as_item=True) == item
    assert await post(client, "fs/mkdir", uri=dest + "/empty", as_item=True) == empty
    result = await post(
        client,
        "search/find",
        target_uri=dest,
        tags=["kind=member", "kind=root"],
        level=[2],
        search_as_item=True,
    )
    assert [r["item_uuid"] for r in result["resources"]] == [item["item_uuid"]]
