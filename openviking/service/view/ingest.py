# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Resolve implicit destinations before opening uploads, signing or scheduling."""

from dataclasses import replace

from openviking.server.identity import RequestContext


async def check_ingest(
    ctx: RequestContext, *, to="", parent="", skill=False, list_only=False, watch_interval=0
):
    if ctx.view is None or list_only:
        return
    if skill or watch_interval > 0:
        ctx.require_native_roots()
    from openviking.server.dependencies import get_server_config, get_service
    from openviking.server.user_config import (
        effective_resource_add_target,
        effective_skill_add_target,
    )

    # Load the caller's add-target preference under their original identity.
    target = to or parent
    if not target:
        resolve = effective_skill_add_target if skill else effective_resource_add_target
        target = await resolve(
            viking_fs=get_service().viking_fs,
            ctx=replace(ctx, view=None),
            server_config=get_server_config(),
        )
    if skill:
        from openviking.utils.skill_processor import SkillProcessor

        target = SkillProcessor._resolve_skill_root_uri(ctx, target)
    resolved = target
    target = target or "viking://resources"
    native = ctx.native_for(target, *([parent] if to and parent else []))
    await get_service().fs.ensure_write_access(target, native)
    return resolved
