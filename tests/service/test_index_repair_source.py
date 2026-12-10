# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""File repair uses original content; directory repair needs captured inputs."""

from types import SimpleNamespace
from unittest.mock import AsyncMock

from openviking.storage.viking_fs._repair import _RepairMixin
from openviking.utils.content_hash import content_md5


class SourceFS(_RepairMixin):
    def __init__(self):
        self._async_agfs = SimpleNamespace(pathlock_as_borrowed=AsyncMock())
        self.read_file_bytes = AsyncMock(return_value=b"same")
        self.stat_raw = AsyncMock(return_value={"isDir": False})
        self._uri_to_path = lambda uri, ctx: "/local/tenant/resources/a"
        self._pathlock_fs_ctx = lambda ctx, lease: {"account_id": "tenant", "lease_ref": lease}


async def test_file_failure_retains_original_hash_without_lease_or_reread():
    fs = SourceFS()
    result = await fs.capture_index_repair_source(
        "viking://resources/a", ctx=None, source_md5=content_md5(b"same")
    )
    assert result["source_md5"] == content_md5(b"same")
    fs.read_file_bytes.assert_not_awaited()
    fs._async_agfs.pathlock_as_borrowed.assert_not_awaited()


async def test_equal_content_validates_under_current_lease():
    fs = SourceFS()
    result = await fs.capture_index_repair_source(
        "viking://resources/a", ctx=None, source_md5=content_md5(b"same"), lease_ref="original"
    )
    assert await fs.validate_index_repair_source(
        SimpleNamespace(uri="viking://resources/a", snapshot=result), ctx=None, lease_ref="current"
    )
    fs._async_agfs.pathlock_as_borrowed.assert_awaited_once_with("current")


async def test_changed_content_invalidates_original_hash():
    fs = SourceFS()
    result = await fs.capture_index_repair_source(
        "viking://resources/a", ctx=None, source_md5=content_md5(b"old"), lease_ref="original"
    )
    assert not await fs.validate_index_repair_source(
        SimpleNamespace(uri="viking://resources/a", snapshot=result), ctx=None, lease_ref="current"
    )


async def test_directory_failure_without_original_lease_is_blocked():
    fs = SourceFS()
    result = await fs.capture_index_repair_source("viking://resources", ctx=None, source_md5=None)
    assert result["reason"] == "original_source_lease_unavailable"


async def test_deleted_source_is_obsolete():
    fs = SourceFS()
    fs.stat_raw.side_effect = FileNotFoundError()
    item = SimpleNamespace(
        uri="viking://resources/a", snapshot={"source_protocol": "content_fingerprint_v1"}
    )
    assert not await fs.validate_index_repair_source(item, ctx=None, lease_ref="current")
