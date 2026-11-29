# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0


"""Item identity, resource lifecycle, and retrieval regressions."""

import pytest

from openviking.server.identity import RequestContext, Role
from openviking_cli.session.user_id import UserIdentifier


def ctx(user="owner", role=Role.ROOT):
    return RequestContext(user=UserIdentifier.the_default_user(user), role=role)


@pytest.mark.asyncio
async def test_new_skill_declares_before_writing_and_can_retry(client, service, monkeypatch):
    fs = service.viking_fs
    storage = fs._get_vector_store()
    execute = storage.catalog_execute
    roots = []

    async def fail_first_declaration(request, *, ctx):
        if request["op"] == "declare_item":
            root = request["uri"]
            assert not await fs.exists(f"{root}/SKILL.md", ctx=ctx)
            roots.append(root)
            if len(roots) == 1:
                raise OSError("synthetic declaration failure")
        return await execute(request, ctx=ctx)

    monkeypatch.setattr(storage, "catalog_execute", fail_first_declaration)
    md = "---\nname: declaration-retry\ndescription: Retry declaration\n---\n# Retry\n"
    failed = await client.post("/api/v1/skills", json={"data": md, "wait": True})
    assert failed.status_code >= 400, failed.text
    assert len(roots) == 1
    assert not await fs.exists(f"{roots[0]}/SKILL.md", ctx=ctx())
    retried = await client.post("/api/v1/skills", json={"data": md, "wait": True})
    assert retried.status_code == 200, retried.text
    root = retried.json()["result"]["uri"]
    assert roots == [root, root]
    assert await fs.exists(f"{root}/SKILL.md", ctx=ctx())
    resolved = await execute({"op": "resolve", "uris": [root]}, ctx=ctx())
    assert resolved["data"][0]["item_uuid"]
