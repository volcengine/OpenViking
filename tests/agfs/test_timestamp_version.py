# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

import os

from openviking.pyagfs import AsyncAGFSClient
from openviking.server.identity import RequestContext, Role
from openviking.storage.viking_fs import VikingFS
from openviking_cli.session.user_id import UserIdentifier


async def test_local_binding_exposes_milliseconds_and_opt_in_read(tmp_path, ragfs_client_type):
    client = ragfs_client_type()
    try:
        client.mount("localfs", "/local", {"local_dir": str(tmp_path)})
        path = "/local/account/resources/file.md"
        client.ensure_parent_dirs(path)
        client.write(path, b"first\nsecond\n")
        disk_path = tmp_path / "account/resources/file.md"
        timestamp_ns = 1_700_000_000_123_456_789
        os.utime(disk_path, ns=(timestamp_ns, timestamp_ns))
        expected_version = disk_path.stat().st_mtime_ns // 1_000_000

        metadata = client.stat(path)
        assert metadata["timestamp_version"] == expected_version
        assert metadata["modTime"].endswith("Z")
        assert client.ls("/local/account/resources")[0]["timestamp_version"] == expected_version

        fs = VikingFS(agfs=client)
        ctx = RequestContext(user=UserIdentifier("account", "alice"), role=Role.ROOT)
        result = await fs.read_file("viking://resources/file.md", ctx=ctx, with_meta=True)
        assert result.content == "first\nsecond\n"
        assert result.meta["timestamp_version"] == expected_version

        await AsyncAGFSClient(client).write(path, b"updated")
        updated_ns = timestamp_ns + 2_000_000
        os.utime(disk_path, ns=(updated_ns, updated_ns))
        result = await fs.read_file("viking://resources/file.md", ctx=ctx, with_meta=True)
        assert result.content == "updated"
        assert result.meta["timestamp_version"] == disk_path.stat().st_mtime_ns // 1_000_000
        assert result.meta["timestamp_version"] > expected_version
    finally:
        client.close()
