# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

import os
import subprocess
import sys
from pathlib import Path

import pytest

REPO_ROOT = Path(__file__).resolve().parents[2]

FORK_SCRIPT = """
import os
import sys

sys.path.insert(0, sys.argv[1])
from openviking_cli.utils.async_utils import run_async


async def identify():
    return os.getpid()


parent_pid = os.getpid()
assert run_async(identify()) == parent_pid

pid = os.fork()
if pid == 0:
    try:
        assert run_async(identify()) == os.getpid()
    except BaseException as exc:
        os.write(2, ("child failed: " + repr(exc) + "\\n").encode())
        os._exit(1)
    os._exit(0)

_, status = os.waitpid(pid, 0)
if not (os.WIFEXITED(status) and os.WEXITSTATUS(status) == 0):
    raise SystemExit(f"child exited abnormally: {status}")

# The parent's shared loop remains usable after the child exits.
assert run_async(identify()) == parent_pid
"""


@pytest.mark.skipif(not hasattr(os, "fork"), reason="requires os.fork")
def test_run_async_after_fork_uses_a_fresh_loop():
    result = subprocess.run(
        [sys.executable, "-c", FORK_SCRIPT, str(REPO_ROOT)],
        capture_output=True,
        text=True,
        timeout=15,
    )
    assert result.returncode == 0, result.stderr
