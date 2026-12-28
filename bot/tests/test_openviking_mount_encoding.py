# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Regression tests for OpenViking mount text encoding."""

import os
import subprocess
import sys
from pathlib import Path


def test_mount_sync_writes_server_text_as_utf8():
    repo_root = Path(__file__).resolve().parents[2]
    bot_root = repo_root / "bot"
    script = """
import tempfile
from pathlib import Path

from vikingbot.openviking_mount.mount import MountConfig, MountScope, OpenVikingMount

TEXT = "<memory>茶 — oolong 😀</memory>\\n"


class FakeClient:
    def ls(self, uri):
        return [{"name": "note.md", "is_dir": False, "uri": f"{uri}/note.md"}]

    def read(self, uri):
        return TEXT


with tempfile.TemporaryDirectory() as tmp:
    root = Path(tmp)
    mount = OpenVikingMount(
        MountConfig(
            mount_point=root / "mount",
            openviking_data_path=root / "cache",
            scope=MountScope.ALL,
        )
    )
    mount._client = FakeClient()
    mount._initialized = True
    mount._sync_recursive("viking://resources", root / "mount")
    mirrored = (root / "mount" / "note.md").read_bytes()
    assert mirrored.decode("utf-8").replace("\\r\\n", "\\n") == TEXT, mirrored
"""
    env = {
        **os.environ,
        "LC_ALL": "C",
        "LANG": "C",
        "PYTHONUTF8": "0",
        "PYTHONCOERCECLOCALE": "0",
        "PYTHONPATH": os.pathsep.join(
            filter(None, [str(bot_root), str(repo_root), os.environ.get("PYTHONPATH")])
        ),
    }
    completed = subprocess.run(
        [sys.executable, "-c", script],
        cwd=repo_root,
        env=env,
        capture_output=True,
        text=True,
        check=False,
    )
    assert completed.returncode == 0, completed.stderr
