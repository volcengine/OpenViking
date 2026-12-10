# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Failure capture cannot guess a new incarnation from equal bytes."""

from types import SimpleNamespace
from unittest.mock import AsyncMock

from openviking.storage.viking_fs._repair import _RepairMixin
from openviking.utils.content_hash import content_md5


class SourceFS(_RepairMixin):
    def __init__(self):
        self.agfs = SimpleNamespace(index_repair_source=lambda: None)
        self._async_agfs = SimpleNamespace(run=AsyncMock(return_value="identity"))
        self.read_file_bytes = AsyncMock(return_value=b"same")
        self._uri_to_path = lambda uri, ctx: "/local/tenant/resources/a"
        self._pathlock_fs_ctx = lambda ctx, lease: {"account_id": "tenant", "lease_ref": lease}


async def test_equal_bytes_without_original_lease_cannot_register():
    fs = SourceFS()
    result = await fs.capture_index_repair_source(
        "viking://resources/a", ctx=None, source_md5=content_md5(b"same")
    )
    assert "source_identity" not in result
    fs.read_file_bytes.assert_not_awaited()
    fs._async_agfs.run.assert_not_awaited()


async def test_original_lease_is_forwarded_to_native_capture():
    fs = SourceFS()
    result = await fs.capture_index_repair_source(
        "viking://resources/a", ctx=None, source_md5=content_md5(b"same"), lease_ref="original"
    )
    assert result["source_identity"] == "identity"
    assert fs._async_agfs.run.call_args.kwargs["ctx"]["lease_ref"] == "original"


async def test_changed_original_fingerprint_cannot_register_new_incarnation():
    fs = SourceFS()
    result = await fs.capture_index_repair_source(
        "viking://resources/a", ctx=None, source_md5=content_md5(b"old"), lease_ref="original"
    )
    assert result["reason"] == "source_superseded"
    fs._async_agfs.run.assert_not_awaited()
