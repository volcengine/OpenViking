# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

import pytest

import openviking.server.mcp_endpoint as mcp_endpoint
from openviking.server.identity import RequestContext, Role
from openviking_cli.exceptions import InvalidArgumentError
from openviking_cli.session.user_id import UserIdentifier


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "uri",
    [
        "viking://~/skills/demo",
        "viking://agent/skills/demo",
        "viking://user/test_user/skills/demo/SKILL.md",
    ],
)
async def test_mcp_rm_rejects_skill_packages(monkeypatch, uri):
    ctx = RequestContext(user=UserIdentifier.the_default_user("test_user"), role=Role.USER)
    token = mcp_endpoint._mcp_ctx.set(ctx)
    monkeypatch.setattr(
        mcp_endpoint,
        "get_service",
        lambda: pytest.fail("skill path reached the filesystem service"),
    )
    try:
        with pytest.raises(InvalidArgumentError, match="use the Skill API"):
            await mcp_endpoint.rm(uri=uri, recursive=True)
    finally:
        mcp_endpoint._mcp_ctx.reset(token)
