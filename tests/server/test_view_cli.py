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


@pytest.mark.skipif(
    not os.environ.get("OV_TEST_BINARY"), reason="set OV_TEST_BINARY to the built ov executable"
)
def test_cli_views(tmp_path):
    binary = Path(os.environ["OV_TEST_BINARY"]).resolve()
    searches = []
    recorded = []
    first, second = secrets.token_urlsafe(32), secrets.token_urlsafe(32)
    definition = {"Name": "E", "Mounts": []}

    class Recorder(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def respond(self):
            payload = self.rfile.read(int(self.headers.get("Content-length", "0")))
            recorded.append(
                (
                    self.command,
                    self.path,
                    self.headers.get("X-OpenViking-View"),
                    self.headers.get("X-OpenViking-Actor-Peer"),
                )
            )
            result = "text"
            if self.path.startswith("/api/v1/search/"):
                searches.append(json.loads(payload))
                result = {"matches": [], "count": 0, "files_scanned": 0}
            if self.path.startswith("/api/v1/views"):
                if self.command == "POST":
                    body = json.loads(payload)
                    assert body["view"] == definition
                    assert len(body["source_keys"]) == 2
                    assert all(
                        a == b for a, b in zip(body["source_keys"], (first, second), strict=True)
                    )
                result = (
                    "E"
                    if self.command == "DELETE"
                    else (
                        ["E"]
                        if self.command == "GET" and self.path.endswith("views")
                        else definition
                    )
                )
            data = json.dumps({"status": "ok", "result": result}).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        do_GET = do_POST = do_DELETE = respond

    with ThreadingHTTPServer(("127.0.0.1", 0), Recorder) as server:
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        config = tmp_path / "ovcli.conf"
        settings = {
            "url": "http://127.0.0.1:" + str(server.server_port),
            "actor_peer_id": "p1",
            "echo_command": False,
            "view": "M",
        }
        config.write_text(json.dumps(settings))
        env = {
            "HOME": str(tmp_path),
            "OPENVIKING_CLI_CONFIG_FILE": str(config),
            "OPENVIKING_LANG": "en",
            "NO_COLOR": "1",
            "SOURCE": first,
        }

        def run(*args, fail=False):
            proc = subprocess.run(
                [binary, "-o", "json", *args],
                env=env,
                cwd=tmp_path,
                text=True,
                input=second + "\n",
                capture_output=True,
                timeout=12,
            )
            assert not any(k in proc.stdout + proc.stderr for k in (first, second))
            if fail:
                assert proc.returncode != 0
                return
            assert proc.returncode == 0, proc.stderr[:300]
            return json.loads(proc.stdout)

        try:
            (tmp_path / "spec.yaml").write_text("Name: E\nMounts: []\n")
            for command, expected in [
                (
                    (
                        "create",
                        "-f",
                        "spec.yaml",
                        "--source-key",
                        "env:SOURCE",
                        "--source-key",
                        "-",
                    ),
                    definition,
                ),
                (("list",), ["E"]),
                (("get", "E"), definition),
                (("delete", "E"), "E"),
            ]:
                out = run("view", *command)
                assert out == {"ok": True, "result": expected}, out
            run("read", "viking://docs/a.md")
            run("--view", "V", "read", "viking://docs/a.md")
            assert [v for _, _, v, _ in recorded] == [None] * 4 + ["M", "V"]
            for command in ("grep", "glob"):
                for options, selection in [((), "M"), (("--view", "V"), "V")]:
                    for scope in ("viking://shared", "viking://", "viking:///", None):
                        args = ("-u", scope) if scope else ()
                        count = len(recorded)
                        if command == "grep" and scope != "viking://shared":
                            run(*options, command, "x", *args, fail=True)
                            assert len(recorded) == count
                            continue
                        run(*options, command, "x", *args)
                        assert len(recorded) == count + 1
                        assert recorded[-1][1:3] == ("/api/v1/search/" + command, selection)
                        assert searches[-1]["uri"] == (scope or "viking://")
                    if command == "grep":
                        count = len(recorded)
                        run(
                            *options,
                            "grep",
                            "x",
                            "-u",
                            "viking://shared",
                            "-u",
                            "viking://",
                            fail=True,
                        )
                        assert len(recorded) == count
                first_uri = "viking://other" if command == "grep" else "viking://"
                run(command, "x", "-u", first_uri, "-u", "viking://shared", "--tags", "a=b")
                assert searches[-1]["uri"] == [first_uri, "viking://shared"]
                assert searches[-1]["tags"] == ["a=b"]
            settings["view"] = None
            config.write_text(json.dumps(settings))
            run("read", "viking://docs/a.md")
            count = len(recorded)
            run("grep", "x", fail=True)
            for root in ("viking://", "viking:///"):
                run("grep", "x", "-u", root, fail=True)
                run("grep", "x", "-u", root, "-u", "viking://shared", fail=True)
            assert len(recorded) == count
            run("glob", "x")
            assert searches[-1]["uri"] == "viking://" and recorded[-1][2] is None
            run("--view", " ", "read", "viking://docs/a.md", fail=True)
            for bad in (" ", 42):
                settings["view"] = bad
                config.write_text(json.dumps(settings))
                run("read", "viking://docs/a.md", fail=True)
            assert len(recorded) == count + 1 and recorded[count - 1][2] is None
            assert all(p == "p1" for _, _, _, p in recorded)
        finally:
            server.shutdown()
            thread.join()
