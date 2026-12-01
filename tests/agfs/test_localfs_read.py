# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

import os
import subprocess
import sys

import pytest

from openviking.pyagfs import AGFSNotFoundError, AGFSPluginError


@pytest.fixture
def localfs_client(ragfs_client_type, tmp_path):
    client = ragfs_client_type()
    try:
        client.mount("localfs", "/local", {"local_dir": str(tmp_path)})
        yield client
    finally:
        client.close()


@pytest.mark.parametrize("path", ["/local/missing", "/local/file/child"])
def test_read_missing_path(localfs_client, tmp_path, path):
    (tmp_path / "file").write_bytes(b"0123456789")

    with pytest.raises(AGFSNotFoundError):
        localfs_client.read(path, offset=0, size=1)


def test_read_directory(localfs_client, tmp_path):
    (tmp_path / "dir").mkdir()

    with pytest.raises(AGFSPluginError, match="is a directory"):
        localfs_client.read("/local/dir", offset=0, size=1)


@pytest.mark.skipif(not hasattr(os, "mkfifo"), reason="requires a POSIX FIFO")
@pytest.mark.parametrize(
    ("offset", "size", "expected", "payload_size"),
    [
        (3, 4, b"3456", 10),
        (4, -1, b"456789", 10),
        (12, 4, b"", 10),
        (3, 4, b"3456", 4 * 1024 * 1024),
        (0, 4, b"0123", 4 * 1024 * 1024),
    ],
)
def test_read_fifo_range(localfs_client, tmp_path, offset, size, expected, payload_size):
    fifo = tmp_path / "fifo"
    os.mkfifo(fifo)
    with subprocess.Popen(
        [
            sys.executable,
            "-c",
            "from pathlib import Path; import sys; "
            "payload = b'0123456789'.ljust(int(sys.argv[2]), b'x'); "
            "sys.exit(Path(sys.argv[1]).write_bytes(payload) != len(payload))",
            str(fifo),
            str(payload_size),
        ]
    ) as writer:
        try:
            data = localfs_client.read("/local/fifo", offset=offset, size=size)
            assert writer.wait(timeout=5) == 0
        finally:
            if writer.poll() is None:
                writer.kill()

    assert data == expected
