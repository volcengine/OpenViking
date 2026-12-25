# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Exercise the built Rust client against a loopback HTTP recorder."""

import json
import os
import secrets
import subprocess
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from itertools import product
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
        "SOURCE_2": second,
        "EMPTY": " ",
    }

    def run(*args, output="json", reject=False, server_error=False):
        before = len(requests)
        proc = subprocess.run(
            [binary, "-o", output, *args],
            cwd=tmp_path,
            env=env,
            text=True,
            capture_output=True,
            timeout=12,
        )
        assert not any(key in proc.stdout + proc.stderr for key in (first, second))
        if reject:
            assert proc.returncode != 0
            assert len(requests) == before
            return proc.stdout + proc.stderr
        assert len(requests) == before + 1
        if server_error:
            assert proc.returncode != 0
            return json.loads(proc.stdout or proc.stderr)["error"]
        assert proc.returncode == 0, proc.stderr
        return requests[-1]

    (tmp_path / "spec.json").write_text(json.dumps({"Name": "E", "Mounts": []}))
    keys = ("--source-key-env", "SOURCE", "--source-key-env", "SOURCE_2")
    path, headers, body = run("view", "create", "-f", "spec.json", *keys)
    assert path == "/api/v1/views" and "X-OpenViking-View" not in headers
    assert body["view"] == {"Name": "E", "Mounts": []}
    assert all(a == b for a, b in zip(body["source_keys"], (first, second), strict=True))

    # `--source-key-env $NAME` passes the key itself, so no error repeats the argument.
    for name, output in product(("MISSING", "EMPTY", first), ("json", "table")):
        create = ("view", "create", "--source-key-env")
        error = run(*create, name, "-f", "spec.json", output=output, reject=True)
        assert "Missing source key environment variable" in error and name not in error
        for broken in ((name,), (name, "-f"), (name, "-f", "spec.json", "--unknown", name)):
            assert name not in run(*create, *broken, output=output, reject=True)
        old = ("view", "create", "-f", "spec.json", "--source-key", name)
        assert name not in run(*old, output=output, reject=True)
        for early in (("view", "--source-key-env", name), ("--source-key-env", name, "view")):
            assert name not in run(*early, "create", output=output, reject=True)
    # Other commands still show what was typed.
    assert "shown" in run("ls", "--source-key", "shown", output="table", reject=True)

    # A definition is JSON only. The error names neither the file's content nor the parser's message.
    (tmp_path / "spec.yaml").write_text(f"Name: E\nDescription: {first}\nMounts: []\n")
    assert "Expected a JSON view definition" in run(
        "view", "create", "-f", "spec.yaml", reject=True
    )

    mounts = [{"From": "viking://user/work", "To": "viking://resources/work"}]
    (tmp_path / "spec.json").write_text(json.dumps({"Name": "E", "Mounts": mounts}))
    rejected = "Mounts[0].To: Mount another user's directory under viking://resources/"
    for status, code, message, visible in [
        (400, "INVALID_ARGUMENT", rejected, True),
        (403, "PERMISSION_DENIED", "Mounts[0].From: Source authorization required", True),
        (400, "INVALID_ARGUMENT", "Unexpected value " + first, False),
        (400, "INVALID_ARGUMENT", rejected + first, False),
    ]:
        errors.append((status, code, message))
        error = run("view", "create", "-f", "spec.json", *keys, server_error=True)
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
