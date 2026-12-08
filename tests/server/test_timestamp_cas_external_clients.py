# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Exercise Go SDK and ov CLI CAS through a real HTTP server and local storage."""

import asyncio
import json
import os
import shutil
from pathlib import Path

import httpx
import pytest

PROJECT_ROOT = Path(__file__).resolve().parents[2]


async def run_process(*args, cwd=None, env=None):
    process = await asyncio.create_subprocess_exec(
        *(str(arg) for arg in args),
        cwd=cwd,
        env=env,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )
    try:
        stdout, stderr = await asyncio.wait_for(process.communicate(), timeout=60)
    except asyncio.TimeoutError:
        process.kill()
        await process.wait()
        raise
    return process.returncode, stdout.decode(), stderr.decode()


async def test_go_sdk_and_cli_timestamp_cas(running_server, tmp_path):
    go = shutil.which("go")
    cli = Path(os.environ.get("OV_CAS_CLI_BINARY", PROJECT_ROOT / "target/debug/ov"))
    if go is None or not cli.is_file():
        pytest.skip("Requires Go and a built ov CLI (cargo build -p ov_cli)")
    go_binary = tmp_path / "cas-go-client"
    code, stdout, stderr = await run_process(
        go,
        "build",
        "-o",
        go_binary,
        PROJECT_ROOT / "tests/server/fixtures/timestamp_cas_go/main.go",
        cwd=PROJECT_ROOT / "sdk/go",
    )
    assert code == 0, stdout + stderr
    port, _service, api_key = running_server
    url = f"http://127.0.0.1:{port}"
    config = tmp_path / "ovcli.conf"
    config.write_text(
        json.dumps({"url": url, "api_key": api_key, "echo_command": False, "profile": False})
    )
    env = {
        **os.environ,
        "OPENVIKING_CLI_CONFIG_FILE": str(config),
        "OPENVIKING_LANG": "en",
        "OV_CAS_TEST_URL": url,
        "OV_CAS_TEST_API_KEY": api_key,
    }
    uri = "viking://resources/cas-external-clients.md"

    async def cli_call(*args):
        return await run_process(cli, "-o", "json", "--compact=false", *args, env=env)

    async with httpx.AsyncClient(base_url=url, headers={"X-API-Key": api_key}, timeout=10) as http:
        seed = await http.post(
            "/api/v1/content/write",
            json={"uri": uri, "content": "initial", "defer_processing": True},
        )
        assert seed.status_code == 200, seed.text
        code, stdout, stderr = await run_process(go_binary, "update", uri, env=env)
        assert code == 0, stdout + stderr
        go_update = json.loads(stdout)
        assert go_update["accepted"] is True
        assert go_update["content"] == "go-current"
        assert go_update["version"] != go_update["expected_version"]

        code, stdout, stderr = await cli_call("read", uri, "--with-meta")
        assert code == 0, stdout + stderr
        cli_read = json.loads(stdout)
        assert cli_read["result"] == "go-current"
        stale_version = cli_read["meta"]["timestamp_version"]
        assert stale_version == go_update["version"]
        await asyncio.sleep(0.005)
        code, stdout, stderr = await cli_call(
            "write",
            uri,
            "--content",
            "cli-current",
            "--expected-timestamp-version",
            stale_version,
            "--defer-processing",
        )
        assert code == 0, stdout + stderr

        code, stdout, stderr = await run_process(go_binary, "reject", uri, stale_version, env=env)
        assert code == 0, stdout + stderr
        go_conflict = json.loads(stdout)
        assert go_conflict["status_code"] == 409
        assert go_conflict["details"]["conflict_type"] == "timestamp_version_mismatch"
        assert go_conflict["content"] == "cli-current"
        current_version = go_conflict["version"]
        assert go_conflict["details"]["expected_timestamp_version"] == stale_version
        assert go_conflict["details"]["actual_timestamp_version"] == current_version

        code, stdout, stderr = await cli_call(
            "write",
            uri,
            "--content",
            "stale-cli-must-not-be-written",
            "--expected-timestamp-version",
            stale_version,
            "--defer-processing",
        )
        assert code == 1, stdout + stderr
        cli_conflict = json.loads(stderr)
        assert cli_conflict["error"]["code"] == "CONFLICT"
        assert cli_conflict["error"]["details"] == go_conflict["details"]
        read = await http.get("/api/v1/content/read", params={"uri": uri, "with_meta": True})
        assert read.status_code == 200, read.text
        assert read.json()["result"] == "cli-current"
        assert read.json()["meta"]["timestamp_version"] == current_version

        code, stdout, stderr = await cli_call(
            "write",
            uri,
            "--content",
            "cli-refreshed",
            "--expected-timestamp-version",
            current_version,
            "--defer-processing",
        )
        assert code == 0, stdout + stderr
        read = await http.get("/api/v1/content/read", params={"uri": uri})
        assert read.json()["result"] == "cli-refreshed"
        print(
            json.dumps(
                {
                    "go_sdk_matching_write": "accepted",
                    "cli_matching_write": "accepted",
                    "go_sdk_stale_write": go_conflict["status_code"],
                    "cli_stale_write": cli_conflict["error"]["code"],
                    "conflicts_preserve_content": True,
                    "cli_refreshed_write": "accepted",
                }
            )
        )
