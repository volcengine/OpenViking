# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

"""Skill config writes must settle before their package lock is released."""

import asyncio
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from openviking.server.identity import RequestContext, Role
from openviking.utils.skill_processor import SkillProcessingPreparation, SkillProcessor
from openviking_cli.exceptions import NotFoundError
from openviking_cli.session.user_id import UserIdentifier


@pytest.fixture
def processing():
    processor = SkillProcessor(vikingdb=None)
    processor.apply_skill_privacy = AsyncMock()
    processor._write_skill_content = AsyncMock()
    processor._write_auxiliary_files = AsyncMock()
    processor._enqueue_skill_package = AsyncMock()
    agfs = SimpleNamespace(
        pathlock_acquire_exact=AsyncMock(return_value={"lease_ref": "hierarchy"}),
        pathlock_acquire_tree=AsyncMock(return_value={"lease_ref": "package"}),
        pathlock_release=AsyncMock(),
    )
    fs = SimpleNamespace(
        _async_agfs=agfs,
        _uri_to_path=lambda uri, **kw: uri,
        read=AsyncMock(side_effect=NotFoundError("skill history", "file")),
        exists=AsyncMock(return_value=False),
    )
    ctx = RequestContext(user=UserIdentifier.the_default_user(), role=Role.ROOT)
    prepared = SkillProcessingPreparation(
        skill_dict={"name": "config-cancellation", "description": "Example", "content": "body"},
        auxiliary_files=[],
        base_path=None,
        cleanup_path=None,
        privacy=None,
    )
    return processor, fs, ctx, prepared


async def test_cancelling_config_write_keeps_package_locked_until_write_exits(processing):
    processor, fs, ctx, prepared = processing
    entered = asyncio.Event()
    finish_write = asyncio.Event()
    write_exited = asyncio.Event()

    async def write_config(*args, **kwargs):
        fs._async_agfs.pathlock_acquire_tree.assert_awaited_once()
        entered.set()
        await finish_write.wait()
        fs._async_agfs.pathlock_release.assert_not_awaited()
        write_exited.set()
        return prepared.skill_dict

    processor.apply_skill_privacy.side_effect = write_config
    task = asyncio.create_task(processor.process_prepared_skill(prepared, fs, ctx))
    try:
        await asyncio.wait_for(entered.wait(), timeout=1)
        task.cancel()
        # Observe cancellation while the config operation remains in flight.
        await asyncio.sleep(0)
        await asyncio.sleep(0)
        assert not task.done()
        fs._async_agfs.pathlock_release.assert_not_awaited()
        finish_write.set()
        with pytest.raises(asyncio.CancelledError):
            await asyncio.wait_for(task, timeout=1)
        assert write_exited.is_set()
        assert fs._async_agfs.pathlock_release.await_count == 2
        fs._async_agfs.pathlock_release.assert_any_await({"lease_ref": "hierarchy"})
        fs._async_agfs.pathlock_release.assert_any_await({"lease_ref": "package"})
        processor._write_skill_content.assert_not_awaited()
        processor._write_auxiliary_files.assert_not_awaited()
        processor._enqueue_skill_package.assert_not_awaited()
    finally:
        finish_write.set()
        await asyncio.gather(task, return_exceptions=True)


async def test_external_package_owner_does_not_acquire_namespace_gate(processing):
    processor, fs, ctx, prepared = processing
    owner = {"lease_ref": "outer-package"}
    processor.apply_skill_privacy.side_effect = RuntimeError("stop before writing")
    with pytest.raises(RuntimeError, match="stop before writing"):
        await processor.process_prepared_skill(prepared, fs, ctx, owner_lease_ref=owner)
    fs._async_agfs.pathlock_acquire_exact.assert_not_awaited()
    assert fs._async_agfs.pathlock_acquire_tree.await_args.kwargs["owner_lease_ref"] is owner
    fs._async_agfs.pathlock_release.assert_awaited_once_with({"lease_ref": "package"})


async def test_existing_package_cannot_become_group_while_waiting_for_lock(processing):
    from openviking_cli.exceptions import InvalidArgumentError

    processor, fs, ctx, prepared = processing
    namespace = f"viking://user/{ctx.user.user_id}/skills"
    root = namespace + "/config-cancellation"
    acquired = False

    async def exists(uri, **kwargs):
        return uri == root or (uri == root + "/SKILL.md" and not acquired)

    async def acquire(*args, **kwargs):
        nonlocal acquired
        acquired = True
        return {"lease_ref": "package"}

    fs.exists.side_effect = exists
    fs.stat = AsyncMock(return_value={"isDir": False})
    fs._async_agfs.pathlock_acquire_tree.side_effect = acquire
    fs._async_agfs.ls = AsyncMock(return_value=[{"name": "child", "isDir": True}])
    with pytest.raises(InvalidArgumentError, match="grouping directory"):
        await processor.process_prepared_skill(prepared, fs, ctx)
    processor.apply_skill_privacy.assert_not_awaited()
    processor._write_skill_content.assert_not_awaited()
