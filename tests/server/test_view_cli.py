# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Exercise the built Rust client against a loopback HTTP recorder."""

import json
import os
import subprocess
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest


@pytest.mark.skipif(not os.getenv("OV_TEST_BINARY"), reason="requires a built ov executable")
def test_cli_views(tmp_path):
    requests, errors = [], []

    class Handler(BaseHTTPRequestHandler):
        def do_POST(self):
            body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            requests.append((self.path, self.headers.get("X-OpenViking-View"), body))
            status, reply = 200, {"status": "ok", "result": {"matches": [], "count": 0}}
            if errors:
                error = {"code": "INVALID_ARGUMENT", "message": errors.pop(), "details": body}
                status, reply = 400, {"status": "error", "error": error}
            self.send_response(status)
            self.end_headers()
            self.wfile.write(json.dumps(reply).encode())

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    settings = {"url": f"http://127.0.0.1:{server.server_port}", "view": "M"}
    (tmp_path / "ovcli.conf").write_text(json.dumps(settings))
    (tmp_path / "spec.json").write_text(json.dumps({"Name": "E", "Mounts": []}))
    env = {"HOME": str(tmp_path), "OPENVIKING_LANG": "en", "SOURCE": "top-secret"}
    env["OPENVIKING_CLI_CONFIG_FILE"] = str(tmp_path / "ovcli.conf")
    binary = os.path.abspath(os.environ["OV_TEST_BINARY"])

    def run(*args, ok=True):
        options = {"env": env, "text": True, "capture_output": True, "timeout": 12}
        proc = subprocess.run([binary, "-o", "json", *args], cwd=tmp_path, **options)
        assert (proc.returncode == 0) == ok, proc.stderr
        assert "top-secret" not in proc.stdout + proc.stderr
        return proc.stdout + proc.stderr

    try:
        create = ("view", "create", "-f", "spec.json", "--source-key-env")
        run(*create, "SOURCE")
        body = {"view": {"Name": "E", "Mounts": []}, "source_keys": ["top-secret"]}
        assert requests.pop() == ("/api/v1/views", None, body)
        # Only an error that names a mount and no key is shown.
        rejected = "Mounts[0].To: Mount it elsewhere"
        for message in (rejected, rejected + " top-secret", "Unexpected value"):
            errors.append(message)
            assert (rejected in run(*create, "SOURCE", ok=False)) == (message == rejected)
        requests.clear()
        # `--source-key-env $NAME` passes the key itself, so no error repeats the argument.
        assert "Missing source key" in run(*create, "top-secret", ok=False)
        run(*create, "top-secret", "--unknown", ok=False)
        run("--view", " ", "glob", "x", ok=False)
        run("--view", "A", "glob", "x", "--view", "B", ok=False)
        assert not requests
        run("glob", "x")
        run("--view", "V", "glob", "x")
        assert [view for _, view, _ in requests] == ["M", "V"]
    finally:
        server.shutdown()
        server.server_close()
