# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

from dataclasses import replace
from unittest.mock import AsyncMock

import pytest

from openviking.server.identity import Role
from openviking.storage.acl import AclEntry, AclLevel, AclMode
from openviking_cli.session.user_id import UserIdentifier


async def post(client, path, **body):
    response = await client.post("/api/v1/" + path, json=body)
    assert response.status_code == 200, response.text
    return response.json()["result"]


@pytest.mark.parametrize(
    ("endpoint", "payload", "status", "code"),
    [
        ("search", {"query": "test", "search_type": "keywords"}, 501, "UNIMPLEMENTED"),
        ("find", {"tags": ["kind=video"]}, 400, "INVALID_ARGUMENT"),
        ("search", {"tags": ["kind=video"]}, 400, "INVALID_ARGUMENT"),
    ],
)
async def test_local_index_rejects_item_search_before_embedding(
    client, monkeypatch, endpoint, payload, status, code
):
    embed = AsyncMock()
    monkeypatch.setattr("openviking.models.embedder.base.embed_compat", embed)
    response = await client.post(
        f"/api/v1/search/{endpoint}", json={**payload, "search_as_item": True}
    )
    assert response.status_code == status and response.json()["error"]["code"] == code
    embed.assert_not_awaited()


async def test_directory_items_group_then_move(client, service):
    parent = "viking://resources/items"
    child = parent + "/child"
    outer = await post(client, "fs/mkdir", uri=parent, as_item=True, item_attrs={"group": "outer"})
    inner = await post(client, "fs/mkdir", uri=child, as_item=True, item_attrs={"group": "inner"})
    await service.resources.wait_processed()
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


async def test_readable_member_does_not_expose_restricted_item(client, service):
    fs = service.viking_fs
    admin = replace(fs._ctx_or_default(None), role=Role.ADMIN)
    reader = replace(admin, role=Role.USER, user=UserIdentifier(admin.account_id, "reader"))

    await service.runtime_config_manager.patch_account(admin.account_id, {"acl": {"enabled": True}})
    root = "viking://resources/restricted"
    member = root + "/member.md"
    item = await post(client, "fs/mkdir", uri=root, as_item=True, item_attrs={"kind": "root"})
    await service.resources.wait_processed()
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


@pytest.mark.parametrize(
    ("package", "mode"),
    [
        ("single", "require"),
        ("single", "recompute"),
        ("resource_bundle", "recompute"),
        ("account_bundle", "recompute"),
    ],
)
async def test_item_identity_round_trip(client, service, tmp_path, package, mode):
    fs = service.viking_fs
    ctx = replace(fs._ctx_or_default(None), role=Role.ROOT)
    dest_ctx = replace(ctx, user=UserIdentifier("pack-target", ctx.user.user_id))
    root = "viking://resources/source"
    declarations = {}
    for relative in ("", "/nested", "/empty"):
        declarations[root + relative] = await post(
            client, "fs/mkdir", uri=root + relative, as_item=True, item_attrs={"kind": "root"}
        )
    await service.resources.wait_processed()
    for name in ("a.md", "b.md"):
        await post(
            client,
            "content/write",
            uri=f"{root}/nested/{name}",
            content="evidence",
            wait=True,
            processing_mode="vectors_only",
        )
    await service.resources.wait_processed()
    if package == "single":
        path = await service.pack.export_ovpack(
            root, str(tmp_path / "items.ovpack"), ctx, include_vectors=mode == "require"
        )
        await service.pack.import_ovpack(path, "viking://resources", dest_ctx, vector_mode=mode)
    else:
        path = str(tmp_path / "bundle")
        options = {"ctx": ctx, "output_dir": path, "max_part_size": 1}
        if package == "resource_bundle":
            manifest = await service.pack.export_ovpack_bundle(root, **options)
            await service.pack.import_ovpack_bundle(
                path, "viking://resources", dest_ctx, vector_mode=mode
            )
        else:
            manifest = await service.pack.backup_ovpack_bundle(**options)
            await service.pack.restore_ovpack_bundle(
                path, dest_ctx, on_conflict="overwrite", vector_mode=mode
            )
        assert manifest["total_parts"] > 1
    await service.resources.wait_processed()
    fs._get_vector_store()._shared_adapter.close()
    roots = await fs._get_vector_store().get_item_roots(dest_ctx, list(declarations))
    for uri, item in declarations.items():
        assert roots[uri]["item_uuids"] == [item["item_uuid"]]
        assert roots[uri]["item_attrs"] == ["kind=root"]
    result = await fs.find(
        "evidence",
        target_uri=root,
        level=[2],
        search_as_item=True,
        ctx=dest_ctx,
    )
    assert {hit.item_uuid for hit in result.resources} == {
        declarations[uri]["item_uuid"] for uri in (root, root + "/nested")
    }
