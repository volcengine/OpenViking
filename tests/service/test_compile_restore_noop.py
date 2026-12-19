# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

from types import SimpleNamespace
from unittest.mock import AsyncMock

from openviking.server.identity import RequestContext, Role
from openviking.service.fs_service import FSService
from openviking_cli.session.user_id import UserIdentifier


async def test_restore_noop_without_versions_returns_metadata():
    uri = "viking://resources/project/generated.md"
    restore_commit = "a" * 40
    head_commit = "b" * 40
    ctx = RequestContext(user=UserIdentifier("acme", "alice"), role=Role.USER)
    fs = SimpleNamespace(
        _ensure_access=AsyncMock(),
        log=AsyncMock(return_value=[]),
        show=AsyncMock(return_value=b"restored content"),
        commit=AsyncMock(return_value={"commit_oid": head_commit, "result": "noop"}),
    )
    service = FSService(viking_fs=fs)
    write_content = AsyncMock(return_value="written")
    written = []
    lease = {"owner": "restore"}

    async def write(uri, content, request_ctx, *, commit_content, **_kwargs):
        assert request_ctx is ctx
        written.append((uri, content))
        return await commit_content([uri], lease_ref=lease, write=write_content)

    service.write = write
    # Compile's version index was removed; a missing file history must still
    # allow a restore whose native snapshot commit reports no changes.
    result = await service.restore_file_version(uri, restore_commit, None, ctx)

    assert written == [(uri, "restored content")]
    write_content.assert_awaited_once()
    assert result == {"uri": uri, "snapshot_id": head_commit, "result": "noop"}
    fs.log.assert_not_awaited()
    fs.commit.assert_awaited_once_with(
        message=f"restore {uri} to {restore_commit}",
        paths=[uri],
        ctx=ctx,
        lease_ref=lease,
    )
