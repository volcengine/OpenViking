# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Regression tests for direct backend timeout cleanup."""

import asyncio
import ctypes
import os
import subprocess
import sys
import time
from pathlib import Path

import pytest
from vikingbot.config.schema import Config, SessionKey
from vikingbot.sandbox.backends.direct import DirectBackend


def _windows_pid_alive(pid: int) -> bool:
    kernel32 = ctypes.windll.kernel32
    handle = kernel32.OpenProcess(0x1000, False, pid)
    if not handle:
        return False
    try:
        exit_code = ctypes.c_ulong()
        return (
            bool(kernel32.GetExitCodeProcess(handle, ctypes.byref(exit_code)))
            and exit_code.value == 259
        )
    finally:
        kernel32.CloseHandle(handle)


@pytest.mark.asyncio
@pytest.mark.skipif(os.name != "nt", reason="Windows direct-backend process-tree cleanup")
async def test_direct_backend_timeout_kills_child_process_tree_on_windows(tmp_path: Path):
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    session_key = SessionKey(type="cli", channel_id="default", chat_id="timeout-tree")
    sandbox = DirectBackend(Config().sandbox, session_key, workspace)
    pid_file = workspace / "child.pid"
    script = tmp_path / "spawn_child.py"
    script.write_text(
        "import subprocess, sys, time\n"
        "child = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(15)'])\n"
        f"open({str(pid_file)!r}, 'w').write(str(child.pid))\n"
        "time.sleep(15)\n",
        encoding="utf-8",
    )
    await sandbox.start()
    try:
        started = time.monotonic()
        result = await sandbox.execute(f'"{sys.executable}" "{script}"', timeout=1)
        elapsed = time.monotonic() - started
        assert "timed out" in result
        assert elapsed < 5, f"timeout took {elapsed:.1f}s instead of returning promptly"
        deadline = asyncio.get_running_loop().time() + 3
        while not pid_file.exists() and asyncio.get_running_loop().time() < deadline:
            await asyncio.sleep(0.05)
        pid = int(pid_file.read_text(encoding="utf-8"))
        try:
            await asyncio.sleep(0.5)
            alive = _windows_pid_alive(pid)
        finally:
            if _windows_pid_alive(pid):
                subprocess.run(
                    ["taskkill", "/PID", str(pid), "/T", "/F"],
                    capture_output=True,
                    check=False,
                )
        assert not alive, f"child process {pid} survived the timeout"
    finally:
        await sandbox.stop()
