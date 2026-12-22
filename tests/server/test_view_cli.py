# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Exercise the built Rust client against a loopback HTTP recorder."""

import json
import os
import secrets
import subprocess
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import pytest


@pytest.fixture
def recorder():
    requests = []
    errors = []

    class Handler(BaseHTTPRequestHandler):
        def do_POST(self):
            body = self.rfile.read(int(self.headers.get("Content-Length", 0)))
            requests.append((self.path, self.headers, json.loads(body) if body else None))
            result = {"matches": [], "count": 0, "files_scanned": 0}
            if self.path == "/api/v1/views":
                result = requests[-1][2]["view"]
            status, reply = 200, {"status": "ok", "result": result}
            if errors:
                status, code, message = errors.pop()
                error = {"code": code, "message": message, "details": requests[-1][2]}
                reply = {"status": "error", "error": error}
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(json.dumps(reply).encode())

    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            yield f"http://127.0.0.1:{server.server_port}", requests, errors
        finally:
            server.shutdown()
            thread.join()


@pytest.mark.skipif(not os.getenv("OV_TEST_BINARY"), reason="requires a built ov executable")
def test_cli_views(tmp_path, recorder):
    binary = Path(os.environ["OV_TEST_BINARY"]).resolve()
    url, requests, errors = recorder
    config = tmp_path / "ovcli.conf"
    settings = {"url": url, "actor_peer_id": "p1", "echo_command": False, "view": "M"}
    config.write_text(json.dumps(settings))
    first, second = secrets.token_urlsafe(32), secrets.token_urlsafe(32)
    env = {
        "HOME": str(tmp_path),
        "OPENVIKING_CLI_CONFIG_FILE": str(config),
        "OPENVIKING_LANG": "en",
        "SOURCE": first,
    }

    def run(*args, reject=False, server_error=False):
        before = len(requests)
        proc = subprocess.run(
            [binary, "-o", "json", *args],
            cwd=tmp_path,
            env=env,
            input=second + "\n",
            text=True,
            capture_output=True,
            timeout=12,
        )
        assert not any(key in proc.stdout + proc.stderr for key in (first, second))
        if reject:
            assert proc.returncode != 0
            assert len(requests) == before
            return
        assert len(requests) == before + 1
        if server_error:
            assert proc.returncode != 0
            return json.loads(proc.stdout or proc.stderr)["error"]
        assert proc.returncode == 0, proc.stderr
        return requests[-1]

    (tmp_path / "spec.yaml").write_text("Name: E\nMounts: []\n")
    keys = ("--source-key", "env:SOURCE", "--source-key", "-")
    path, headers, body = run("view", "create", "-f", "spec.yaml", *keys)
    assert path == "/api/v1/views" and "X-OpenViking-View" not in headers
    assert body["view"] == {"Name": "E", "Mounts": []}
    assert all(a == b for a, b in zip(body["source_keys"], (first, second), strict=True))

    (tmp_path / "spec.yaml").write_text("Name: E\nMounts:\n  - From: viking://user/work\n")
    for status, code, message, visible in [
        (400, "INVALID_ARGUMENT", "Use Access: ro for external mounts", True),
        (403, "PERMISSION_DENIED", "External mounts are read-only", True),
        (422, "INVALID_ARGUMENT", "Use Access: ro for external mounts", False),
        (400, "INVALID_ARGUMENT", "Use Access: ro for external mounts " + first, False),
    ]:
        errors.append((status, code, message))
        error = run("view", "create", "-f", "spec.yaml", *keys, server_error=True)
        assert "Access" not in requests[-1][2]["view"]["Mounts"][0]
        if visible:
            assert error == {"code": code, "message": message}
        else:
            assert error["message"].startswith("View creation failed")

    for flags, view in [((), "M"), (("--view", "V"), "V"), ((), None)]:
        if view is None:
            config.write_text(json.dumps(dict(settings, view=None)))
        for command, scope in [("grep", "viking://shared"), ("glob", "viking://")]:
            path, headers, body = run(*flags, command, "x", "-u", scope)
            assert path == "/api/v1/search/" + command
            assert headers.get("X-OpenViking-View") == view
            assert headers["X-OpenViking-Actor-Peer"] == "p1"
            assert body["uri"] == scope
        run(*flags, "grep", "x", reject=True)
        for root in ("viking://", "viking:///"):
            run(*flags, "grep", "x", "-u", root, reject=True)
            run(*flags, "grep", "x", "-u", "viking://shared", "-u", root, reject=True)

    run("--view", " ", "glob", "x", reject=True)
    run("--view", "A", "glob", "x", "--view", "B", reject=True)
    config.write_text(json.dumps(dict(settings, view=42)))
    run("glob", "x", reject=True)
