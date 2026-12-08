# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from openviking.server.identity import RequestContext, Role
from openviking.storage.read_result import ReadResult
from openviking.storage.viking_fs import VikingFS
from openviking_cli.exceptions import NotFoundError
from openviking_cli.session.user_id import UserIdentifier

URI = "viking://resources/file.md"


def make_fs():
    agfs = SimpleNamespace(
        stat=AsyncMock(
            return_value={
                "timestamp_version": 1700000000123,
                "size": 8,
                "isDir": False,
            }
        ),
        read=AsyncMock(return_value=b"one\ntwo\n"),
        pathlock_acquire_exact=AsyncMock(),
    )
    fs = VikingFS(agfs=SimpleNamespace())
    fs._async_agfs = agfs
    fs._ensure_access = AsyncMock()
    fs._uri_to_path = lambda *args, **kwargs: "/local/account/resources/file.md"
    ctx = RequestContext(user=UserIdentifier("account", "alice"), role=Role.ROOT)
    return fs, agfs, ctx


async def test_default_text_and_binary_reads_do_not_stat_or_lock():
    fs, agfs, ctx = make_fs()
    assert await fs.read_file(URI, ctx=ctx) == ReadResult("one\ntwo\n")
    assert await fs.read_file_bytes(URI, ctx=ctx) == b"one\ntwo\n"
    agfs.stat.assert_not_awaited()
    agfs.pathlock_acquire_exact.assert_not_awaited()
    fs._ensure_access.assert_awaited()


async def test_opt_in_stats_before_body_and_preserves_version_on_line_slice():
    fs, agfs, ctx = make_fs()
    events = []

    async def stat(*args, **kwargs):
        events.append("stat")
        assert kwargs == {
            "fs_ctx": {"account_id": "account"},
            "refresh": True,
        }
        return {"timestamp_version": 1700000000123, "size": 8, "isDir": False}

    async def read(*args, **kwargs):
        events.append("read")
        assert kwargs == {}
        return b"one\ntwo\n"

    agfs.stat.side_effect = stat
    agfs.read.side_effect = read
    assert await fs.read_file(URI, ctx=ctx, offset=1, limit=1, with_meta=True) == ReadResult(
        "two\n", {"timestamp_version": 1700000000123}
    )
    assert events == ["stat", "read"]
    agfs.pathlock_acquire_exact.assert_not_awaited()


async def test_bounded_binary_read_keeps_existing_size_check():
    fs, agfs, ctx = make_fs()
    assert await fs.read_file_bytes(URI, ctx=ctx, max_bytes=8) == b"one\ntwo\n"
    agfs.stat.assert_awaited_once()
    assert agfs.read.await_args.kwargs["size"] == 9
    assert not agfs.stat.await_args.kwargs.get("refresh", False)


@pytest.mark.parametrize("metadata", [{"timestamp_version": None}, {}])
async def test_read_with_unavailable_version_keeps_content_and_meta(metadata):
    fs, agfs, ctx = make_fs()
    agfs.stat.return_value = metadata
    assert await fs.read_file(URI, ctx=ctx, with_meta=True) == ReadResult(
        "one\ntwo\n", {"timestamp_version": None}
    )
    agfs.stat.assert_awaited_once()
    agfs.read.assert_awaited_once()


async def test_versioned_read_rejects_missing_metadata_before_body():
    fs, agfs, ctx = make_fs()
    agfs.stat.side_effect = FileNotFoundError(URI)
    with pytest.raises(NotFoundError):
        await fs.read_file(URI, ctx=ctx, with_meta=True)
    agfs.read.assert_not_awaited()
